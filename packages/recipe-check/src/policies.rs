//! A Recipe's `policies/bindings.yaml`: each API host's routes and each MCP
//! server's tool rules, decided as Cedar requests by the host's egress.
//!
//! This checks the file's authored shape: its sections, a route's method and
//! path, a tool rule's selectors (as a `pi.mcp` server's), that each tool is
//! selected by one rule, that each MCP server is one the Recipe declares, and
//! that a named judge is a `type: mission` judge in `judges/`. Whether an action
//! or a resource type is in the Cedar schema is the host's to check.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::spec::{
    is_mission_judge, parse_mission_judge, parse_policy_bindings, validate_mission_judge,
    PolicyContext, PolicyResource,
};
use crate::{span_from_message, validate_tool_selectors, CheckContext, SelectorOwner};

pub(crate) const BINDINGS_PATH: &str = "policies/bindings.yaml";
const ROUTES_PATH: &str = "policies/routes.yaml";
const JUDGES_DIR: &str = "judges";

/// Check `policies/bindings.yaml` when the Recipe ships one. `declared` is the
/// Recipe's `pi.mcp` server ids, or `None` when its package could not be read.
pub(super) fn validate_policy_bindings(
    declared: Option<&BTreeSet<String>>,
    ctx: &mut CheckContext,
) {
    if !ctx.has_file(BINDINGS_PATH) {
        return;
    }
    let Some(content) = ctx.content(BINDINGS_PATH).map(str::to_owned) else {
        ctx.error(
            "policies.bindings_unreadable",
            BINDINGS_PATH,
            "policies/bindings.yaml content was not provided",
            Some("supply policies/bindings.yaml content to the validator"),
        );
        return;
    };
    let bindings = match parse_policy_bindings(&content) {
        Ok(bindings) => bindings,
        Err(err) => {
            let message = err.to_string();
            ctx.error_at(
                "policies.bindings_malformed",
                BINDINGS_PATH,
                span_from_message(&message),
                message,
                Some("use `api` for API hosts and `mcp` for pi.mcp server ids; an MCP tool rule selects tools with include and exclude"),
            );
            return;
        }
    };
    let judges = mission_judges(ctx);

    if bindings.api.values().any(|routes| !routes.is_empty()) && ctx.has_file(ROUTES_PATH) {
        ctx.error(
            "policies.bindings_api_and_routes",
            BINDINGS_PATH,
            "API routes are in both policies/routes.yaml and policies/bindings.yaml `api`",
            Some("keep the API routes in one file"),
        );
    }
    for (host, routes) in &bindings.api {
        let field = format!("api.{host}");
        if !is_hostname(host) {
            ctx.error(
                "policies.bindings_host_invalid",
                BINDINGS_PATH,
                format!("{field} is not a lowercase hostname"),
                Some("key each API binding by its host, such as api.example.com"),
            );
        }
        for route in routes {
            let method_ok =
                !route.method.is_empty() && route.method.bytes().all(|b| b.is_ascii_uppercase());
            if !method_ok || !route.path.starts_with('/') {
                ctx.error(
                    "policies.bindings_route_invalid",
                    BINDINGS_PATH,
                    format!("{field}: a route needs an uppercase method and a path from /"),
                    Some("write `method: POST` and `path: /v1/...`"),
                );
            }
            validate_decision(
                &field,
                &route.action,
                &route.resource,
                &route.context,
                route.judge.as_deref(),
                &judges,
                ctx,
            );
        }
    }

    let mut labels = BTreeMap::<String, &str>::new();
    for (server_id, rules) in &bindings.mcp {
        let field = format!("mcp.{server_id}");
        match edge_label(server_id) {
            None => ctx.error(
                "policies.bindings_server_invalid",
                BINDINGS_PATH,
                format!("{field} names no MCP server the edge can address"),
                Some("use a pi.mcp server id: letters, digits, - and _"),
            ),
            Some(label) => {
                if let Some(other) = labels.insert(label.clone(), server_id) {
                    ctx.error(
                        "policies.bindings_server_invalid",
                        BINDINGS_PATH,
                        format!("{field} and mcp.{other} name the same MCP server"),
                        Some("write each MCP server once"),
                    );
                } else if declared.is_some_and(|declared| {
                    !declared
                        .iter()
                        .any(|id| edge_label(id).as_ref() == Some(&label))
                }) {
                    ctx.error(
                        "policies.bindings_server_undeclared",
                        BINDINGS_PATH,
                        format!("{field} is not an MCP server the Recipe declares"),
                        Some("declare it in package.json pi.mcp.servers, or remove its rules"),
                    );
                }
            }
        }
        if rules.is_empty() {
            ctx.error(
                "policies.bindings_rules_empty",
                BINDINGS_PATH,
                format!("{field} has no tool rules, so none of its calls would be decided"),
                Some("add a rule, or remove the server"),
            );
            continue;
        }
        let mut selected = Vec::with_capacity(rules.len());
        for rule in rules {
            let selectors = json!({ "include": rule.include, "exclude": rule.exclude });
            let Value::Object(selectors) = selectors else {
                unreachable!()
            };
            let checked = validate_tool_selectors(
                &selectors,
                None,
                SelectorOwner::PolicyRule(server_id),
                BINDINGS_PATH,
                ctx,
            );
            let include = checked.include.unwrap_or_default();
            if include.is_empty() {
                ctx.error(
                    "policies.bindings_selector_invalid",
                    BINDINGS_PATH,
                    format!("{field}: a tool rule includes no tools"),
                    Some("name the tools in include, or '*' for every tool"),
                );
            }
            selected.push((include, checked.exclude.unwrap_or_default()));
            validate_decision(
                &field,
                &rule.action,
                &rule.resource,
                &rule.context,
                rule.judge.as_deref(),
                &judges,
                ctx,
            );
        }
        if let Some(tool) = overlap(&selected) {
            ctx.error(
                "policies.bindings_selector_overlap",
                BINDINGS_PATH,
                format!("{field}: more than one rule selects {tool}"),
                Some("give each tool one rule; the rule that includes '*' excludes the tools others name"),
            );
        }
    }
}

