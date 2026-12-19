//! Portable validation for a Recipe's `policies/`: `bindings.yaml`, which maps
//! each API host's requests (routes) and each MCP server's tool calls (tool
//! rules) onto Cedar actions and resources, and the legacy `routes.yaml`, keyed
//! by connector slug. The Cedar text itself is compiled, and checked, by the
//! platform's egress.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::{mcp_package_policy_allows, safe_mcp_server_id, CheckContext, McpToolPolicy};

const POLICY_DIR: &str = "policies";
const SCHEMA_PATH: &str = "policies/schema.cedarschema";
const BINDINGS_PATH: &str = "policies/bindings.yaml";
const ROUTES_PATH: &str = "policies/routes.yaml";
const JUDGES_DIR: &str = "judges";
const API: &str = "api";
const MCP: &str = "mcp";
const RULE_FIELDS: &[&str] = &["action", "resource", "context", "judge"];
const ROUTE_FIELDS: &[&str] = &["method", "path"];
const TOOL_FIELDS: &[&str] = &["include", "exclude"];
const RESOURCE_FIELDS: &[&str] = &["type", "attribute_map", "claims"];
const CONTEXTS: &[&str] = &["mission", "judgement"];
const MAX_EDGE_LABEL: usize = 63;

/// Validate `policies/bindings.yaml` and `policies/routes.yaml` when a Recipe ships either.
pub(super) fn validate_policies(mcp: Option<&McpToolPolicy>, ctx: &mut CheckContext) {
    let bindings = load(BINDINGS_PATH, ctx);
    let routes = load(ROUTES_PATH, ctx);
    if bindings.is_none() && routes.is_none() {
        return;
    }
    if !ctx.has_file(SCHEMA_PATH) {
        ctx.error(
            "policy.files_missing",
            SCHEMA_PATH,
            format!("{SCHEMA_PATH} is required alongside policy bindings"),
            Some("declare the entities and actions the policies see"),
        );
    }
    if !ctx
        .child_files(POLICY_DIR)
        .iter()
        .any(|path| path.ends_with(".cedar"))
    {
        ctx.error(
            "policy.files_missing",
            POLICY_DIR,
            "policies/ has no .cedar files",
            Some("add the Cedar rules the bindings' actions are decided by"),
        );
    }
    let judges = mission_judges(ctx);
    let mut api_routes = false;
    if let Some(bindings) = &bindings {
        for key in bindings
            .keys()
            .filter(|key| !matches!(key.as_str(), API | MCP))
        {
            let help = if key == "apis" {
                "the section is `api`, as the endpoint kind is".to_owned()
            } else {
                format!("use only `{API}` and `{MCP}`")
            };
            ctx.error(
                "policy.bindings_invalid",
                BINDINGS_PATH,
                format!("{BINDINGS_PATH} contains unknown section '{key}'"),
                Some(help),
            );
        }
        if let Some(api) = bindings.get(API) {
            let where_ = format!("{BINDINGS_PATH}#{API}");
            for (host, routes) in bound(api, &where_, BINDINGS_PATH, ctx) {
                api_routes = true;
                if !is_hostname(&host) {
                    ctx.error(
                        "policy.bindings_invalid",
                        BINDINGS_PATH,
                        format!("{where_}: '{host}' is not a lowercase hostname"),
                        Some("key each API binding by the host its requests reach"),
                    );
                }
                for (index, route) in routes.iter().enumerate() {
                    let at = format!("{where_}.{host}[{index}]");
                    validate_route(route, &at, BINDINGS_PATH, &judges, ctx);
                }
            }
        }
        if let Some(servers) = bindings.get(MCP) {
            validate_mcp(servers, mcp, &judges, ctx);
        }
    }
    if let Some(routes) = &routes {
        if api_routes {
            ctx.error(
                "policy.routes_invalid",
                ROUTES_PATH,
                format!(
                    "API routes go in one file: {BINDINGS_PATH} `{API}` or {ROUTES_PATH}, not both"
                ),
                Some(format!("move the routes under `{API}` in {BINDINGS_PATH}")),
            );
        }
        for (slug, connector_routes) in bound(
            &Value::Object(routes.clone()),
            ROUTES_PATH,
            ROUTES_PATH,
            ctx,
        ) {
            for (index, route) in connector_routes.iter().enumerate() {
                let at = format!("{ROUTES_PATH}#{slug}[{index}]");
                validate_route(route, &at, ROUTES_PATH, &judges, ctx);
            }
        }
    }
}

