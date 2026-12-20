//! A Recipe's `policies/bindings.yaml`: each API host's routes and each MCP
//! server's tool rules, decided as Cedar requests by the host's egress.
//!
//! This checks the file's authored shape: its sections, a route's method and
//! path, a tool rule's selectors (as a `pi.mcp` server's), that each tool is
//! selected by one rule, that each MCP server is one the Recipe declares, and
//! that a named judge is a `type: mission` judge in `judges/`. Whether an action
//! or a resource type is in the Cedar schema is the host's to check.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::{span_from_message, validate_tool_selectors, CheckContext, SelectorOwner};

pub(crate) const BINDINGS_PATH: &str = "policies/bindings.yaml";
const ROUTES_PATH: &str = "policies/routes.yaml";
const JUDGES_DIR: &str = "judges";
const ROUTE_FIELDS: &[&str] = &["method", "path", "action", "resource", "context", "judge"];
const TOOL_RULE_FIELDS: &[&str] = &[
    "include", "exclude", "action", "resource", "context", "judge",
];
const CONTEXTS: &[&str] = &["mission", "judgement"];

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
    let parsed: Value = match serde_saphyr::from_str(&content) {
        Ok(value) => value,
        Err(err) => {
            let message = err.to_string();
            ctx.error_at(
                "policies.bindings_malformed",
                BINDINGS_PATH,
                span_from_message(&message),
                format!("policies/bindings.yaml is not valid YAML: {message}"),
                Some("write each key once in a mapping"),
            );
            return;
        }
    };
    let bindings = match parsed {
        Value::Null => return,
        Value::Object(map) => map,
        _ => {
            ctx.error(
                "policies.bindings_malformed",
                BINDINGS_PATH,
                "policies/bindings.yaml must be a mapping with `api` and `mcp` sections",
                None::<String>,
            );
            return;
        }
    };
    for key in bindings.keys() {
        if key != "api" && key != "mcp" {
            ctx.error(
                "policies.bindings_section_unknown",
                BINDINGS_PATH,
                format!("policies/bindings.yaml has an unknown section '{key}'"),
                Some("use `api` for API hosts and `mcp` for MCP server ids"),
            );
        }
    }
    let judges = mission_judges(ctx);
    if let Some(api) = section(&bindings, "api", ctx) {
        if !api.values().all(|routes| routes.is_empty()) && ctx.has_file(ROUTES_PATH) {
            ctx.error(
                "policies.bindings_api_and_routes",
                BINDINGS_PATH,
                "API routes are in both policies/routes.yaml and policies/bindings.yaml `api`",
                Some("keep the API routes in one file"),
            );
        }
        for (host, routes) in &api {
            validate_api_binding(host, routes, &judges, ctx);
        }
    }
    if let Some(mcp) = section(&bindings, "mcp", ctx) {
        let mut labels = BTreeMap::<String, &str>::new();
        for (server_id, rules) in &mcp {
            match edge_label(server_id) {
                None => ctx.error(
                    "policies.bindings_server_invalid",
                    BINDINGS_PATH,
                    format!("mcp.{server_id} names no MCP server the edge can address"),
                    Some("use a pi.mcp server id: letters, digits, - and _"),
                ),
                Some(label) => {
                    if let Some(other) = labels.insert(label.clone(), server_id) {
                        ctx.error(
                            "policies.bindings_server_invalid",
                            BINDINGS_PATH,
                            format!("mcp.{server_id} and mcp.{other} name the same MCP server"),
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
                            format!("mcp.{server_id} is not an MCP server the Recipe declares"),
                            Some("declare it in package.json pi.mcp.servers, or remove its rules"),
                        );
                    }
                }
            }
            validate_mcp_binding(server_id, rules, &judges, ctx);
        }
    }
}

/// A section's bindings, each a list of rule mappings; `None` once reported invalid.
fn section(
    bindings: &Map<String, Value>,
    name: &str,
    ctx: &mut CheckContext,
) -> Option<BTreeMap<String, Vec<Map<String, Value>>>> {
    let value = bindings.get(name)?;
    if value.is_null() {
        return Some(BTreeMap::new());
    }
    let invalid = |ctx: &mut CheckContext| {
        ctx.error(
            "policies.bindings_malformed",
            BINDINGS_PATH,
            format!("policies/bindings.yaml `{name}` must map each binding to a list of rules"),
            None::<String>,
        );
    };
    let Some(map) = value.as_object() else {
        invalid(ctx);
        return None;
    };
    let mut out = BTreeMap::new();
    for (key, rules) in map {
        let Some(rules) = rules.as_array() else {
            invalid(ctx);
            return None;
        };
        let Some(rules) = rules
            .iter()
            .map(|rule| rule.as_object().cloned())
            .collect::<Option<Vec<_>>>()
        else {
            invalid(ctx);
            return None;
        };
        out.insert(key.clone(), rules);
    }
    Some(out)
}

fn validate_api_binding(
    host: &str,
    routes: &[Map<String, Value>],
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    if !is_hostname(host) {
        ctx.error(
            "policies.bindings_host_invalid",
            BINDINGS_PATH,
            format!("api.{host} is not a lowercase hostname"),
            Some("key each API binding by its host, such as api.example.com"),
        );
    }
    for route in routes {
        let field = format!("api.{host}");
        reject_unknown_fields(
            route,
            ROUTE_FIELDS,
            &field,
            "an MCP tool rule goes under `mcp`, keyed by its server id",
            ctx,
        );
        let method_ok = route
            .get("method")
            .and_then(Value::as_str)
            .is_some_and(|m| !m.is_empty() && m.bytes().all(|b| b.is_ascii_uppercase()));
        let path_ok = route
            .get("path")
            .and_then(Value::as_str)
            .is_some_and(|p| p.starts_with('/'));
        if !method_ok || !path_ok {
            ctx.error(
                "policies.bindings_route_invalid",
                BINDINGS_PATH,
                format!("{field}: a route needs an uppercase method and a path from /"),
                Some("write `method: POST` and `path: /v1/...`"),
            );
        }
        validate_decision(route, &field, judges, ctx);
    }
}