/// A route's or tool rule's action, resource, context and judge.
fn validate_decision(
    field: &str,
    action: &str,
    resource: &PolicyResource,
    context: &[PolicyContext],
    judge: Option<&str>,
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    if action.trim().is_empty() || resource.entity_type.trim().is_empty() {
        ctx.error(
            "policies.bindings_rule_invalid",
            BINDINGS_PATH,
            format!("{field}: a rule needs an action and a resource type"),
            Some("name the Cedar action and `resource: {type: ...}` the call is decided as"),
        );
    }
    let wants_judgement = context.contains(&PolicyContext::Judgement);
    match judge {
        Some(judge) if !judges.contains(judge) => ctx.error(
            "policies.bindings_judge_unknown",
            BINDINGS_PATH,
            format!("{field}: no `type: mission` judge named '{judge}' in judges/"),
            Some("add judges/<name>.yaml with `type: mission`, or correct the name"),
        ),
        Some(_) if !wants_judgement => ctx.warning(
            "policies.bindings_judge_unread",
            BINDINGS_PATH,
            format!("{field}: a rule names a judge but does not read `judgement` context"),
            Some("add `context: [judgement]`, or drop the judge"),
        ),
        None if wants_judgement => ctx.error(
            "policies.bindings_judge_missing",
            BINDINGS_PATH,
            format!("{field}: a rule reads `judgement` context but names no judge"),
            Some("add `judge: <name>`, or remove judgement from context"),
        ),
        _ => {}
    }
}

/// A tool two of one server's rules both select, or `None`: a call is decided
/// by the one rule that selects it, so the order rules are written in never does.
fn overlap(rules: &[(BTreeSet<String>, BTreeSet<String>)]) -> Option<String> {
    let wildcards: Vec<&(BTreeSet<String>, BTreeSet<String>)> = rules
        .iter()
        .filter(|(include, _)| include.contains("*"))
        .collect();
    if wildcards.len() > 1 {
        return Some("every tool: only one rule may include '*'".to_owned());
    }
    let mut named = BTreeSet::<&str>::new();
    for (include, exclude) in rules {
        if include.contains("*") {
            continue;
        }
        let selected: BTreeSet<&str> = include
            .iter()
            .filter(|tool| !exclude.contains(*tool))
            .map(String::as_str)
            .collect();
        if let Some(tool) = selected.intersection(&named).next() {
            return Some((*tool).to_owned());
        }
        if let Some((_, wildcard_exclude)) = wildcards.first() {
            if let Some(tool) = selected
                .iter()
                .find(|tool| !wildcard_exclude.contains(**tool))
            {
                return Some(format!(
                    "{tool}; the rule that includes '*' must exclude it"
                ));
            }
        }
        named.extend(selected);
    }
    None
}