fn load(path: &str, ctx: &mut CheckContext) -> Option<Map<String, Value>> {
    if !ctx.has_file(path) {
        return None;
    }
    let Some(content) = ctx.content(path).map(str::to_owned) else {
        ctx.error(
            "policy.unreadable",
            path,
            format!("{path} content was not provided"),
            Some("supply the policy files' content to the validator"),
        );
        return None;
    };
    let parsed: Value = match serde_saphyr::from_str(&content) {
        Ok(value) => value,
        Err(err) => {
            let message = err.to_string();
            ctx.error_at(
                "policy.yaml_malformed",
                path,
                crate::span_from_message(&message),
                format!("{path} is not valid YAML: {message}"),
                Some("fix the YAML syntax"),
            );
            return None;
        }
    };
    match parsed {
        Value::Null => Some(Map::new()),
        Value::Object(map) => Some(map),
        _ => {
            ctx.error(
                "policy.yaml_malformed",
                path,
                format!("{path} must be a mapping"),
                None::<String>,
            );
            None
        }
    }
}

/// The names of the `type: mission` judges in `judges/`, which a route or tool rule may name.
fn mission_judges(ctx: &CheckContext) -> BTreeSet<String> {
    ctx.child_files(JUDGES_DIR)
        .into_iter()
        .filter(|path| crate::is_yaml_path(path))
        .filter_map(|path| ctx.content(path))
        .filter_map(|content| serde_saphyr::from_str::<Value>(content).ok())
        .filter(|judge| judge.get("type").and_then(Value::as_str) == Some("mission"))
        .filter_map(|judge| judge.get("name").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

/// A section that maps each binding to a list of rules.
fn bound(
    raw: &Value,
    where_: &str,
    path: &str,
    ctx: &mut CheckContext,
) -> Vec<(String, Vec<Value>)> {
    let lists = raw.as_object().map(|map| {
        map.iter()
            .map(|(key, rules)| rules.as_array().map(|rules| (key.clone(), rules.clone())))
            .collect::<Option<Vec<_>>>()
    });
    match lists {
        Some(Some(lists)) => lists,
        _ => {
            ctx.error(
                "policy.bindings_invalid",
                path,
                format!("{where_} maps each binding to a list of rules"),
                None::<String>,
            );
            Vec::new()
        }
    }
}

fn validate_route(
    route: &Value,
    at: &str,
    path: &str,
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    let code = if path == ROUTES_PATH {
        "policy.routes_invalid"
    } else {
        "policy.bindings_invalid"
    };
    let Some(map) = route.as_object() else {
        ctx.error(
            code,
            path,
            format!("{at} must be a mapping"),
            None::<String>,
        );
        return;
    };
    if map
        .keys()
        .any(|key| key == "tool" || TOOL_FIELDS.contains(&key.as_str()))
    {
        ctx.error(
            code,
            path,
            format!("{at}: an MCP tool rule goes under `{MCP}` in {BINDINGS_PATH}"),
            Some(
                "routes name a method and a path; tool rules select tools with include and exclude",
            ),
        );
        return;
    }
    unknown_fields(
        map,
        &[RULE_FIELDS, ROUTE_FIELDS].concat(),
        at,
        code,
        path,
        ctx,
    );
    match map.get("method").and_then(Value::as_str) {
        Some(method) if !method.is_empty() && method.chars().all(|ch| ch.is_ascii_uppercase()) => {}
        _ => ctx.error(
            code,
            path,
            format!("{at}.method must be an uppercase HTTP method"),
            None::<String>,
        ),
    }
    match map.get("path").and_then(Value::as_str) {
        Some(route_path) if route_path.starts_with('/') => {}
        _ => ctx.error(
            code,
            path,
            format!("{at}.path must start with '/'"),
            Some("exact, or a prefix ending in *"),
        ),
    }
    validate_rule(map, at, code, path, judges, ctx);
}

fn validate_mcp(
    raw: &Value,
    package: Option<&McpToolPolicy>,
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    let code = "policy.bindings_invalid";
    let where_ = format!("{BINDINGS_PATH}#{MCP}");
    for (server_id, rules) in bound(raw, &where_, BINDINGS_PATH, ctx) {
        if edge_label(&server_id).is_none() {
            ctx.error(
                code,
                BINDINGS_PATH,
                format!("{where_}: '{server_id}' names no MCP server the edge can address"),
                Some("use the server's package.json#pi.mcp.servers id: ASCII letters, digits, '-' and '_'"),
            );
        }
        let ceiling = package.and_then(|policy| policy.get(&safe_mcp_server_id(&server_id)));
        if ceiling.is_none() {
            ctx.error(
                "policy.mcp_server_undeclared",
                BINDINGS_PATH,
                format!("{where_}: '{server_id}' is not declared in package.json#pi.mcp.servers"),
                Some("bind tool rules only to a server the Recipe declares"),
            );
        }
        let mut selectors: Vec<(usize, BTreeSet<String>, BTreeSet<String>)> = Vec::new();
        for (index, rule) in rules.iter().enumerate() {
            let at = format!("{where_}.{server_id}[{index}]");
            let Some(map) = rule.as_object() else {
                ctx.error(
                    code,
                    BINDINGS_PATH,
                    format!("{at} must be a mapping"),
                    None::<String>,
                );
                continue;
            };
            if map
                .keys()
                .any(|key| key == "tool" || ROUTE_FIELDS.contains(&key.as_str()))
            {
                ctx.error(
                    code,
                    BINDINGS_PATH,
                    format!("{at}: a tool rule selects tools with include and exclude"),
                    Some("for example: include: [reserve_table], or include: [\"*\"] with exclude"),
                );
                continue;
            }
            unknown_fields(
                map,
                &[RULE_FIELDS, TOOL_FIELDS].concat(),
                &at,
                code,
                BINDINGS_PATH,
                ctx,
            );
            let include = tool_names(map.get("include"), true, &format!("{at}.include"), ctx);
            let exclude = tool_names(map.get("exclude"), false, &format!("{at}.exclude"), ctx);
            if include.is_empty() {
                ctx.error(
                    code,
                    BINDINGS_PATH,
                    format!("{at}.include must name at least one tool"),
                    Some("an exact tool name, or \"*\" for every tool the server allows"),
                );
            }
            if let Some(ceiling) = ceiling {
                for tool in include.iter().filter(|tool| *tool != "*") {
                    if !mcp_package_policy_allows(ceiling, tool) {
                        ctx.error(
                            code,
                            BINDINGS_PATH,
                            format!("{at}.include names '{tool}', which package.json#pi.mcp does not allow on '{server_id}'"),
                            Some("a tool rule decides only calls the server's tool allowlist admits"),
                        );
                    }
                }
            }
            validate_rule(map, &at, code, BINDINGS_PATH, judges, ctx);
            selectors.push((index, include, exclude));
        }
        if let Some(overlap) = overlap(&selectors) {
            ctx.error(
                "policy.tool_overlap",
                BINDINGS_PATH,
                format!("{where_}.{server_id}: more than one rule names {overlap}"),
                Some("no two of a server's rules may select one tool; a rule including \"*\" excludes every tool another names"),
            );
        }
    }
}

/// A tool two of one server's rules both select: each call matches one rule or
/// none, so the order rules are written in never decides it.
fn overlap(rules: &[(usize, BTreeSet<String>, BTreeSet<String>)]) -> Option<String> {
    let wildcards: Vec<_> = rules
        .iter()
        .filter(|(_, include, _)| include.contains("*"))
        .collect();
    if wildcards.len() > 1 {
        return Some("every tool: only one rule may include \"*\"".to_owned());
    }
    let mut named = BTreeSet::new();
    for (_, include, exclude) in rules
        .iter()
        .filter(|(_, include, _)| !include.contains("*"))
    {
        let selected: BTreeSet<&String> = include.difference(exclude).collect();
        if let Some(tool) = selected.iter().find(|tool| named.contains(**tool)) {
            return Some(format!("'{tool}'"));
        }
        if let Some((_, _, wildcard_exclude)) = wildcards.first() {
            if let Some(tool) = selected
                .iter()
                .find(|tool| !wildcard_exclude.contains(**tool))
            {
                return Some(format!(
                    "'{tool}'; the rule that includes \"*\" must exclude it"
                ));
            }
        }
        named.extend(selected.into_iter().cloned());
    }
    None
}

/// A selector list: exact tool names, and `*` in `include` only.
fn tool_names(
    value: Option<&Value>,
    include: bool,
    at: &str,
    ctx: &mut CheckContext,
) -> BTreeSet<String> {
    let Some(value) = value else {
        return BTreeSet::new();
    };
    let Some(items) = value.as_array() else {
        ctx.error(
            "policy.bindings_invalid",
            BINDINGS_PATH,
            format!("{at} must be a list of tool names"),
            None::<String>,
        );
        return BTreeSet::new();
    };
    let mut names = BTreeSet::new();
    for item in items {
        let name = item.as_str().map(str::trim).unwrap_or_default();
        let valid = !name.is_empty() && (!name.contains('*') || (include && name == "*"));
        if valid {
            names.insert(name.to_owned());
        } else {
            ctx.error(
                "policy.selector_invalid",
                BINDINGS_PATH,
                format!(
                    "{at} entry '{name}' must be {}",
                    if include {
                        "an exact tool name or '*'"
                    } else {
                        "an exact tool name"
                    }
                ),
                None::<String>,
            );
        }
    }
    names
}

/// What a route and a tool rule share: the Cedar action and resource, context, and a judge.
fn validate_rule(
    map: &Map<String, Value>,
    at: &str,
    code: &str,
    path: &str,
    judges: &BTreeSet<String>,
    ctx: &mut CheckContext,
) {
    if !map
        .get("action")
        .and_then(Value::as_str)
        .is_some_and(is_cedar_name)
    {
        ctx.error(
            code,
            path,
            format!("{at}.action must be a Cedar action name"),
            Some("for example: booking.reserve"),
        );
    }
    match map.get("resource").and_then(Value::as_object) {
        None => ctx.error(
            code,
            path,
            format!("{at}.resource must be a mapping with a type"),
            Some("for example: resource: { type: Booking }"),
        ),
        Some(resource) => {
            unknown_fields(
                resource,
                RESOURCE_FIELDS,
                &format!("{at}.resource"),
                code,
                path,
                ctx,
            );
            if !resource
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(is_cedar_name)
            {
                ctx.error(
                    code,
                    path,
                    format!("{at}.resource.type must be a Cedar entity type"),
                    None::<String>,
                );
            }
            if let Some(attributes) = resource.get("attribute_map") {
                let pointers = attributes.as_object().is_some_and(|map| {
                    map.values()
                        .all(|pointer| pointer.as_str().is_some_and(|p| p.starts_with('/')))
                });
                if !pointers {
                    ctx.error(
                        code,
                        path,
                        format!(
                            "{at}.resource.attribute_map maps each attribute to a JSON pointer"
                        ),
                        Some("for example: attribute_map: { party_size: /party_size }"),
                    );
                }
            }
            if let Some(claims) = resource.get("claims") {
                let valid = claims
                    .get("from")
                    .and_then(Value::as_str)
                    .is_some_and(|from| from.starts_with('/'))
                    && claims
                        .get("attributes")
                        .and_then(Value::as_array)
                        .is_some_and(|names| {
                            !names.is_empty() && names.iter().all(Value::is_string)
                        });
                if !valid {
                    ctx.error(
                        code,
                        path,
                        format!(
                            "{at}.resource.claims names a JSON pointer `from` and its `attributes`"
                        ),
                        None::<String>,
                    );
                }
            }
        }
    }
    if let Some(context) = map.get("context") {
        let valid = context.as_array().is_some_and(|items| {
            items
                .iter()
                .all(|item| item.as_str().is_some_and(|name| CONTEXTS.contains(&name)))
        });
        if !valid {
            ctx.error(
                code,
                path,
                format!("{at}.context lists `mission` and `judgement`"),
                None::<String>,
            );
        }
    }
    match map.get("judge") {
        None | Some(Value::Null) => {}
        Some(judge) => match judge.as_str() {
            Some(name) if judges.contains(name) => {}
            name => ctx.error(
                "policy.judge_unknown",
                path,
                format!(
                    "{at}.judge names no `type: mission` judge in {JUDGES_DIR}/: {}",
                    name.unwrap_or("not a name")
                ),
                Some("name a judges/*.yaml file declaring type: mission"),
            ),
        },
    }
}

fn unknown_fields(
    map: &Map<String, Value>,
    fields: &[&str],
    at: &str,
    code: &str,
    path: &str,
    ctx: &mut CheckContext,
) {
    for key in map.keys().filter(|key| !fields.contains(&key.as_str())) {
        ctx.error(
            code,
            path,
            format!("{at} contains unknown field '{key}'"),
            Some(format!("use only {}", fields.join(", "))),
        );
    }
}

fn is_cedar_name(value: &str) -> bool {
    let mut chars = value.chars();
    chars
        .next()
        .is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
}

fn is_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= MAX_EDGE_LABEL
        && label
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        && !label.starts_with('-')
        && !label.ends_with('-')
}

fn is_hostname(host: &str) -> bool {
    host.contains('.') && host.split('.').all(is_label)
}

/// The edge's DNS label for an MCP server id (apps/auth `mcp_service.rs` is the source of truth).
fn edge_label(server_id: &str) -> Option<String> {
    if !server_id.is_ascii() {
        return None;
    }
    let label = server_id.to_ascii_lowercase().replace('_', "-");
    is_label(&label).then_some(label)
}

#[cfg(test)]
mod tests {
    use crate::{check_recipe_files, RecipeFile, RecipeFiles, Report};

    const PACKAGE: &str = r#"{"name":"dining","version":"0.1.0","pi":{"mcp":{"servers":[{"id":"company","tools":{"include":["*"],"exclude":["drop_tables"]}}]}}}"#;
    const JUDGE: &str = "name: dining-consent\ntype: mission\ninstructions: Pass only if the guest agreed.\nai:\n  model: anthropic/claude-haiku-4-5\n";
    const BINDINGS: &str = r#"
api:
  api.booking.example:
    - method: POST
      path: /v1/reserve
      action: booking.reserve
      context: [mission]
      resource: { type: Booking, attribute_map: { offer_id: /offer_id } }
mcp:
  company:
    - include: [manage_restaurant_booking]
      action: dining.manage
      context: [judgement]
      judge: dining-consent
      resource: { type: Reservation, attribute_map: { party_size: /new_party_size } }
    - include: ["*"]
      exclude: [manage_restaurant_booking]
      action: company.use
      resource: { type: Call }
"#;

    fn check(bindings: &str, routes: Option<&str>) -> Report {
        let mut files = vec![
            RecipeFile::new("package.json", PACKAGE),
            RecipeFile::new("policies/schema.cedarschema", "entity Guest;"),
            RecipeFile::new(
                "policies/dining.cedar",
                "permit (principal, action, resource);",
            ),
            RecipeFile::new("policies/bindings.yaml", bindings),
            RecipeFile::new("judges/dining-consent.yaml", JUDGE),
        ];
        if let Some(routes) = routes {
            files.push(RecipeFile::new("policies/routes.yaml", routes));
        }
        check_recipe_files(&RecipeFiles {
            files,
            directories: Vec::new(),
        })
    }

    fn policy_messages(report: &Report) -> Vec<String> {
        report
            .diagnostics
            .iter()
            .filter(|d| d.code.starts_with("policy."))
            .map(|d| format!("{}: {}", d.code, d.message))
            .collect()
    }

    fn refused(bindings: &str, routes: Option<&str>, expected: &str) {
        let messages = policy_messages(&check(bindings, routes));
        assert!(
            messages.iter().any(|m| m.contains(expected)),
            "expected '{expected}' in {messages:#?}"
        );
    }

    #[test]
    fn accepts_api_routes_and_mcp_tool_rules() {
        assert_eq!(
            policy_messages(&check(BINDINGS, None)),
            Vec::<String>::new()
        );
    }

    #[test]
    fn refuses_a_tool_two_rules_select() {
        refused(
            &BINDINGS.replace("      exclude: [manage_restaurant_booking]\n", ""),
            None,
            "policy.tool_overlap",
        );
        refused(
            &BINDINGS
                .replace(
                    "include: [\"*\"]",
                    "include: [manage_restaurant_booking, search]",
                )
                .replace("      exclude: [manage_restaurant_booking]\n", ""),
            None,
            "more than one rule names 'manage_restaurant_booking'",
        );
    }

    #[test]
    fn refuses_the_old_shapes() {
        refused(
            &BINDINGS.replace("api:", "apis:"),
            None,
            "unknown section 'apis'",
        );
        refused(
            &BINDINGS.replace(
                "- include: [manage_restaurant_booking]",
                "- tool: manage_restaurant_booking",
            ),
            None,
            "a tool rule selects tools with include and exclude",
        );
        refused(
            "",
            Some("booking:\n  - include: [reserve]\n    action: booking.reserve\n    resource: { type: Booking }\n"),
            "an MCP tool rule goes under `mcp`",
        );
    }

    #[test]
    fn refuses_a_malformed_rule() {
        refused(
            &BINDINGS.replace("[manage_restaurant_booking]", "[manage_*]"),
            None,
            "policy.selector_invalid",
        );
        refused(
            &BINDINGS.replace("  company:", "  billing:"),
            None,
            "policy.mcp_server_undeclared",
        );
        refused(
            &BINDINGS.replace("judge: dining-consent", "judge: helpful"),
            None,
            "policy.judge_unknown",
        );
        refused(
            &BINDINGS.replace("api.booking.example", "Booking"),
            None,
            "not a lowercase hostname",
        );
        refused(
            &BINDINGS.replace("path: /v1/reserve", "path: v1/reserve"),
            None,
            "path must start with '/'",
        );
        refused(
            &BINDINGS.replace("context: [mission]", "context: [mood]"),
            None,
            "context lists",
        );
        refused(
            &BINDINGS.replace("{ type: Call }", "{ kind: Call }"),
            None,
            "unknown field 'kind'",
        );
        refused(
            &BINDINGS.replace(
                "include: [manage_restaurant_booking]",
                "include: [drop_tables]",
            ),
            None,
            "which package.json#pi.mcp does not allow",
        );
        refused(
            BINDINGS,
            Some("booking:\n  - method: POST\n    path: /v1/x\n    action: a.b\n    resource: { type: X }\n"),
            "API routes go in one file",
        );
    }

    #[test]
    fn accepts_the_legacy_routes_file_alone() {
        let routes = "booking:\n  - method: POST\n    path: /v1/x\n    action: a.b\n    judge: dining-consent\n    resource: { type: X }\n";
        let mcp_only = &BINDINGS[BINDINGS.find("mcp:").unwrap()..];
        assert_eq!(
            policy_messages(&check(mcp_only, Some(routes))),
            Vec::<String>::new()
        );
    }
}