fn validate_mcp_binding(
    server_id: &str,
    rules: &[Map<String, Value>],
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    let field = format!("mcp.{server_id}");
    if rules.is_empty() {
        ctx.error(
            "policies.bindings_rules_empty",
            BINDINGS_PATH,
            format!("{field} has no tool rules, so none of its calls would be decided"),
            Some("add a rule, or remove the server"),
        );
        return;
    }
    let mut selected = Vec::with_capacity(rules.len());
    for rule in rules {
        reject_unknown_fields(
            rule,
            TOOL_RULE_FIELDS,
            &field,
            "a tool rule selects tools with include and exclude",
            ctx,
        );
        let selectors = validate_tool_selectors(
            rule,
            None,
            SelectorOwner::PolicyRule(server_id),
            BINDINGS_PATH,
            ctx,
        );
        let include = selectors.include.unwrap_or_default();
        if include.is_empty() {
            ctx.error(
                "policies.bindings_selector_invalid",
                BINDINGS_PATH,
                format!("{field}: a tool rule includes no tools"),
                Some("name the tools in include, or '*' for every tool"),
            );
        }
        selected.push((include, selectors.exclude.unwrap_or_default()));
        validate_decision(rule, &field, judges, ctx);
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

/// A route's or tool rule's action, resource, context and judge.
fn validate_decision(
    rule: &Map<String, Value>,
    field: &str,
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    let has_action = rule
        .get("action")
        .and_then(Value::as_str)
        .is_some_and(|action| !action.trim().is_empty());
    let has_resource = rule
        .get("resource")
        .and_then(Value::as_object)
        .and_then(|resource| resource.get("type"))
        .and_then(Value::as_str)
        .is_some_and(|kind| !kind.trim().is_empty());
    if !has_action || !has_resource {
        ctx.error(
            "policies.bindings_rule_invalid",
            BINDINGS_PATH,
            format!("{field}: a rule needs an action and a resource type"),
            Some("name the Cedar action and `resource: {type: ...}` the call is decided as"),
        );
    }
    let context: Vec<String> = match rule.get("context") {
        None => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map_or_else(|| item.to_string(), str::to_owned)
            })
            .collect(),
        Some(_) => {
            ctx.error(
                "policies.bindings_context_invalid",
                BINDINGS_PATH,
                format!("{field}: context must be a list"),
                Some("use `context: [judgement]` or `context: [mission]`"),
            );
            Vec::new()
        }
    };
    for name in &context {
        if !CONTEXTS.contains(&name.as_str()) {
            ctx.error(
                "policies.bindings_context_invalid",
                BINDINGS_PATH,
                format!("{field}: context entry '{name}' is not mission or judgement"),
                Some("use mission or judgement"),
            );
        }
    }
    let wants_judgement = context.iter().any(|name| name == "judgement");
    let judge = match rule.get("judge") {
        None | Some(Value::Null) => None,
        Some(Value::String(judge)) => Some(judge.as_str()),
        Some(other) => {
            ctx.error(
                "policies.bindings_judge_invalid",
                BINDINGS_PATH,
                format!("{field}: judge must be a mission judge's name, not {other}"),
                Some("write `judge: <name>`, naming a `type: mission` judge in judges/"),
            );
            return;
        }
    };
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

fn reject_unknown_fields(
    rule: &Map<String, Value>,
    fields: &[&str],
    field: &str,
    help: &'static str,
    ctx: &mut CheckContext,
) {
    for key in rule.keys() {
        if !fields.contains(&key.as_str()) {
            ctx.error(
                "policies.bindings_field_unknown",
                BINDINGS_PATH,
                format!("{field}: unknown field '{key}'"),
                Some(help),
            );
        }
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

/// The names of the `type: mission` judges in `judges/`, which a rule may name.
fn mission_judges(ctx: &CheckContext) -> BTreeSet<String> {
    ctx.child_files(JUDGES_DIR)
        .into_iter()
        .filter(|path| crate::is_yaml_path(path))
        .filter_map(|path| {
            let judge: Value = serde_saphyr::from_str(ctx.content(path)?).ok()?;
            let judge = judge.as_object()?;
            (judge.get("type").and_then(Value::as_str) == Some("mission"))
                .then(|| judge.get("name").and_then(Value::as_str).map(str::to_owned))
                .flatten()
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
                ["policies.bindings_context_invalid"],
                "{context}"
            );
        }
    }

    #[test]
    fn a_judge_is_named_by_a_string() {
        for judge in ["123", "{name: booking}", "[booking]"] {
            let bindings = BINDINGS.replacen("judge: booking", &format!("judge: {judge}"), 1);
            assert_eq!(
                codes(&bindings),
                ["policies.bindings_judge_invalid"],
                "{judge}"
            );
        }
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
            ["policies.bindings_section_unknown"]
        );
        // The draft shape, one tool per rule.
        assert_eq!(
            codes("mcp:\n  company:\n    - tool: reserve\n      include: [reserve]\n      action: x.y\n      resource: { type: T }\n"),
            ["policies.bindings_field_unknown"]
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
            ["policies.bindings_rule_invalid"]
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
}