/// The names of the `type: mission` judges in `judges/`, which a rule may name,
/// read as the judge validator reads them.
fn mission_judges(ctx: &CheckContext) -> BTreeSet<String> {
    ctx.child_files(JUDGES_DIR)
        .into_iter()
        .filter(|path| crate::is_yaml_path(path))
        .filter_map(|path| {
            let content = ctx.content(path)?;
            if !is_mission_judge(content) {
                return None;
            }
            let judge = parse_mission_judge(content).ok()?;
            validate_mission_judge(&judge, path).ok()?;
            Some(judge.name)
        })
        .collect()
}

/// The DNS label an MCP server id is addressed by at the host's MCP edge:
/// lowercased, with `_` as `-`.
fn edge_label(server_id: &str) -> Option<String> {
    if !server_id.is_ascii() {
        return None;
    }
    let label = server_id.to_ascii_lowercase().replace('_', "-");
    is_label(&label).then_some(label)
}

fn is_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A lowercase hostname of at least two labels.
fn is_hostname(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    labels.len() >= 2 && labels.iter().all(|label| is_label(label))
}

#[cfg(test)]
mod tests {
    use crate::{check_recipe_files, RecipeFile, RecipeFiles};

    const PACKAGE: &str = r#"{
      "name": "bindings-test",
      "description": "Policy bindings test",
      "pi": {
        "agents": ["agents/*.yaml"],
        "mcp": { "servers": [{ "id": "company", "tools": { "include": ["*"] } }] }
      }
    }"#;
    const AGENT: &str = "name: agent\ndescription: Test agent\nmodel:\n  name: test/provider-model\ntools: []\nskills: []\nsubagents: []\nsystem_instructions:\n  content: Test instructions\n";
    const MISSION_JUDGE: &str = "name: booking\ntype: mission\nquestions:\n  requested:\n    instructions: Did the traveller ask for this?\n";
    const BINDINGS: &str = r#"
api:
  api.booking.example:
    - method: POST
      path: /v1/reserve
      action: booking.reserve
      context: [judgement]
      judge: booking
      resource: { type: Booking }
mcp:
  company:
    - include: [reserve]
      action: booking.reserve
      context: [judgement]
      judge: booking
      resource: { type: Booking }
    - include: ["*"]
      exclude: [reserve]
      action: booking.search
      resource: { type: Search }
"#;

    fn codes_with(files: &[(&str, &str)]) -> Vec<String> {
        let mut all = vec![
            RecipeFile::new("package.json", PACKAGE),
            RecipeFile::new("agents/agent.yaml", AGENT),
            RecipeFile::new("judges/booking.yaml", MISSION_JUDGE),
        ];
        all.extend(
            files
                .iter()
                .map(|(path, content)| RecipeFile::new(*path, *content)),
        );
        let report = check_recipe_files(&RecipeFiles {
            files: all,
            directories: Vec::new(),
        });
        let mut codes: Vec<String> = report
            .diagnostics
            .into_iter()
            .map(|diagnostic| diagnostic.code)
            .collect();
        codes.sort();
        codes
    }

    #[test]
    fn the_typed_mcp_server_parse_accepts_what_the_check_accepts() {
        let cases = [
            r#"[]"#,
            r#"[{"id": "company", "tools": {"include": ["*"]}}]"#,
            r#"[{"id": "Company Tools", "required": true, "discovery": "defer"}]"#,
            r#"[{"id": "a", "tools": {"include": [" book ", "book"], "exclude": ["x"]}}]"#,
            r#"[{"id": "a", "tools": {"include": [" book ", "list"], "exclude": ["x"]}}]"#,
            r#"[{"id": "a"}, {"id": "A"}]"#,
            r#"[{"id": "a"}, {"id": "a"}]"#,
            r#"[{"id": ""}]"#,
            r#"[{"id": 7}]"#,
            r#"[{"id": "a", "url": "https://example.com"}]"#,
            r#"[{"id": "a", "required": "yes"}]"#,
            r#"[{"id": "a", "discovery": "later"}]"#,
            r#"[{"id": "a", "discovery": null}]"#,
            r#"[{"id": "a", "tools": null}]"#,
            r#"[{"id": "a", "required": null}]"#,
            r#"[{"id": "a", "tools": {"include": null}}]"#,
            r#"[{"id": "a", "tools": []}]"#,
            r#"[{"id": "a", "tools": {"include": "*"}}]"#,
            r#"[{"id": "a", "tools": {"include": ["book*"]}}]"#,
            r#"[{"id": "a", "tools": {"include": [""]}}]"#,
            r#"[{"id": "a", "tools": {"exclude": ["*"]}}]"#,
            r#"[{"id": "a", "tools": {"include": [3]}}]"#,
            r#"[{"id": "a", "tools": {"only": ["x"]}}]"#,
            r#"["a"]"#,
            r#"null"#,
            r#"{"id": "a"}"#,
        ];
        for servers in cases {
            let package = format!(
                r#"{{"name": "mcp-test", "description": "MCP test", "pi": {{"agents": ["agents/*.yaml"], "mcp": {{"servers": {servers}}}}}}}"#
            );
            let report = check_recipe_files(&RecipeFiles {
                files: vec![
                    RecipeFile::new("package.json", &package),
                    RecipeFile::new("agents/agent.yaml", AGENT),
                ],
                directories: Vec::new(),
            });
            let checked = !report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code.starts_with("pi.mcp"));
            let parsed = crate::spec::parse_mcp_servers(&package);
            assert_eq!(checked, parsed.is_ok(), "{servers}: {parsed:?}");
        }
    }

    #[test]
    fn a_declared_server_is_typed_with_its_bound_id() {
        let servers = crate::spec::parse_mcp_servers(
            r#"{"pi": {"mcp": {"servers": [{"id": " Company Tools! ", "required": true, "tools": {"include": ["b", " a "]}}]}}}"#,
        )
        .unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].id, "Company Tools!");
        assert_eq!(servers[0].normalized_id, "company-tools");
        assert!(servers[0].required);
        assert_eq!(servers[0].tools.as_ref().unwrap().include, ["a", "b"]);
        assert!(crate::spec::parse_mcp_servers(r#"{"name": "none"}"#)
            .unwrap()
            .is_empty());
    }

    fn codes(bindings: &str) -> Vec<String> {
        codes_with(&[("policies/bindings.yaml", bindings)])
    }

    #[test]
    fn a_bindings_file_whose_content_was_not_supplied_is_reported() {
        let report = check_recipe_files(&RecipeFiles {
            files: vec![
                RecipeFile::new("package.json", PACKAGE),
                RecipeFile::new("agents/agent.yaml", AGENT),
                RecipeFile::unread("policies/bindings.yaml"),
            ],
            directories: Vec::new(),
        });
        assert!(!report.valid);
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert_eq!(codes, ["policies.bindings_unreadable"]);
    }

    #[test]
    fn valid_bindings_are_silent() {
        assert!(codes(BINDINGS).is_empty(), "{:?}", codes(BINDINGS));
    }

    #[test]
    fn a_rule_names_a_mission_judge_in_judges() {
        let unknown = BINDINGS.replacen("judge: booking", "judge: nope", 1);
        assert_eq!(codes(&unknown), ["policies.bindings_judge_unknown"]);
        let unread = BINDINGS.replacen("      context: [judgement]\n", "", 1);
        assert_eq!(codes(&unread), ["policies.bindings_judge_unread"]);
        let unnamed = BINDINGS.replacen("      judge: booking\n", "", 1);
        assert_eq!(codes(&unnamed), ["policies.bindings_judge_missing"]);
    }

    #[test]
    fn every_context_entry_is_mission_or_judgement() {
        for context in ["[mission, 123]", "[{judgement: true}]", "[missions]"] {
            let bindings = BINDINGS.replace(
                "      action: booking.search\n",
                &format!("      action: booking.search\n      context: {context}\n"),
            );
            assert_eq!(
                codes(&bindings),
                ["policies.bindings_malformed"],
                "{context}"
            );
        }
    }

    #[test]
    fn a_judge_is_named_by_a_string() {
        for judge in ["123", "{name: booking}", "[booking]"] {
            let bindings = BINDINGS.replacen("judge: booking", &format!("judge: {judge}"), 1);
            assert_eq!(codes(&bindings), ["policies.bindings_malformed"], "{judge}");
        }
    }

    /// What the control plane's model refuses at deploy, refused here first.
    #[test]
    fn each_field_holds_what_the_control_plane_holds() {
        for (from, to) in [
            ("action: booking.search", "action: 1"),
            ("action: booking.search", "action: \"booking search\""),
            ("type: Search", "type: \"a b\""),
            ("include: [reserve]", "include: [1]"),
            (
                "resource: { type: Search }",
                "resource: { type: Search, attribute_map: { a: 1 } }",
            ),
            (
                "resource: { type: Search }",
                "resource: { type: Search, claims: { from: c, attributes: [a] } }",
            ),
            (
                "resource: { type: Search }",
                "resource: { type: Search, claims: { from: /c, attributes: [] } }",
            ),
        ] {
            let bindings = BINDINGS.replacen(from, to, 1);
            assert_ne!(bindings, BINDINGS, "{from}");
            assert_eq!(codes(&bindings), ["policies.bindings_malformed"], "{to}");
        }
        // An empty section binds nothing.
        assert!(codes("api:\nmcp:\n").is_empty());
    }

    /// A judge's name is a string, as the control plane reads it: `name: 123` is refused,
    /// and `name: "123"` is the judge a rule names as "123".
    #[test]
    fn a_rule_names_a_judge_as_the_judge_validator_reads_its_name() {
        let bindings = BINDINGS.replace("judge: booking", "judge: \"123\"");
        let quoted = MISSION_JUDGE.replace("name: booking", "name: \"123\"");
        let codes = codes_with(&[
            ("judges/numeric.yaml", quoted.as_str()),
            ("policies/bindings.yaml", bindings.as_str()),
        ]);
        assert!(codes.is_empty(), "{codes:?}");

        let unquoted = MISSION_JUDGE.replace("name: booking", "name: 123");
        let codes = codes_with(&[
            ("judges/numeric.yaml", unquoted.as_str()),
            ("policies/bindings.yaml", bindings.as_str()),
        ]);
        assert!(
            codes.iter().any(|code| code.starts_with("judge.")),
            "{codes:?}"
        );
        assert!(
            codes
                .iter()
                .any(|code| code == "policies.bindings_judge_unknown"),
            "{codes:?}"
        );
    }

    #[test]
    fn an_mcp_binding_is_for_a_declared_server() {
        let other = BINDINGS.replace("  company:", "  billing:");
        assert_eq!(codes(&other), ["policies.bindings_server_undeclared"]);
        let twice = "mcp:\n  google_sheets:\n    - include: [a]\n      action: x.y\n      resource: { type: T }\n  google-sheets:\n    - include: [b]\n      action: x.y\n      resource: { type: T }\n";
        assert!(codes(twice).contains(&"policies.bindings_server_invalid".to_owned()));
    }

    #[test]
    fn an_unknown_section_a_misplaced_field_and_a_repeated_key_are_errors() {
        assert_eq!(
            codes("apis:\n  api.booking.example: []\n"),
            ["policies.bindings_malformed"]
        );
        // The draft shape, one tool per rule.
        assert_eq!(
            codes("mcp:\n  company:\n    - tool: reserve\n      include: [reserve]\n      action: x.y\n      resource: { type: T }\n"),
            ["policies.bindings_malformed"]
        );
        assert_eq!(
            codes("mcp:\n  company:\n    - include: [a]\n      action: x.y\n      resource: { type: T }\n  company: []\n"),
            ["policies.bindings_malformed"]
        );
    }

    #[test]
    fn each_tool_is_selected_by_one_rule() {
        let twice = "mcp:\n  company:\n    - include: [reserve]\n      action: x.y\n      resource: { type: T }\n    - include: [reserve, cancel]\n      action: x.y\n      resource: { type: T }\n";
        assert_eq!(codes(twice), ["policies.bindings_selector_overlap"]);
        let not_excluded = BINDINGS.replace("      exclude: [reserve]\n", "");
        assert_eq!(codes(&not_excluded), ["policies.bindings_selector_overlap"]);
        let two_wildcards = "mcp:\n  company:\n    - include: [\"*\"]\n      action: x.y\n      resource: { type: T }\n    - include: [\"*\"]\n      action: x.y\n      resource: { type: T }\n";
        assert_eq!(codes(two_wildcards), ["policies.bindings_selector_overlap"]);
    }

    #[test]
    fn selectors_are_trimmed_alike_for_the_overlap_check_and_the_parsed_rule() {
        let padded = "mcp:\n  company:\n    - include: [\"*\"]\n      exclude: [\" reserve \"]\n      action: x.y\n      resource: { type: T }\n    - include: [reserve]\n      action: x.y\n      resource: { type: T }\n";
        assert!(codes(padded).is_empty(), "{:?}", codes(padded));
        let rules = &crate::spec::parse_policy_bindings(padded).unwrap().mcp["company"];
        assert_eq!(
            rules.iter().filter(|rule| rule.selects("reserve")).count(),
            1
        );
        assert_eq!(rules[0].exclude, ["reserve"]);

        let overlapping = padded.replace("\" reserve \"", "\" other \"");
        assert_eq!(codes(&overlapping), ["policies.bindings_selector_overlap"]);
    }

    #[test]
    fn a_misspelled_resource_field_is_malformed_not_dropped() {
        let resource = BINDINGS.replacen(
            "resource: { type: Booking }",
            "resource: { type: Booking, attribute_maps: { owner: /owner } }",
            1,
        );
        assert_eq!(codes(&resource), ["policies.bindings_malformed"]);
        let claims = BINDINGS.replacen(
            "resource: { type: Booking }",
            "resource: { type: Booking, claims: { from: /claims, attribute: [owner] } }",
            1,
        );
        assert_eq!(codes(&claims), ["policies.bindings_malformed"]);
        let mapped = BINDINGS.replacen(
            "resource: { type: Booking }",
            "resource: { type: Booking, attribute_map: { owner: /owner }, claims: { from: /claims, attributes: [owner] } }",
            1,
        );
        assert!(codes(&mapped).is_empty(), "{:?}", codes(&mapped));
    }

    #[test]
    fn a_tool_rule_selects_tools_as_a_pi_mcp_server_does() {
        for rule in [
            "    - action: x.y\n      resource: { type: T }\n",
            "    - include: [res*]\n      action: x.y\n      resource: { type: T }\n",
            "    - include: [a]\n      exclude: [\"*\"]\n      action: x.y\n      resource: { type: T }\n",
        ] {
            let bindings = format!("mcp:\n  company:\n{rule}");
            assert_eq!(codes(&bindings), ["policies.bindings_selector_invalid"], "{rule}");
        }
        assert_eq!(
            codes("mcp:\n  company: []\n"),
            ["policies.bindings_rules_empty"]
        );
        assert_eq!(
            codes("mcp:\n  company:\n    - include: [a]\n"),
            ["policies.bindings_malformed"]
        );
    }

    #[test]
    fn an_api_binding_is_a_host_with_routes() {
        let host = BINDINGS.replace("api.booking.example:", "Booking:");
        assert_eq!(codes(&host), ["policies.bindings_host_invalid"]);
        let route = BINDINGS.replace("method: POST", "method: post");
        assert_eq!(codes(&route), ["policies.bindings_route_invalid"]);
        let routes = "booking:\n  - method: POST\n    path: /v1/x\n    action: x.y\n";
        assert_eq!(
            codes_with(&[
                ("policies/bindings.yaml", BINDINGS),
                ("policies/routes.yaml", routes)
            ]),
            ["policies.bindings_api_and_routes"]
        );
    }

    #[test]
    fn the_spec_parse_names_what_is_wrong_and_types_what_is_right() {
        let bindings = crate::spec::parse_policy_bindings(BINDINGS).unwrap();
        let rules = &bindings.mcp["company"];
        assert!(rules[0].selects("reserve") && !rules[1].selects("reserve"));
        assert!(rules[1].selects("search"));
        assert_eq!(rules[0].judge.as_deref(), Some("booking"));
        assert_eq!(
            bindings.api["api.booking.example"][0].resource.entity_type,
            "Booking"
        );
        assert_eq!(
            crate::spec::parse_policy_bindings("").unwrap(),
            Default::default()
        );

        let draft = "mcp:\n  company:\n    - tool: reserve\n      action: x.y\n      resource: { type: T }\n";
        let err = crate::spec::parse_policy_bindings(draft)
            .unwrap_err()
            .to_string();
        assert!(err.contains("unknown field `tool`"), "{err}");
    }
}
