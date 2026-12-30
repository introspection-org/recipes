//! Pure validation library for Introspection Recipe packages.
//!
//! The core API is I/O-free: [`check_recipe_files`] takes an in-memory
//! [`RecipeFiles`] snapshot of a recipe directory and returns a [`Report`].
//! Hosts own filesystem discovery and any environment-specific policy.

mod judges;
mod locate;
mod policies;
mod prompts;
pub mod resources;
pub mod spec;
pub mod template;
mod training;

pub use prompts::{Suggestion, SUGGESTION_PLACEHOLDERS};

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

/// In-memory snapshot of a recipe directory.
///
/// Paths are relative to the recipe root and use `/` separators. Every
/// ancestor of a file path is implicitly a directory; `directories` only
/// needs entries for directories that contain no files.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipeFiles {
    pub files: Vec<RecipeFile>,
    #[serde(default)]
    pub directories: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipeFile {
    pub path: String,
    /// File content, when the host chose to read it. `None` means the file
    /// exists but its content was not supplied; checks that need the content
    /// report it as unreadable.
    pub content: Option<String>,
}

impl RecipeFile {
    pub fn new(path: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            content: Some(content.into()),
        }
    }

    pub fn unread(path: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            content: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Report {
    pub valid: bool,
    pub diagnostics: Vec<Diagnostic>,
    /// Discovered portable Recipe resources, keyed by resource kind.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub resources: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    #[default]
    Error,
    Warning,
}

impl Severity {
    pub const fn is_error(self) -> bool {
        matches!(self, Self::Error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    pub code: String,
    #[serde(default)]
    pub severity: Severity,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<Span>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub help: Option<String>,
}

/// 1-based source location of a diagnostic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Span {
    pub line: usize,
    pub column: usize,
}

type JsonMap = serde_json::Map<String, JsonValue>;

#[derive(Debug, Clone)]
struct Package {
    name: Option<String>,
    version: Option<String>,
    pi: Option<JsonValue>,
    /// `dependencies` entries with a version.
    dependencies: BTreeSet<String>,
    /// Every `dependencies` key, with or without a version.
    dependency_keys: BTreeSet<String>,
    /// `peerDependencies` entries with a version.
    peer_dependencies: BTreeSet<String>,
    /// Every `peerDependencies` key, with or without a version.
    peer_dependency_keys: BTreeSet<String>,
    runtime_dependencies: bool,
    package_manager: Option<String>,
}

#[derive(Debug, Clone)]
struct ResourcePatterns {
    explicit: bool,
    patterns: Vec<String>,
}

#[derive(Debug, Clone)]
struct RawAgent {
    name: String,
    path: String,
    from: Option<String>,
    fields: HashSet<AgentField>,
    skills: Option<Vec<String>>,
    /// The skills this file's `phases` list, when it declares `phases`.
    phase_skills: Option<Vec<String>>,
    subagents: Option<Vec<String>>,
    tools: Option<McpToolSelectors>,
    mcp: Option<AgentMcpConfig>,
    /// The file's own `ai` block, or its legacy `model` block read as one, as Recipes reads it.
    ai: Option<JsonValue>,
    /// Whether `ai` came from a legacy `model` block, whose own conflicts no other check reports.
    ai_from_model: bool,
}

#[derive(Debug, Clone, Default)]
struct McpToolSelectors {
    include: Option<BTreeSet<String>>,
    exclude: Option<BTreeSet<String>>,
    defer: Option<BTreeSet<String>>,
    eager: Option<BTreeSet<String>>,
    /// The tools whose own calls alone may reach the server.
    behind: Option<BTreeSet<String>>,
}

type McpToolPolicy = BTreeMap<String, McpToolSelectors>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolMode {
    Cli,
    Tools,
    Codemode,
}

#[derive(Debug, Clone, Default)]
struct AgentMcpConfig {
    mode: Option<ToolMode>,
    servers: BTreeMap<String, McpToolSelectors>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum AgentField {
    ModelName,
}

impl AgentField {
    const REQUIRED: [Self; 1] = [Self::ModelName];

    const fn label(self) -> &'static str {
        match self {
            Self::ModelName => "model.name",
        }
    }

    const fn help(self) -> Option<&'static str> {
        match self {
            Self::ModelName => Some("set a model or inherit one from a base agent"),
        }
    }
}

struct CheckContext {
    files: BTreeMap<String, Option<String>>,
    directories: BTreeSet<String>,
    diagnostics: Vec<Diagnostic>,
}

impl CheckContext {
    fn new(input: &RecipeFiles) -> Self {
        let mut files = BTreeMap::new();
        let mut directories = BTreeSet::new();
        for file in &input.files {
            let path = normalize_relative(&file.path);
            if path.is_empty() {
                continue;
            }
            for ancestor in ancestor_dirs(&path) {
                directories.insert(ancestor);
            }
            files.insert(path, file.content.clone());
        }
        for directory in &input.directories {
            let path = normalize_relative(directory);
            if path.is_empty() {
                continue;
            }
            for ancestor in ancestor_dirs(&path) {
                directories.insert(ancestor);
            }
            directories.insert(path);
        }
        Self {
            files,
            directories,
            diagnostics: Vec::new(),
        }
    }

    fn has_file(&self, path: &str) -> bool {
        self.files.contains_key(path)
    }

    fn has_dir(&self, path: &str) -> bool {
        self.directories.contains(path)
    }

    fn path_exists(&self, path: &str) -> bool {
        self.has_file(path) || self.has_dir(path)
    }

    fn content(&self, path: &str) -> Option<&str> {
        self.files.get(path).and_then(Option::as_deref)
    }

    /// Files that are direct children of `dir`.
    fn child_files(&self, dir: &str) -> Vec<&str> {
        let prefix = format!("{dir}/");
        self.files
            .range(prefix.clone()..)
            .take_while(|(path, _)| path.starts_with(&prefix))
            .filter(|(path, _)| !path[prefix.len()..].contains('/'))
            .map(|(path, _)| path.as_str())
            .collect()
    }

    /// Directories that are direct children of `dir`.
    fn child_dirs(&self, dir: &str) -> Vec<String> {
        let prefix = format!("{dir}/");
        self.directories
            .range(prefix.clone()..)
            .take_while(|path| path.starts_with(&prefix))
            .filter(|path| !path[prefix.len()..].contains('/'))
            .cloned()
            .collect()
    }

    fn push(
        &mut self,
        code: impl Into<String>,
        severity: Severity,
        path: impl Into<String>,
        span: Option<Span>,
        message: impl Into<String>,
        help: Option<impl Into<String>>,
    ) {
        self.diagnostics.push(Diagnostic {
            code: code.into(),
            severity,
            path: path.into(),
            span,
            message: message.into(),
            help: help.map(Into::into),
        });
    }

    fn error(
        &mut self,
        code: impl Into<String>,
        path: impl Into<String>,
        message: impl Into<String>,
        help: Option<impl Into<String>>,
    ) {
        self.push(code, Severity::Error, path, None, message, help);
    }

    fn warning(
        &mut self,
        code: impl Into<String>,
        path: impl Into<String>,
        message: impl Into<String>,
        help: Option<impl Into<String>>,
    ) {
        self.push(code, Severity::Warning, path, None, message, help);
    }

    fn error_at(
        &mut self,
        code: impl Into<String>,
        path: impl Into<String>,
        span: Option<Span>,
        message: impl Into<String>,
        help: Option<impl Into<String>>,
    ) {
        self.push(code, Severity::Error, path, span, message, help);
    }
}

/// Validate the portable structure of an in-memory Recipe snapshot.
///
/// This function does not apply host, deployment, package-manager, or
/// publication policy.
pub fn check_recipe_files(input: &RecipeFiles) -> Report {
    let mut ctx = CheckContext::new(input);
    let mut resource_counts = BTreeMap::new();

    let package = read_package(&mut ctx);
    let mut training_agents = None;
    let mut declared_mcp_ids = None;
    if let Some(package) = package {
        validate_package_identity(&package, &mut ctx);
        validate_dependency_package(&package, &mut ctx);
        let resources = validate_pi_config(&package, &mut ctx);
        let declared_mcp_servers: BTreeSet<String> = package
            .pi
            .as_ref()
            .and_then(JsonValue::as_object)
            .and_then(|pi| mcp_tool_policy(pi.get("mcp")))
            .map(|policy| policy.into_keys().collect())
            .unwrap_or_default();
        validate_mcp_local_config(&declared_mcp_servers, &mut ctx);
        declared_mcp_ids = Some(declared_mcp_servers);
        validate_api_local_config(&mut ctx);
        validate_mcp_local_example(&mut ctx);

        let mcp_tool_policy = package
            .pi
            .as_ref()
            .and_then(JsonValue::as_object)
            .and_then(|pi| mcp_tool_policy(pi.get("mcp")));
        let dependency_skills = resolve_dependency_skills(&package, &mut ctx);
        let agent_paths = resolve_agents(&resources, &ctx);
        resource_counts.insert("agents".to_owned(), agent_paths.len());
        for key in ["extensions", "skills", "prompts"] {
            if let Some(paths) = resources.get(key) {
                resource_counts.insert(key.to_owned(), paths.len());
            }
        }
        let uninstalled = uninstalled_agent_dependencies(&package, &ctx);
        if let Some(paths) = resources.get("prompts") {
            let agent_names = AgentSet {
                by_name: declared_agent_names(&agent_paths, &ctx),
                uninstalled: uninstalled.clone(),
            };
            prompts::validate_prompt_templates(paths, &agent_names, &mut ctx);
        }
        training_agents = Some(AgentSet {
            by_name: declared_agent_names(&agent_paths, &ctx),
            uninstalled: uninstalled.clone(),
        });
        validate_browser_decisions(&agent_paths, &package, uninstalled.is_empty(), &mut ctx);
        if uninstalled.is_empty() {
            validate_output_agents(&agent_paths, &package, &mut ctx);
        }
        validate_agents(
            &agent_paths,
            &resources,
            &dependency_skills,
            uninstalled,
            mcp_tool_policy.as_ref(),
            &agent_tool_catalog(&package),
            &mut ctx,
        );
    }

    let judge_count = judges::validate_judges(&mut ctx);
    policies::validate_policy_bindings(declared_mcp_ids.as_ref(), &mut ctx);
    if judge_count > 0 {
        resource_counts.insert("judges".to_owned(), judge_count);
    }
    let training_count = training::validate_training_specs(training_agents.as_ref(), &mut ctx);
    if training_count > 0 {
        resource_counts.insert("training".to_owned(), training_count);
    }

    if let Some(source) = ctx.content(PACKAGE_JSON).map(str::to_owned) {
        for diagnostic in &mut ctx.diagnostics {
            if diagnostic.path == PACKAGE_JSON && diagnostic.span.is_none() {
                diagnostic.span = locate::package_json_span(&source, &diagnostic.message);
            }
        }
    }

    let valid = !ctx
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.severity.is_error());
    Report {
        valid,
        diagnostics: ctx.diagnostics,
        resources: resource_counts,
    }
}

/// A Recipe's suggestions: the prompt templates its `pi.prompts` (or
/// `prompts/` by convention) selects that are marked `suggest: true`, in file
/// order. Empty when none are marked or the package can't be read; run
/// [`check_recipe_files`] for the reasons.
pub fn list_recipe_suggestions(input: &RecipeFiles) -> Vec<Suggestion> {
    let mut ctx = CheckContext::new(input);
    let Some(package) = read_package(&mut ctx) else {
        return Vec::new();
    };
    let Some(valid) = validate_pi_config(&package, &mut ctx).remove("prompts") else {
        return Vec::new();
    };
    // `valid` is sorted; Pi reads `pi.prompts` in the order it's written
    // (sorted within a glob), and the first template with a name wins.
    let pi = package.pi.as_ref().and_then(JsonValue::as_object);
    let patterns = resource_patterns(
        "prompts",
        pi.and_then(|pi| pi.get("prompts")),
        false,
        &mut ctx,
    );
    let mut ordered: Vec<String> = Vec::new();
    for pattern in &patterns.patterns {
        for path in match_paths(&ctx, pattern) {
            if valid.contains(&path) && !ordered.contains(&path) {
                ordered.push(path);
            }
        }
    }
    prompts::read_suggestions(&ordered, &ctx)
}

const PACKAGE_JSON: &str = "package.json";
const MAX_INHERITANCE_DEPTH: usize = 128;

fn read_package(ctx: &mut CheckContext) -> Option<Package> {
    if !ctx.has_file(PACKAGE_JSON) {
        ctx.error(
            "package.manifest_missing",
            PACKAGE_JSON,
            "Recipe is missing package.json",
            Some("add package.json with a pi object"),
        );
        return None;
    }
    let Some(content) = ctx.content(PACKAGE_JSON).map(str::to_owned) else {
        ctx.error(
            "package.manifest_unreadable",
            PACKAGE_JSON,
            "package.json content was not provided",
            Some("supply package.json content to the validator"),
        );
        return None;
    };

    let parsed: JsonValue = match serde_json::from_str(&content) {
        Ok(value) => value,
        Err(err) => {
            let span = Some(Span {
                line: err.line(),
                column: err.column(),
            });
            ctx.error_at(
                "package.manifest_malformed",
                PACKAGE_JSON,
                span,
                format!("package.json is not valid JSON: {err}"),
                Some("fix package.json syntax"),
            );
            return None;
        }
    };

    let Some(object) = parsed.as_object() else {
        ctx.error(
            "package.manifest_invalid",
            PACKAGE_JSON,
            "package.json must be an object",
            Some("make the top-level JSON value an object"),
        );
        return None;
    };

    let pi = object.get("pi").cloned();
    if !matches!(pi.as_ref(), Some(JsonValue::Object(_))) {
        ctx.error(
            "package.pi_missing",
            PACKAGE_JSON,
            "package.json is missing a pi object",
            Some(
                "add package.json#pi; it may be empty when using conventional resource directories",
            ),
        );
    }

    Some(Package {
        name: string_value(object.get("name")),
        version: string_value(object.get("version")),
        pi,
        dependencies: object
            .get("dependencies")
            .and_then(JsonValue::as_object)
            .map(|dependencies| {
                dependencies
                    .iter()
                    .filter_map(|(name, version)| {
                        string_value(Some(version)).map(|_| name.to_owned())
                    })
                    .collect()
            })
            .unwrap_or_default(),
        dependency_keys: object_keys(object.get("dependencies")),
        peer_dependencies: versioned_keys(object.get("peerDependencies")),
        peer_dependency_keys: object_keys(object.get("peerDependencies")),
        runtime_dependencies: has_non_empty_object(object.get("dependencies"))
            || has_non_empty_object(object.get("optionalDependencies")),
        package_manager: string_value(object.get("packageManager")),
    })
}

fn validate_package_identity(package: &Package, ctx: &mut CheckContext) {
    if package.name.is_none() {
        ctx.error(
            "package.name_missing",
            PACKAGE_JSON,
            "Package is missing name",
            Some("set package.json#name to the recipe identifier"),
        );
    }
}

fn validate_dependency_package(package: &Package, ctx: &mut CheckContext) {
    validate_peers(package, ctx);
    if package.runtime_dependencies && !has_dependency_lockfile(ctx) {
        ctx.warning(
            "package.lockfile_missing",
            PACKAGE_JSON,
            "Recipe declares runtime dependencies but has no lockfile",
            Some("commit pnpm-lock.yaml"),
        );
    }

    if let Some(package_manager) = package.package_manager.as_deref() {
        // Corepack refuses to run pnpm when this names another manager, so the
        // documented install aborts before any lockfile rule applies.
        if !is_pnpm_package_manager(package_manager) {
            ctx.error(
                "package.package_manager_not_pnpm",
                PACKAGE_JSON,
                format!("packageManager must be pnpm@<version>, not '{package_manager}'"),
                Some("Corepack rejects a bare name or a partial version; or remove the field"),
            );
        }
    }

    for lockfile in FOREIGN_LOCKFILES {
        if ctx.has_file(lockfile) {
            ctx.error(
                "package.lockfile_not_pnpm",
                lockfile,
                format!("Recipes install with pnpm, so {lockfile} is never read"),
                Some("delete it and commit pnpm-lock.yaml instead"),
            );
        }
    }

    for lockfile in ["package-lock.json", "npm-shrinkwrap.json"] {
        let Some(content) = ctx.content(lockfile).map(str::to_owned) else {
            continue;
        };
        let parsed: JsonValue = match serde_json::from_str(&content) {
            Ok(value) => value,
            Err(err) => {
                ctx.error(
                    "package.lockfile_malformed",
                    lockfile,
                    format!("{lockfile} is not valid JSON: {err}"),
                    Some("regenerate the lockfile from the current package.json"),
                );
                continue;
            }
        };
        let Some(root) = parsed.as_object() else {
            continue;
        };
        let package_root = root
            .get("packages")
            .and_then(JsonValue::as_object)
            .and_then(|packages| packages.get(""))
            .and_then(JsonValue::as_object);
        for (location, entry) in [("top-level", Some(root)), ("packages[\"\"]", package_root)] {
            let Some(entry) = entry else {
                continue;
            };
            for (field, expected) in [
                ("name", package.name.as_deref()),
                ("version", package.version.as_deref()),
            ] {
                if let (Some(expected), Some(actual)) = (expected, string_value(entry.get(field))) {
                    if expected != actual {
                        ctx.error(
                            format!("package.lockfile_{field}_mismatch"),
                            lockfile,
                            format!(
                                "{lockfile} {location} {field} '{actual}' does not match package.json '{expected}'"
                            ),
                            Some("regenerate the lockfile after changing Recipe identity"),
                        );
                    }
                }
            }
        }
    }
}

/// Corepack requires a complete `name@semver` descriptor: it refuses a bare
/// name ("No version specified") and a partial version ("expected a semver
/// version"), so validating the name alone still lets the install abort.
fn is_pnpm_package_manager(declared: &str) -> bool {
    let Some(version) = declared.strip_prefix("pnpm@") else {
        return false;
    };
    // Corepack accepts an optional `+<hash>` integrity suffix after the version.
    let version = version.split_once('+').map_or(version, |(head, _)| head);
    let (core, _) = version.split_once('-').unwrap_or((version, ""));
    let mut parts = core.split('.');
    let numeric = |part: Option<&str>| {
        part.is_some_and(|value| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
    };
    numeric(parts.next())
        && numeric(parts.next())
        && numeric(parts.next())
        && parts.next().is_none()
}

/// The one lockfile a Recipe may carry: `install-recipe-dependencies` runs
/// `pnpm install --frozen-lockfile`, which reads no other.
const PNPM_LOCKFILE: &str = "pnpm-lock.yaml";
const FOREIGN_LOCKFILES: [&str; 3] = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock"];

const MCP_LOCAL_CONFIG: &str = ".pi/mcp.local.json";
const MCP_LOCAL_EXAMPLE: &str = ".pi/mcp.local.example.json";
const LOCAL_CONFIG_PRESENT: &str = "package.local_config_present";
const LOCAL_CONFIG_HELP: &str = "commit only evaluation bindings: every server a declared id, once, streamable_http to a loopback or single-label host such as http://localhost:<port>/mcp or a compose service's http://fakes:<port>/<id>/mcp, with no auth flow; keep any other local configuration out of the Recipe";

/// A committed `.pi/mcp.local.json` is accepted only as an evaluation binding:
/// every server is a declared id reaching a loopback address or a compose
/// service over streamable HTTP, so the file can stand a fake in for a declared
/// server and nothing else. An evaluation runs the fake beside the Recipe; a
/// real endpoint or credential stays local.
fn validate_mcp_local_config(declared: &BTreeSet<String>, ctx: &mut CheckContext) {
    if !ctx.has_file(MCP_LOCAL_CONFIG) {
        return;
    }
    let Some(content) = ctx.content(MCP_LOCAL_CONFIG).map(str::to_owned) else {
        ctx.error(
            LOCAL_CONFIG_PRESENT,
            MCP_LOCAL_CONFIG,
            "Local capability configuration must not be distributed with a Recipe: .pi/mcp.local.json content was not provided, so it cannot be accepted as an evaluation binding",
            Some(LOCAL_CONFIG_HELP),
        );
        return;
    };
    for reason in non_evaluation_binding_reasons(&content, declared) {
        ctx.error(
            LOCAL_CONFIG_PRESENT,
            MCP_LOCAL_CONFIG,
            format!(
                "Local capability configuration must not be distributed with a Recipe: {reason}"
            ),
            Some(LOCAL_CONFIG_HELP),
        );
    }
}

/// Everything in a `.pi/mcp.local.json` that makes it more than an evaluation
/// binding. Empty means every server is a declared id, named once, at a
/// loopback or single-label streamable HTTP endpoint.
fn non_evaluation_binding_reasons(content: &str, declared: &BTreeSet<String>) -> Vec<String> {
    let parsed: JsonValue = match serde_json::from_str(content) {
        Ok(value) => value,
        Err(err) => return vec![format!(".pi/mcp.local.json is not valid JSON: {err}")],
    };
    let JsonValue::Object(map) = parsed else {
        return vec![".pi/mcp.local.json must be an object".to_owned()];
    };
    let Some(servers) = map.get("servers") else {
        return Vec::new();
    };
    let JsonValue::Array(servers) = servers else {
        return vec!["servers must be an array".to_owned()];
    };
    let mut reasons = Vec::new();
    let mut seen = BTreeSet::new();
    for (index, server) in servers.iter().enumerate() {
        let JsonValue::Object(server) = server else {
            reasons.push(format!("servers[{index}] must be an object"));
            continue;
        };
        // An id the package does not declare is ignored at run time, so a
        // misspelling would silently fall through to the live endpoint.
        match string_value(server.get("id")).filter(|id| !id.trim().is_empty()) {
            None => reasons.push(format!("servers[{index}].id must be a non-empty string")),
            Some(id) => {
                let normalized = safe_mcp_server_id(&id);
                if !declared.contains(&normalized) {
                    reasons.push(format!(
                        "servers[{index}].id \"{id}\" is not declared in package.json#pi.mcp.servers"
                    ));
                }
                if !seen.insert(normalized) {
                    reasons.push(format!(
                        "servers[{index}].id \"{id}\" is bound more than once"
                    ));
                }
            }
        }
        if let Some(transport) = server.get("transport") {
            if string_value(Some(transport)).as_deref() != Some("streamable_http") {
                reasons.push(format!(
                    "servers[{index}].transport must be streamable_http"
                ));
            }
        }
        for key in ["auth", "command"] {
            if server.contains_key(key) {
                reasons.push(format!(
                    "servers[{index}].{key} binds more than a loopback endpoint"
                ));
            }
        }
        match string_value(server.get("url")) {
            Some(url) if is_evaluation_http_url(&url) => {}
            _ => reasons.push(format!(
                "servers[{index}].url must be an absolute HTTP(S) URL to a loopback host (localhost, 127.0.0.0/8 or ::1) or a single-label compose service name; an environment reference is not expanded in a committed binding"
            )),
        }
        match server.get("headers") {
            None => {}
            Some(JsonValue::Object(headers)) => {
                for (key, value) in headers {
                    if !matches!(value, JsonValue::String(_)) {
                        reasons.push(format!("servers[{index}].headers.{key} must be a string"));
                    }
                }
            }
            Some(_) => reasons.push(format!("servers[{index}].headers must be an object")),
        }
    }
    reasons
}

const API_LOCAL_CONFIG: &str = ".pi/api.local.json";
const API_LOCAL_CONFIG_HELP: &str = "commit only evaluation bindings in .pi/api.local.json: {\"apis\":[{\"host\",\"url\",\"headers\"?}]}, every host a bare hostname, once, bound to a loopback or single-label host such as http://localhost:<port>/<vendor> or a compose service's http://fakes:<port>/<vendor>, with literal header values only; keep any other local configuration out of the Recipe";

/// A committed `.pi/api.local.json` is accepted only as an evaluation binding:
/// every vendor host is sent to a loopback address or a compose service, so
/// the file can stand a fake in for a vendor API and nothing else. Whether a
/// host is one the Recipe's modules call is module data, checked at run time.
fn validate_api_local_config(ctx: &mut CheckContext) {
    if !ctx.has_file(API_LOCAL_CONFIG) {
        return;
    }
    let Some(content) = ctx.content(API_LOCAL_CONFIG).map(str::to_owned) else {
        ctx.error(
            LOCAL_CONFIG_PRESENT,
            API_LOCAL_CONFIG,
            "Local capability configuration must not be distributed with a Recipe: .pi/api.local.json content was not provided, so it cannot be accepted as an evaluation binding",
            Some(API_LOCAL_CONFIG_HELP),
        );
        return;
    };
    for reason in non_evaluation_api_binding_reasons(&content) {
        ctx.error(
            LOCAL_CONFIG_PRESENT,
            API_LOCAL_CONFIG,
            format!(
                "Local capability configuration must not be distributed with a Recipe: {reason}"
            ),
            Some(API_LOCAL_CONFIG_HELP),
        );
    }
}

/// Everything in a `.pi/api.local.json` that makes it more than an evaluation
/// binding. Empty means every entry binds a bare hostname, named once, to a
/// loopback or single-label HTTP(S) URL with literal headers.
fn non_evaluation_api_binding_reasons(content: &str) -> Vec<String> {
    let parsed: JsonValue = match serde_json::from_str(content) {
        Ok(value) => value,
        Err(err) => return vec![format!(".pi/api.local.json is not valid JSON: {err}")],
    };
    let JsonValue::Object(map) = parsed else {
        return vec![".pi/api.local.json must be an object".to_owned()];
    };
    let mut reasons: Vec<String> = map
        .keys()
        .filter(|key| key.as_str() != "apis")
        .map(|key| format!(".pi/api.local.json has unknown field '{key}'"))
        .collect();
    let Some(apis) = map.get("apis") else {
        reasons.push(".pi/api.local.json must have an apis array".to_owned());
        return reasons;
    };
    let JsonValue::Array(apis) = apis else {
        reasons.push("apis must be an array".to_owned());
        return reasons;
    };
    let mut seen = BTreeSet::new();
    for (index, api) in apis.iter().enumerate() {
        let JsonValue::Object(api) = api else {
            reasons.push(format!("apis[{index}] must be an object"));
            continue;
        };
        for key in api.keys() {
            if !matches!(key.as_str(), "host" | "url" | "headers") {
                reasons.push(format!("apis[{index}] has unknown field '{key}'"));
            }
        }
        match api.get("host").and_then(JsonValue::as_str) {
            Some(host) if is_bare_hostname(host) => {
                if !seen.insert(host.to_ascii_lowercase()) {
                    reasons.push(format!(
                        "apis[{index}].host \"{host}\" is bound more than once"
                    ));
                }
            }
            _ => reasons.push(format!(
                "apis[{index}].host must be a bare hostname such as graph.microsoft.com, without scheme, port or path"
            )),
        }
        match api.get("url").and_then(JsonValue::as_str) {
            Some(url) if is_evaluation_http_url(url) => {}
            _ => reasons.push(format!(
                "apis[{index}].url must be an absolute HTTP(S) URL to a loopback host (localhost, 127.0.0.0/8 or ::1) or a single-label compose service name; an environment reference is not expanded in a committed binding"
            )),
        }
        match api.get("headers") {
            None => {}
            Some(JsonValue::Object(headers)) => {
                for (key, value) in headers {
                    match value {
                        JsonValue::String(value) if !value.contains("${") => {}
                        JsonValue::String(_) => reasons.push(format!(
                            "apis[{index}].headers.{key} must be a literal; an environment reference is not expanded in a committed binding"
                        )),
                        _ => reasons.push(format!("apis[{index}].headers.{key} must be a string")),
                    }
                }
            }
            Some(_) => reasons.push(format!("apis[{index}].headers must be an object")),
        }
    }
    reasons
}

/// A hostname alone: dot-separated DNS labels, no scheme, port, path or
/// trailing dot.
fn is_bare_hostname(host: &str) -> bool {
    !host.is_empty() && host.len() <= 253 && host.split('.').all(is_dns_label)
}

/// A loopback address, or a single DNS label such as a compose service name: a
/// name without a dot is never a public domain, and resolves only on the
/// evaluation's own network.
fn is_evaluation_http_url(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(domain)) => is_dns_label(domain),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

fn is_dns_label(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn validate_mcp_local_example(ctx: &mut CheckContext) {
    if !ctx.has_file(MCP_LOCAL_EXAMPLE) {
        return;
    }
    let Some(content) = ctx.content(MCP_LOCAL_EXAMPLE).map(str::to_owned) else {
        ctx.error(
            "mcp.local_example_unreadable",
            MCP_LOCAL_EXAMPLE,
            "MCP local example content was not provided",
            Some("supply .pi/mcp.local.example.json content to the validator"),
        );
        return;
    };
    let parsed: JsonValue = match serde_json::from_str(&content) {
        Ok(value) => value,
        Err(err) => {
            ctx.error_at(
                "mcp.local_example_malformed",
                MCP_LOCAL_EXAMPLE,
                Some(Span {
                    line: err.line(),
                    column: err.column(),
                }),
                format!(".pi/mcp.local.example.json is not valid JSON: {err}"),
                Some("fix the local MCP config template JSON"),
            );
            return;
        }
    };
    let JsonValue::Object(map) = parsed else {
        ctx.error(
            "mcp.local_example_invalid",
            MCP_LOCAL_EXAMPLE,
            ".pi/mcp.local.example.json must be an object",
            Some("fix the file structure or remove the optional example"),
        );
        return;
    };
    let Some(servers) = map.get("servers") else {
        return;
    };
    let JsonValue::Array(servers) = servers else {
        ctx.error(
            "mcp.local_example_invalid",
            MCP_LOCAL_EXAMPLE,
            ".pi/mcp.local.example.json servers must be an array",
            Some("fix the server list or remove the optional example"),
        );
        return;
    };
    for (index, server) in servers.iter().enumerate() {
        let JsonValue::Object(server) = server else {
            ctx.error(
                "mcp.local_example_invalid",
                MCP_LOCAL_EXAMPLE,
                format!("servers[{index}] must be an object"),
                Some("fix the server entry or remove it"),
            );
            continue;
        };
        for key in ["id", "name", "transport", "url"] {
            if let Some(value) = server.get(key) {
                if string_value(Some(value)).is_none() {
                    ctx.error(
                        "mcp.local_example_invalid",
                        MCP_LOCAL_EXAMPLE,
                        format!("servers[{index}].{key} must be a non-empty string"),
                        Some("remove the field or provide a non-empty value"),
                    );
                }
            }
        }
        if let Some(headers) = server.get("headers") {
            let JsonValue::Object(headers) = headers else {
                ctx.error(
                    "mcp.local_example_invalid",
                    MCP_LOCAL_EXAMPLE,
                    format!("servers[{index}].headers must be an object"),
                    Some("remove headers or make it a string-valued mapping"),
                );
                continue;
            };
            for (key, value) in headers {
                if !matches!(value, JsonValue::String(_)) {
                    ctx.error(
                        "mcp.local_example_invalid",
                        MCP_LOCAL_EXAMPLE,
                        format!("servers[{index}].headers.{key} must be a string"),
                        Some("remove the header or provide a string value"),
                    );
                }
            }
        }
    }
}

fn validate_pi_config(
    package: &Package,
    ctx: &mut CheckContext,
) -> HashMap<&'static str, Vec<String>> {
    let mut resolved = HashMap::new();
    let Some(JsonValue::Object(pi)) = package.pi.as_ref() else {
        return resolved;
    };
    let known: HashSet<&str> = [
        "agents",
        "extensions",
        "skills",
        "prompts",
        "channels",
        "documents",
        "productivity",
        "search",
        "issues",
        "signature",
        "browser",
        "outputs",
        "mcp",
        "runtime",
        "evals",
    ]
    .into_iter()
    .collect();
    for key in pi.keys() {
        if !known.contains(key.as_str()) {
            ctx.error(
                "pi.unknown_key",
                PACKAGE_JSON,
                format!("package.json#pi contains unknown key '{key}'"),
                Some(
                    "remove unknown pi keys or update introspection-recipe-check if this is a new recipe field",
                ),
            );
        }
    }

    let agents = resource_patterns("agents", pi.get("agents"), true, ctx);
    let extensions = resource_patterns("extensions", pi.get("extensions"), false, ctx);
    let skills = resource_patterns("skills", pi.get("skills"), false, ctx);
    let prompts = resource_patterns("prompts", pi.get("prompts"), false, ctx);

    for (key, patterns, required) in [
        ("agents", agents, true),
        ("extensions", extensions, false),
        ("skills", skills, false),
        ("prompts", prompts, false),
    ] {
        let deferred = key == "agents"
            && patterns
                .patterns
                .iter()
                .any(|pattern| uninstalled_dependency_of(pattern, package, ctx).is_some());
        let paths = resolve_resource_patterns(key, &patterns, required, package, ctx);
        // Agents only in an uninstalled dependency are warned about, not missing.
        if required && paths.is_empty() && !deferred {
            ctx.error(
                "package.agents_missing",
                PACKAGE_JSON,
                "Recipe declares no loadable agents",
                Some("add agents/*.yaml or configure package.json#pi.agents"),
            );
        }
        resolved.insert(key, paths);
    }

    if let Some(channels) = pi.get("channels") {
        validate_channel_config(channels, package, ctx);
    }
    if let Some(documents) = pi.get("documents") {
        validate_documents_config(documents, package, ctx);
    }
    if let Some(productivity) = pi.get("productivity") {
        validate_productivity_config(productivity, package, ctx);
    }
    if let Some(search) = pi.get("search") {
        validate_provider_family(&SEARCH_FAMILY, search, package, ctx);
    }
    if let Some(issues) = pi.get("issues") {
        validate_provider_family(&ISSUES_FAMILY, issues, package, ctx);
    }
    if let Some(signature) = pi.get("signature") {
        validate_provider_family(&SIGNATURE_FAMILY, signature, package, ctx);
    }
    if let Some(browser) = pi.get("browser") {
        validate_browser_config(browser, ctx);
    }
    if let Some(outputs) = pi.get("outputs") {
        validate_outputs_config(outputs, ctx);
    }
    validate_mcp_config(pi.get("mcp"), ctx);
    validate_runtime_config(pi.get("runtime"), ctx);
    validate_recipe_python_project(pi.get("runtime"), ctx);
    validate_evals_config(pi.get("evals"), ctx);

    resolved
}

/// The companion packages: the first-party channel, document format,
/// productivity provider and search provider packages Recipes installs alongside itself, so a Recipe may omit them. They are the
/// keys of `optionalDependencies` in the `@introspection-ai/recipes`
/// package.json; a test keeps the two in step.
const COMPANION_PACKAGES: [&str; 11] = [
    "@introspection-ai/recipe-channel-slack",
    "@introspection-ai/recipe-documents-docx",
    "@introspection-ai/recipe-documents-html",
    "@introspection-ai/recipe-documents-pdf",
    "@introspection-ai/recipe-documents-pptx",
    "@introspection-ai/recipe-documents-xlsx",
    "@introspection-ai/recipe-productivity-google",
    "@introspection-ai/recipe-productivity-microsoft",
    "@introspection-ai/recipe-issues",
    "@introspection-ai/recipe-search",
    "@introspection-ai/recipe-signature",
];

fn versioned_keys(value: Option<&JsonValue>) -> BTreeSet<String> {
    value
        .and_then(JsonValue::as_object)
        .map(|object| {
            object
                .iter()
                .filter(|(_, version)| string_value(Some(version)).is_some())
                .map(|(name, _)| name.to_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn object_keys(value: Option<&JsonValue>) -> BTreeSet<String> {
    value
        .and_then(JsonValue::as_object)
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default()
}

/// The packages the host imports itself and so always provides: Recipes and
/// Recipes' own `peerDependencies`. A test keeps the two in step.
const HOST_PEER_PACKAGES: [&str; 7] = [
    "@introspection-ai/recipes",
    "@opentelemetry/api",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-tui",
    "typebox",
];

/// Why a channel or document declaration's package is declared wrongly. In
/// `dependencies` with a version, the Recipe brings and pins it; in
/// `peerDependencies`, the platform provides it (see `validate_peers`).
/// Omitted entirely, only a companion package is supplied; every other package
/// must be declared.
fn declaration_package_problem(
    declaration: &str,
    package_name: &str,
    package: &Package,
) -> Option<String> {
    let required = format!("{declaration} requires dependency '{package_name}'");
    if package.dependency_keys.contains(package_name) {
        return (!package.dependencies.contains(package_name)).then_some(required);
    }
    if package.peer_dependency_keys.contains(package_name) {
        return None;
    }
    (!COMPANION_PACKAGES.contains(&package_name)).then_some(required)
}

/// A peer means the platform running the Recipe provides it: the managed
/// install never installs peers. Each needs a version range; one that is
/// neither a host import nor a companion package is a warning, since a standard
/// platform does not provide it.
fn validate_peers(package: &Package, ctx: &mut CheckContext) {
    for name in &package.peer_dependency_keys {
        if !package.peer_dependencies.contains(name) {
            ctx.error(
                "package.peer_version_missing",
                PACKAGE_JSON,
                format!("package.json#peerDependencies '{name}' needs a version range"),
                Some("give the peer a range, such as >=1.0.0"),
            );
        } else if !HOST_PEER_PACKAGES.contains(&name.as_str())
            && !COMPANION_PACKAGES.contains(&name.as_str())
        {
            ctx.warning(
                "package.peer_not_provided_by_default",
                PACKAGE_JSON,
                format!("package.json#peerDependencies '{name}' is not provided by a standard platform: the platform running the Recipe must provide it, or the runtime image build fails"),
                Some("add it to dependencies to bring it with the Recipe"),
            );
        }
    }
}

fn validate_channel_config(value: &JsonValue, package: &Package, ctx: &mut CheckContext) {
    let JsonValue::Array(connectors) = value else {
        ctx.error(
            "pi.channels_invalid",
            PACKAGE_JSON,
            "package.json#pi.channels must be an array",
            Some("use a list of channel declarations"),
        );
        return;
    };

    let mut providers = BTreeSet::new();
    for (index, connector) in connectors.iter().enumerate() {
        let JsonValue::Object(connector) = connector else {
            ctx.error(
                "pi.channels_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.channels[{index}] must be an object"),
                Some("remove the entry or make it a channel declaration"),
            );
            continue;
        };
        for key in connector
            .keys()
            .filter(|key| !matches!(key.as_str(), "provider" | "commands" | "requireReply"))
        {
            ctx.error(
                "pi.channels_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.channels[{index}] contains unknown field '{key}'"),
                Some("use provider, optional commands, and optional requireReply"),
            );
        }

        if connector
            .get("requireReply")
            .is_some_and(|value| !value.is_boolean())
        {
            ctx.error(
                "pi.channels_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.channels[{index}].requireReply must be a boolean"),
                Some("use true or false"),
            );
        }
        if let Some(commands) = connector.get("commands") {
            if unique_names(commands).is_none() {
                ctx.error("pi.channels_invalid", PACKAGE_JSON,
                    format!("package.json#pi.channels[{index}].commands must be an array of unique non-empty strings"), Some("use a list of unique command names"));
            }
        }

        let provider = string_value(connector.get("provider"));
        match provider.as_deref() {
            Some(provider) if !providers.insert(provider.to_owned()) => ctx.error(
                "pi.channels_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.channels contains duplicate provider '{provider}'"),
                Some("declare each channel provider once"),
            ),
            Some(_) => {}
            None => ctx.error(
                "pi.channels_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.channels[{index}].provider must be non-empty"),
                Some("name the channel provider"),
            ),
        }

        if let Some(provider) = provider.as_deref() {
            if let Some(problem) = declaration_package_problem(
                &format!("package.json#pi.channels provider '{provider}'"),
                &format!("@introspection-ai/recipe-channel-{provider}"),
                package,
            ) {
                ctx.error(
                    "pi.channels_invalid",
                    PACKAGE_JSON,
                    problem,
                    Some("add the channel package to package.json#dependencies and commit the lockfile"),
                );
            }
        }
    }
}

const DOCUMENT_COMMANDS: [&str; 7] = [
    "read",
    "revise",
    "propose_edits",
    "comment",
    "respond",
    "remove_section",
    "render",
];

/// Why a profile value is invalid. A profile is the name of one the format package
/// ships (checked when the Recipe loads), or a relative path to a profile folder in
/// the Recipe: a skill folder whose SKILL.md the TypeScript check and the runtime read.
fn document_profile_problem(profile: &JsonValue) -> Option<String> {
    const USAGE: &str = "must be the name of a profile the format ships, such as legal-redlining-en-US, or a relative path to a profile folder in the Recipe";
    let Some(profile) = profile.as_str().filter(|value| !value.trim().is_empty()) else {
        return Some(USAGE.to_owned());
    };
    let is_path = profile.contains('/') || profile.contains('\\') || profile.starts_with('.');
    if !is_path {
        let valid = profile
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
            && profile
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-');
        return (!valid).then(|| USAGE.to_owned());
    }
    let absolute =
        profile.starts_with('/') || profile.starts_with('\\') || profile.get(1..2) == Some(":");
    (absolute || profile.split(['/', '\\']).any(|part| part == ".."))
        .then(|| format!("'{profile}' must be a relative path inside the Recipe"))
}

/// `pi.documents` mirrors `pi.channels`: one declaration per format, each
/// naming the `@introspection-ai/recipe-documents-<format>` package that must
/// be declared unless Recipes installs it alongside itself (see
/// `COMPANION_PACKAGES`), with an optional `commands` allowlist from the neutral
/// vocabulary. Whether a format supports a command is checked when the
/// runtime loads the package's capability descriptor.
fn validate_documents_config(value: &JsonValue, package: &Package, ctx: &mut CheckContext) {
    const CODE: &str = "pi.documents_invalid";
    let JsonValue::Array(declarations) = value else {
        ctx.error(
            CODE,
            PACKAGE_JSON,
            "package.json#pi.documents must be an array",
            Some("use a list of document format declarations, like [{ \"format\": \"word\" }]"),
        );
        return;
    };
    let mut formats = BTreeSet::new();
    for (index, declaration) in declarations.iter().enumerate() {
        let JsonValue::Object(declaration) = declaration else {
            ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.documents[{index}] must be an object"),
                Some("remove the entry or make it a document format declaration"),
            );
            continue;
        };
        for key in declaration
            .keys()
            .filter(|key| !matches!(key.as_str(), "format" | "commands" | "profile"))
        {
            ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.documents[{index}] contains unknown field '{key}'"),
                Some("use format, and optional commands and profile"),
            );
        }
        if let Some(commands) = declaration.get("commands") {
            let names = unique_names(commands);
            if names.is_none() {
                ctx.error(
                    CODE,
                    PACKAGE_JSON,
                    format!("package.json#pi.documents[{index}].commands must be an array of unique non-empty strings"),
                    Some("use a list of unique command names"),
                );
            } else if let Some(unknown) = names
                .iter()
                .flatten()
                .find(|command| !DOCUMENT_COMMANDS.contains(command))
            {
                ctx.error(
                    CODE,
                    PACKAGE_JSON,
                    format!("package.json#pi.documents[{index}].commands contains unknown command '{unknown}'"),
                    Some("use read, revise, propose_edits, comment, respond, remove_section or render"),
                );
            }
        }
        if let Some(problem) = declaration
            .get("profile")
            .and_then(document_profile_problem)
        {
            ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.documents[{index}].profile {problem}"),
                Some("name a profile the format ships, such as legal-redlining-en-US, or a profile folder such as ./profiles/house-style-en-gb"),
            );
        }
        let format = string_value(declaration.get("format"));
        match format.as_deref() {
            Some(format) if !formats.insert(format.to_owned()) => ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.documents contains duplicate format '{format}'"),
                Some("declare each document format once"),
            ),
            Some(format) => {
                if let Some(problem) = declaration_package_problem(
                    &format!("package.json#pi.documents format '{format}'"),
                    &format!("@introspection-ai/recipe-documents-{format}"),
                    package,
                ) {
                    ctx.error(
                        CODE,
                        PACKAGE_JSON,
                        problem,
                        Some("add the document format package to package.json#dependencies and commit the lockfile"),
                    );
                }
            }
            None => ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.documents[{index}].format must be non-empty"),
                Some("name the document format, such as docx or pdf"),
            ),
        }
    }
}

/// The productivity tools and their commands, as the host names them.
const PRODUCTIVITY_COMMANDS: [(&str, &[&str]); 3] = [
    (
        "mail",
        &[
            "search",
            "read",
            "fetch_attachment",
            "draft",
            "update_draft",
            "send",
            "move",
            "label",
        ],
    ),
    (
        "calendar",
        &[
            "list",
            "read",
            "free_busy",
            "create",
            "update",
            "respond",
            "cancel",
        ],
    ),
    ("drive", &["search", "read", "download", "upload"]),
];

/// `pi.productivity` holds one provider, served by
/// `@introspection-ai/recipe-productivity-<provider>`, with an optional
/// allowlist of commands per tool. Whether the provider supports each command
/// is checked when the runtime loads the provider's capability descriptor.
fn validate_productivity_config(value: &JsonValue, package: &Package, ctx: &mut CheckContext) {
    const CODE: &str = "pi.productivity_invalid";
    let JsonValue::Array(declarations) = value else {
        ctx.error(
            CODE,
            PACKAGE_JSON,
            "package.json#pi.productivity must be an array",
            Some(
                "use a list with one provider declaration, like [{ \"provider\": \"microsoft\" }]",
            ),
        );
        return;
    };
    if declarations.len() > 1 {
        ctx.error(
            CODE,
            PACKAGE_JSON,
            "package.json#pi.productivity declares more than one provider; a Recipe uses one productivity provider",
            Some("keep one provider declaration"),
        );
    }
    for (index, declaration) in declarations.iter().enumerate() {
        let JsonValue::Object(declaration) = declaration else {
            ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.productivity[{index}] must be an object"),
                Some("make it a provider declaration"),
            );
            continue;
        };
        for key in declaration
            .keys()
            .filter(|key| !matches!(key.as_str(), "provider" | "tools" | "package"))
        {
            ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.productivity[{index}] contains unknown field '{key}'"),
                Some("use provider, optional tools, and an optional package"),
            );
        }
        let sourced = validate_provider_source("productivity", index, declaration, package, ctx);
        if let Some(tools) = declaration.get("tools") {
            let Some(tools) = tools.as_object() else {
                ctx.error(
                    CODE,
                    PACKAGE_JSON,
                    format!("package.json#pi.productivity[{index}].tools must be an object"),
                    Some("map mail, calendar or drive to a list of commands"),
                );
                continue;
            };
            for (tool, commands) in tools {
                let Some((_, known)) = PRODUCTIVITY_COMMANDS
                    .iter()
                    .find(|(name, _)| *name == tool.as_str())
                else {
                    ctx.error(
                        CODE,
                        PACKAGE_JSON,
                        format!("package.json#pi.productivity[{index}].tools contains unknown tool '{tool}'"),
                        Some("use mail, calendar or drive"),
                    );
                    continue;
                };
                let names = unique_names(commands);
                if names.is_none() {
                    ctx.error(
                        CODE,
                        PACKAGE_JSON,
                        format!("package.json#pi.productivity[{index}].tools.{tool} must be an array of unique non-empty strings"),
                        Some("use a list of unique command names"),
                    );
                } else if let Some(unknown) = names
                    .iter()
                    .flatten()
                    .find(|command| !known.contains(command))
                {
                    ctx.error(
                        CODE,
                        PACKAGE_JSON,
                        format!("package.json#pi.productivity[{index}].tools.{tool} contains unknown command '{unknown}'"),
                        Some(format!("use {}", known.join(", "))),
                    );
                }
            }
        }
        match string_value(declaration.get("provider")).as_deref() {
            Some(_) if sourced => {}
            Some(provider) => {
                if let Some(problem) = declaration_package_problem(
                    &format!("package.json#pi.productivity provider '{provider}'"),
                    &format!("@introspection-ai/recipe-productivity-{provider}"),
                    package,
                ) {
                    ctx.error(
                        CODE,
                        PACKAGE_JSON,
                        problem,
                        Some("add the productivity provider package to package.json#dependencies and commit the lockfile"),
                    );
                }
            }
            None => ctx.error(
                CODE,
                PACKAGE_JSON,
                format!("package.json#pi.productivity[{index}].provider must be non-empty"),
                Some("name the provider, such as microsoft or google"),
            ),
        }
    }
}

/// The first-party search providers `@introspection-ai/recipe-search` serves; a
/// Recipe's own provider names a `package` instead.
const FIRST_PARTY_SEARCH_PROVIDERS: [&str; 6] = [
    "tavily",
    "parallel",
    "exa",
    "keenable",
    "perplexity",
    "brave",
];

/// Checks a provider declaration's own `package`, and returns whether it has
/// one, so the caller skips the first-party package.
fn validate_provider_source(
    family: &str,
    index: usize,
    declaration: &JsonMap,
    package: &Package,
    ctx: &mut CheckContext,
) -> bool {
    let code = format!("pi.{family}_invalid");
    let package_name = declaration.get("package");
    if let Some(value) = package_name {
        match value.as_str().map(str::trim).filter(|name| !name.is_empty()) {
            // A Recipe's own provider is a third-party package: an ordinary,
            // versioned dependency, never a peer or an omitted companion,
            // since a managed install installs neither.
            Some(name) if !package.dependencies.contains(name) => ctx.error(
                &code,
                PACKAGE_JSON,
                format!(
                    "package.json#pi.{family}[{index}].package requires '{name}' in package.json#dependencies with a version"
                ),
                Some("add the provider package to package.json#dependencies with a version and commit the lockfile"),
            ),
            Some(_) => {}
            None => ctx.error(
                &code,
                PACKAGE_JSON,
                format!("package.json#pi.{family}[{index}].package must be a non-empty package name"),
                Some("name the npm package that serves the provider"),
            ),
        }
        return true;
    }
    false
}

/// The type of one value in a declaration's `options`.
#[derive(Clone, Copy, PartialEq)]
enum OptionType {
    String,
    Boolean,
}

/// The options a provider takes, by name and type.
type OptionsSchema = &'static [(&'static str, OptionType)];

/// A provider family's declarations: its first-party ids, the package that
/// serves them, and, for a family whose providers take `options`, the options
/// each first-party provider takes. The top level takes nothing else beside
/// the fallback's `enabled`.
struct ProviderFamily {
    name: &'static str,
    first_party: &'static [&'static str],
    bundle: &'static str,
    example: &'static str,
    /// The options schema of a first-party id; `None` when the family takes
    /// no `options`.
    options: Option<fn(&str) -> OptionsSchema>,
    /// The one provider that takes `enabled`, if the family has a fallback.
    fallback: Option<&'static str>,
    /// The most declarations the family takes; `None` for any number.
    max: Option<usize>,
}

const SEARCH_FAMILY: ProviderFamily = ProviderFamily {
    name: "search",
    first_party: &FIRST_PARTY_SEARCH_PROVIDERS,
    bundle: "@introspection-ai/recipe-search",
    example: "brave",
    options: None,
    fallback: None,
    max: None,
};

const ISSUES_FAMILY: ProviderFamily = ProviderFamily {
    name: "issues",
    first_party: &["linear", "jira", "introspection"],
    bundle: "@introspection-ai/recipe-issues",
    example: "linear",
    options: Some(|provider| match provider {
        "linear" => &[("team", OptionType::String), ("server", OptionType::String)],
        "jira" => &[
            ("project", OptionType::String),
            ("issueType", OptionType::String),
            ("server", OptionType::String),
        ],
        _ => &[],
    }),
    fallback: Some("introspection"),
    max: None,
};

const SIGNATURE_FAMILY: ProviderFamily = ProviderFamily {
    name: "signature",
    first_party: &["docusign"],
    bundle: "@introspection-ai/recipe-signature",
    example: "docusign",
    options: Some(|provider| match provider {
        "docusign" => &[
            ("account", OptionType::String),
            ("server", OptionType::String),
        ],
        _ => &[],
    }),
    fallback: None,
    max: Some(1),
};

/// `pi.search` and `pi.issues`: first-party providers by id, with their
/// options, and a Recipe's own by `package`, whose options it checks itself
/// when it loads.
fn validate_provider_family(
    family: &ProviderFamily,
    value: &JsonValue,
    package: &Package,
    ctx: &mut CheckContext,
) {
    let name = family.name;
    let code = format!("pi.{name}_invalid");
    let JsonValue::Array(declarations) = value else {
        ctx.error(
            &code,
            PACKAGE_JSON,
            format!("package.json#pi.{name} must be an array"),
            Some(format!(
                "use a list of provider declarations, like [{{ \"provider\": \"{}\" }}]",
                family.example
            )),
        );
        return;
    };
    if let Some(max) = family.max {
        if declarations.len() > max {
            ctx.error(
                &code,
                PACKAGE_JSON,
                format!(
                    "package.json#pi.{name} declares {} providers; it takes at most {max}",
                    declarations.len()
                ),
                Some("declare one provider"),
            );
        }
    }
    let mut allowed = vec!["provider", "package"];
    if family.options.is_some() {
        allowed.push("options");
    }
    if family.fallback.is_some() {
        allowed.push("enabled");
    }
    let mut seen = HashSet::new();
    for (index, declaration) in declarations.iter().enumerate() {
        let JsonValue::Object(declaration) = declaration else {
            ctx.error(
                &code,
                PACKAGE_JSON,
                format!("package.json#pi.{name}[{index}] must be an object"),
                Some("make it a provider declaration"),
            );
            continue;
        };
        let Some(provider) = string_value(declaration.get("provider")) else {
            ctx.error(
                &code,
                PACKAGE_JSON,
                format!("package.json#pi.{name}[{index}].provider must be non-empty"),
                Some(format!("name the provider, such as {}", family.example)),
            );
            continue;
        };
        for key in declaration
            .keys()
            .filter(|key| !allowed.contains(&key.as_str()))
        {
            ctx.error(
                &code,
                PACKAGE_JSON,
                format!("package.json#pi.{name}[{index}] contains unknown field '{key}'"),
                Some(format!(
                    "use {}; put the provider's own settings in options",
                    allowed.join(", ")
                )),
            );
        }
        if let Some(enabled) = declaration.get("enabled") {
            if Some(provider.as_str()) != family.fallback {
                ctx.error(
                    &code,
                    PACKAGE_JSON,
                    format!("package.json#pi.{name}[{index}].enabled applies only to the fallback provider"),
                    Some(format!("remove the declaration to leave '{provider}' out")),
                );
            } else if !enabled.is_boolean() {
                ctx.error(
                    &code,
                    PACKAGE_JSON,
                    format!("package.json#pi.{name}[{index}].enabled must be a boolean"),
                    Some("use true or false"),
                );
            }
        }
        if let (Some(schema_of), Some(options)) = (family.options, declaration.get("options")) {
            validate_provider_options(
                &code,
                &format!("package.json#pi.{name}[{index}].options"),
                &provider,
                options,
                (!declaration.contains_key("package")).then(|| schema_of(&provider)),
                ctx,
            );
        }
        if !seen.insert(provider.clone()) {
            ctx.error(
                &code,
                PACKAGE_JSON,
                format!("package.json#pi.{name} declares provider '{provider}' more than once"),
                Some("declare each provider once"),
            );
        }
        if validate_provider_source(name, index, declaration, package, ctx) {
            continue;
        }
        if !family.first_party.contains(&provider.as_str()) {
            ctx.error(
                &code,
                PACKAGE_JSON,
                format!(
                    "package.json#pi.{name} provider '{provider}' is not first-party and names no package"
                ),
                Some(format!(
                    "use one of {}, or give it a package",
                    family.first_party.join(", ")
                )),
            );
        } else if let Some(problem) = declaration_package_problem(
            &format!("package.json#pi.{name} provider '{provider}'"),
            family.bundle,
            package,
        ) {
            ctx.error(
                &code,
                PACKAGE_JSON,
                problem,
                Some(format!(
                    "add {} to package.json#dependencies and commit the lockfile",
                    family.bundle
                )),
            );
        }
    }
}

/// A declaration's `options`: an object, checked against `schema` for a
/// first-party provider, and only for its value types for a Recipe's own,
/// which checks its options against its own schema when it loads.
fn validate_provider_options(
    code: &str,
    at: &str,
    provider: &str,
    options: &JsonValue,
    schema: Option<OptionsSchema>,
    ctx: &mut CheckContext,
) {
    let Some(options) = options.as_object() else {
        ctx.error(
            code,
            PACKAGE_JSON,
            format!("{at} must be an object"),
            Some("map each option name to its value"),
        );
        return;
    };
    for (key, value) in options {
        let expected = match schema {
            Some(schema) => {
                let Some((_, kind)) = schema.iter().find(|(name, _)| name == key) else {
                    let takes: Vec<&str> = schema.iter().map(|(name, _)| *name).collect();
                    ctx.error(
                        code,
                        PACKAGE_JSON,
                        format!("{at}: provider '{provider}' takes no option '{key}'"),
                        Some(if takes.is_empty() {
                            "remove options".to_string()
                        } else {
                            format!("use {}", takes.join(", "))
                        }),
                    );
                    continue;
                };
                *kind
            }
            None if value.is_boolean() => OptionType::Boolean,
            None => OptionType::String,
        };
        let valid = match expected {
            OptionType::Boolean => value.is_boolean(),
            OptionType::String => value.as_str().is_some_and(|text| !text.trim().is_empty()),
        };
        if !valid {
            ctx.error(
                code,
                PACKAGE_JSON,
                match expected {
                    OptionType::Boolean => format!("{at}.{key} must be a boolean"),
                    OptionType::String => format!("{at}.{key} must be a non-empty string"),
                },
                None::<String>,
            );
        }
    }
}

const BROWSER_COMMANDS: [&str; 8] = [
    "observe",
    "act",
    "press",
    "scroll",
    "navigate",
    "tabs",
    "screenshot",
    "run",
];
const BROWSER_PROFILE_MODES: &[&str] = &["none", "optional"];
const BROWSER_RECORDING_MODES: &[&str] = &["none", "full", "masked"];

/// A `pi.browser.allowedDomains` entry as the tool matches it: trimmed,
/// lowercase, without a trailing dot (`src/browser/domains.ts`).
fn normalize_browser_domain(entry: &str) -> String {
    let entry = entry.trim().to_ascii_lowercase();
    entry.strip_suffix('.').map(str::to_owned).unwrap_or(entry)
}

/// A host name, or `*.` and a host name, which admits subdomains only.
fn is_browser_domain_pattern(entry: &str) -> bool {
    let host = entry.strip_prefix("*.").unwrap_or(entry);
    host.split('.').all(|label| {
        let bytes = label.as_bytes();
        !bytes.is_empty()
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
            && bytes[0] != b'-'
            && bytes[bytes.len() - 1] != b'-'
    })
}

fn validate_browser_config(value: &JsonValue, ctx: &mut CheckContext) {
    let Some(browser) = value.as_object() else {
        ctx.error(
            "pi.browser_invalid",
            PACKAGE_JSON,
            "package.json#pi.browser must be an object",
            Some("use an object with optional commands, allowedDomains, profile, recording and resources"),
        );
        return;
    };
    for key in browser.keys().filter(|key| {
        !matches!(
            key.as_str(),
            "commands" | "allowedDomains" | "profile" | "recording" | "resources"
        )
    }) {
        ctx.error(
            "pi.browser_invalid",
            PACKAGE_JSON,
            format!("package.json#pi.browser contains unknown field '{key}'"),
            Some("use optional commands, allowedDomains, profile, recording and resources"),
        );
    }
    let unique_strings = |value: &JsonValue| {
        value.as_array().is_some_and(|values| {
            let mut seen = BTreeSet::new();
            values.iter().all(|value| {
                value
                    .as_str()
                    .is_some_and(|value| !value.trim().is_empty() && seen.insert(value))
            })
        })
    };
    if let Some(commands) = browser.get("commands") {
        if !unique_strings(commands) {
            ctx.error(
                "pi.browser_invalid",
                PACKAGE_JSON,
                "package.json#pi.browser.commands must be an array of unique non-empty strings",
                Some("use a list of unique command names"),
            );
        } else {
            for command in commands
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(JsonValue::as_str)
            {
                if !BROWSER_COMMANDS.contains(&command) {
                    ctx.error(
                        "pi.browser_invalid",
                        PACKAGE_JSON,
                        format!(
                            "package.json#pi.browser.commands contains unknown command '{command}'"
                        ),
                        Some(format!("use any of: {}", BROWSER_COMMANDS.join(", "))),
                    );
                }
            }
        }
    }
    if let Some(domains) = browser.get("allowedDomains") {
        let normalized: Option<Vec<String>> = domains.as_array().map(|values| {
            values
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .map(normalize_browser_domain)
                        .unwrap_or_default()
                })
                .collect()
        });
        let unique = normalized.as_ref().is_some_and(|entries| {
            let mut seen = BTreeSet::new();
            entries
                .iter()
                .all(|entry| !entry.is_empty() && seen.insert(entry.as_str()))
        });
        if normalized.as_ref().is_some_and(Vec::is_empty) {
            ctx.error("pi.browser_invalid", PACKAGE_JSON,
                "package.json#pi.browser.allowedDomains must list at least one host; omit it to use the platform's allowlist",
                Some("list host names, or *.host for subdomains"));
        } else if !unique {
            ctx.error("pi.browser_invalid", PACKAGE_JSON,
                "package.json#pi.browser.allowedDomains must be an array of unique non-empty host names, compared case-insensitively",
                Some("list host names, or *.host for subdomains"));
        } else {
            let malformed: Vec<String> = normalized
                .into_iter()
                .flatten()
                .filter(|entry| !is_browser_domain_pattern(entry))
                .collect();
            if !malformed.is_empty() {
                ctx.error("pi.browser_invalid", PACKAGE_JSON,
                    format!("package.json#pi.browser.allowedDomains entries must be a host name or *.host name, without a scheme, port or path: {}", malformed.join(", ")),
                    Some("list host names, or *.host for subdomains"));
            }
        }
    }
    if let Some(resources) = browser.get("resources") {
        for diagnostic in resources::validate_browser_resources(resources, PACKAGE_JSON) {
            ctx.error(
                "pi.browser_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.browser.{}", diagnostic.message),
                diagnostic.help,
            );
        }
    }
    for (key, modes) in [
        ("profile", BROWSER_PROFILE_MODES),
        ("recording", BROWSER_RECORDING_MODES),
    ] {
        if browser
            .get(key)
            .is_some_and(|value| !value.as_str().is_some_and(|mode| modes.contains(&mode)))
        {
            ctx.error(
                "pi.browser_invalid",
                PACKAGE_JSON,
                format!(
                    "package.json#pi.browser.{key} must be one of: {}",
                    modes.join(", ")
                ),
                None::<String>,
            );
        }
    }
}

/// The longest a stored output may live (`MAX_OUTPUT_TTL_SECONDS` in
/// `src/recipe/output-rules.ts`, which this mirrors).
const MAX_OUTPUT_TTL_SECONDS: u64 = 30 * 24 * 60 * 60;

fn is_mime_type(value: &str) -> bool {
    let part = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.+-".contains(&byte))
    };
    value
        .split_once('/')
        .is_some_and(|(kind, subtype)| part(kind) && part(subtype))
}

fn validate_outputs_config(value: &JsonValue, ctx: &mut CheckContext) {
    const HELP: &str = "use { \"rules\": [...] }, each rule with optional match and agent, and either ignore or any of ttlSeconds, encryption, mimeType";
    let mut invalid = |message: String| {
        ctx.error("pi.outputs_invalid", PACKAGE_JSON, message, Some(HELP));
    };
    let at = "package.json#pi.outputs";
    let Some(outputs) = value.as_object() else {
        invalid(format!("{at} must be an object"));
        return;
    };
    for key in outputs.keys().filter(|key| *key != "rules") {
        invalid(format!("{at} contains unknown field '{key}'"));
    }
    let Some(rules) = outputs.get("rules").and_then(JsonValue::as_array) else {
        invalid(format!("{at}.rules must be an array"));
        return;
    };
    let is_text = |text: &str| !text.is_empty() && text.trim() == text;
    for (index, rule) in rules.iter().enumerate() {
        let here = format!("{at}.rules[{index}]");
        let Some(rule) = rule.as_object() else {
            invalid(format!("{here} must be an object"));
            continue;
        };
        for key in rule.keys().filter(|key| {
            !matches!(
                key.as_str(),
                "match" | "agent" | "ignore" | "ttlSeconds" | "encryption" | "mimeType"
            )
        }) {
            invalid(format!("{here} contains unknown field '{key}'"));
        }
        if rule.get("match").is_some_and(|value| {
            !value.as_str().is_some_and(|glob| {
                is_text(glob)
                    && !glob.starts_with('/')
                    && !glob.contains('\\')
                    && !glob.split('/').any(|segment| segment == "..")
            })
        }) {
            invalid(format!(
                "{here}.match must be a relative glob within the outputs folder, with / separators"
            ));
        }
        if rule
            .get("agent")
            .is_some_and(|value| !value.as_str().is_some_and(is_text))
        {
            invalid(format!("{here}.agent must be an agent name"));
        }
        for key in ["ignore", "encryption"] {
            if rule.get(key).is_some_and(|value| !value.is_boolean()) {
                invalid(format!("{here}.{key} must be true or false"));
            }
        }
        if rule.get("ttlSeconds").is_some_and(|value| {
            // JSON has one number type: 60.0 is the whole number the loader reads.
            !value.as_f64().is_some_and(|ttl| {
                ttl.fract() == 0.0 && (1.0..=MAX_OUTPUT_TTL_SECONDS as f64).contains(&ttl)
            })
        }) {
            invalid(format!(
                "{here}.ttlSeconds must be a whole number between 1 and {MAX_OUTPUT_TTL_SECONDS}"
            ));
        }
        if rule
            .get("mimeType")
            .is_some_and(|value| !value.as_str().is_some_and(is_mime_type))
        {
            invalid(format!(
                "{here}.mimeType must be a type such as text/markdown"
            ));
        }
        let stores = ["ttlSeconds", "encryption", "mimeType"]
            .iter()
            .any(|key| rule.contains_key(*key));
        if stores && rule.get("ignore").and_then(JsonValue::as_bool) == Some(true) {
            invalid(format!(
                "{here} ignores its files, so it cannot also set ttlSeconds, encryption, mimeType"
            ));
        } else if !stores && !rule.contains_key("ignore") {
            invalid(format!(
                "{here} must set ignore, ttlSeconds, encryption or mimeType"
            ));
        }
    }
}

/// A rule for an agent the Recipe does not define never applies, so its files
/// would be stored the usual way without a word.
fn validate_output_agents(agent_paths: &[String], package: &Package, ctx: &mut CheckContext) {
    let names = declared_agent_names(agent_paths, ctx);
    let rules = package
        .pi
        .as_ref()
        .and_then(|pi| pi.pointer("/outputs/rules"))
        .and_then(JsonValue::as_array);
    for (index, rule) in rules.into_iter().flatten().enumerate() {
        let Some(agent) = rule.get("agent").and_then(JsonValue::as_str) else {
            continue;
        };
        if !names.contains_key(agent) {
            ctx.error(
                "pi.outputs_agent_unknown",
                PACKAGE_JSON,
                format!(
                    "package.json#pi.outputs.rules[{index}].agent names '{agent}', which the Recipe does not define"
                ),
                Some("use the name an agents/*.yaml declares, or omit agent to apply to every agent"),
            );
        }
    }
}

fn validate_runtime_config(value: Option<&JsonValue>, ctx: &mut CheckContext) {
    let Some(value) = value else { return };
    let Some(runtime) = value.as_object() else {
        ctx.error(
            "pi.runtime_invalid",
            PACKAGE_JSON,
            "package.json#pi.runtime must be an object",
            None::<String>,
        );
        return;
    };
    for key in runtime.keys() {
        if key != "python" {
            ctx.error(
                "pi.runtime_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.runtime contains unknown field '{key}'"),
                None::<String>,
            );
        }
    }
    if let Some(python_value) = runtime.get("python") {
        let Some(python) = python_value.as_object() else {
            ctx.error(
                "pi.runtime_invalid",
                PACKAGE_JSON,
                "package.json#pi.runtime.python must be an object",
                None::<String>,
            );
            return;
        };
        for key in python.keys() {
            if !matches!(key.as_str(), "project" | "lockfile" | "version" | "imports") {
                ctx.error(
                    "pi.runtime_invalid",
                    PACKAGE_JSON,
                    format!("package.json#pi.runtime.python contains unknown field '{key}'"),
                    None::<String>,
                );
            }
        }
        if python.contains_key("project") || python.contains_key("lockfile") {
            ctx.error(
                "runtime.python_project_removed",
                PACKAGE_JSON,
                "package.json#pi.runtime.python.project is no longer supported: a Recipe's Python project is its root pyproject.toml",
                Some("move pyproject.toml and uv.lock to the Recipe root and remove pi.runtime.python.project and pi.runtime.python.lockfile"),
            );
        }
        if let Some(imports) = python.get("imports") {
            let valid = imports
                .as_array()
                .is_some_and(|items| items.iter().all(|item| string_value(Some(item)).is_some()));
            if !valid {
                ctx.error("pi.runtime_invalid", PACKAGE_JSON, "package.json#pi.runtime.python.imports must be an array of non-empty module names", None::<String>);
            } else {
                for item in imports.as_array().into_iter().flatten() {
                    let Some(name) = string_value(Some(item)) else {
                        continue;
                    };
                    if !is_python_module_name(name.trim()) {
                        ctx.error(
                            "pi.runtime_invalid",
                            PACKAGE_JSON,
                            format!("package.json#pi.runtime.python.imports entry '{name}' must be a dotted Python module name"),
                            Some("name an importable module, such as docx or paper_docx.api"),
                        );
                    }
                }
            }
        }
    }
}

/// The Recipe's own Python project: `pyproject.toml` at the root needs its uv.lock.
fn validate_recipe_python_project(runtime: Option<&JsonValue>, ctx: &mut CheckContext) {
    if !ctx.has_file("pyproject.toml") {
        if runtime.and_then(|runtime| runtime.get("python")).is_some() {
            ctx.error(
                "runtime.python_project_missing",
                PACKAGE_JSON,
                "pi.runtime.python is declared but the Recipe has no pyproject.toml at its root",
                Some("add pyproject.toml and uv.lock at the root, or remove pi.runtime.python (a Recipe using only first-party packages' Python needs none)"),
            );
        }
        return;
    }
    if !ctx.has_file("uv.lock") {
        ctx.error(
            "runtime.python_lock_missing",
            "pyproject.toml",
            "pyproject.toml has no uv.lock beside it",
            Some("run `uv lock` in the Recipe and commit uv.lock"),
        );
    }
}

/// A dotted Python module name: identifiers of ASCII letters, digits and `_`,
/// none starting with a digit, joined by `.`.
fn is_python_module_name(value: &str) -> bool {
    !value.is_empty()
        && value.split('.').all(|part| {
            let mut chars = part.chars();
            chars
                .next()
                .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

const RECIPE_IGNORE: &str = ".recipeignore";
const EVALS_INVALID: &str = "pi.evals_invalid";
const EVALS_PATH_INVALID: &str = "pi.evals_path_invalid";
const EVALS_SUITE_MISSING: &str = "pi.evals_suite_missing";
const EVALS_TASK_MISSING: &str = "pi.evals_task_missing";
const EVALS_NOT_IGNORED: &str = "pi.evals_not_ignored";
const EVALS_IGNORE_UNREADABLE: &str = "pi.evals_recipeignore_unreadable";
const EVALS_STRAY_CONTENT: &str = "pi.evals_stray_content";
const EVALS_CASE_UNKNOWN: &str = "pi.evals_case_unknown";
const EVALS_CASE_DUPLICATE: &str = "pi.evals_case_duplicate";
const EVALS_CASE_UNAPPROVED: &str = "pi.evals_case_unapproved";
const EVALS_CASE_ROW_MISSING_ID: &str = "pi.evals_case_row_missing_id";
const EVALS_CASE_INVALID: &str = "pi.evals_case_invalid";
const EVALS_JUDGE_UNKNOWN: &str = "pi.evals_judge_unknown";
const EVALS_SHAPE_HELP: &str = "use { suites: [{ type: harbor | vitest, path }], lib, sources, fakes, cases } with package-relative paths";
const EVALS_PATH_HELP: &str =
    "use a package-relative path with / separators, no '..', and no glob characters";
const EVALS_IGNORE_HELP: &str =
    "add a single 'evals/' line to .recipeignore so eval-only files never reach a deployed runtime";
const DEFAULT_EVAL_SUITES: [(EvalSuiteKind, &str); 2] = [
    (EvalSuiteKind::Vitest, "evals/vitest"),
    (EvalSuiteKind::Harbor, "evals/harbor"),
];
/// Support paths and their defaults. `fakes` sits at the Recipe root because
/// local testing uses the same fakes as evals.
const EVAL_SUPPORT_KEYS: [(&str, &str); 4] = [
    ("lib", "evals/lib"),
    ("sources", "evals/sources"),
    ("fakes", "fakes"),
    ("cases", "evals/cases"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EvalSuiteKind {
    Harbor,
    Vitest,
}

#[derive(Debug, Clone)]
struct EvalSuite {
    kind: EvalSuiteKind,
    path: String,
    /// Authored in `pi.evals.suites`, as opposed to discovered by convention.
    configured: bool,
}

/// Resolved eval layout: explicit `pi.evals` entries, with defaults for
/// every key the block omits.
#[derive(Debug, Clone, Default)]
struct EvalLayout {
    suites: Vec<EvalSuite>,
    /// `(key, path)` for `lib`, `sources`, `fakes` and `cases`.
    support: Vec<(&'static str, String)>,
}

impl EvalLayout {
    fn support_path(&self, key: &str) -> Option<&str> {
        self.support
            .iter()
            .find(|(existing, _)| *existing == key)
            .map(|(_, path)| path.as_str())
    }

    /// Every eval path, suites first, deduplicated.
    fn paths(&self) -> Vec<&str> {
        let mut seen = BTreeSet::new();
        self.suites
            .iter()
            .map(|suite| suite.path.as_str())
            .chain(self.support.iter().map(|(_, path)| path.as_str()))
            .filter(|path| seen.insert(*path))
            .collect()
    }

    fn contains(&self, path: &str) -> bool {
        self.paths()
            .iter()
            .any(|root| path == *root || path.starts_with(&format!("{root}/")))
    }
}

/// Validate `package.json#pi.evals` and the eval layout it (or the default
/// layout) describes. Shape errors are fatal; layout findings are warnings so
/// existing Recipes keep passing while the contract tightens.
fn validate_evals_config(value: Option<&JsonValue>, ctx: &mut CheckContext) {
    // Layout findings against a half-understood block are noise: report the
    // shape errors alone and let the author fix those first.
    let diagnostics_before = ctx.diagnostics.len();
    let Some(layout) = eval_layout(value, ctx) else {
        return;
    };
    if ctx.diagnostics.len() > diagnostics_before {
        return;
    }
    // Eval files reaching the runtime are a leak whatever the Recipe declares.
    // The layout checks are opt-in: a Recipe takes them on by declaring
    // `pi.evals`, so an existing Recipe's eval layout is not judged by a
    // contract it never adopted.
    validate_eval_ignore(&layout, ctx);
    if value.is_none() {
        return;
    }
    validate_eval_suites(&layout, ctx);
    validate_stray_eval_content(&layout, ctx);
    validate_eval_cases(&layout, ctx);
    validate_eval_judge_references(&layout, ctx);
}

fn eval_layout(value: Option<&JsonValue>, ctx: &mut CheckContext) -> Option<EvalLayout> {
    let Some(value) = value else {
        return Some(default_eval_layout(None, ctx));
    };
    let Some(evals) = value.as_object() else {
        ctx.error(
            EVALS_INVALID,
            PACKAGE_JSON,
            "package.json#pi.evals must be an object",
            Some(EVALS_SHAPE_HELP),
        );
        return None;
    };
    for key in evals.keys() {
        if !matches!(
            key.as_str(),
            "suites" | "lib" | "sources" | "fakes" | "cases"
        ) {
            ctx.error(
                EVALS_INVALID,
                PACKAGE_JSON,
                format!("package.json#pi.evals contains unknown key '{key}'"),
                Some(EVALS_SHAPE_HELP),
            );
        }
    }

    let mut layout = default_eval_layout(Some(evals), ctx);
    if let Some(suites) = evals.get("suites") {
        layout.suites = configured_eval_suites(suites, ctx);
    }
    for (key, _) in EVAL_SUPPORT_KEYS {
        let Some(value) = evals.get(key) else {
            continue;
        };
        let label = format!("package.json#pi.evals.{key}");
        layout.support.retain(|(existing, _)| *existing != key);
        if let Some(path) = eval_path(value, &label, ctx) {
            layout.support.push((key, path));
        }
    }
    Some(layout)
}

/// The convention layout for every key `evals` does not author. Suites are
/// discovered only when their directory exists; support paths always default.
fn default_eval_layout(evals: Option<&JsonMap>, ctx: &CheckContext) -> EvalLayout {
    let authored = |key: &str| evals.is_some_and(|evals| evals.contains_key(key));
    let suites = if authored("suites") {
        Vec::new()
    } else {
        DEFAULT_EVAL_SUITES
            .iter()
            .filter(|(_, path)| ctx.has_dir(path))
            .map(|(kind, path)| EvalSuite {
                kind: *kind,
                path: (*path).to_owned(),
                configured: false,
            })
            .collect()
    };
    let support = EVAL_SUPPORT_KEYS
        .iter()
        .filter(|(key, _)| !authored(key))
        .map(|(key, path)| (*key, (*path).to_owned()))
        .collect();
    EvalLayout { suites, support }
}

fn configured_eval_suites(value: &JsonValue, ctx: &mut CheckContext) -> Vec<EvalSuite> {
    let Some(entries) = value.as_array() else {
        ctx.error(
            EVALS_INVALID,
            PACKAGE_JSON,
            "package.json#pi.evals.suites must be an array",
            Some(EVALS_SHAPE_HELP),
        );
        return Vec::new();
    };
    let mut suites: Vec<EvalSuite> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let label = format!("package.json#pi.evals.suites[{index}]");
        let Some(entry) = entry.as_object() else {
            ctx.error(
                EVALS_INVALID,
                PACKAGE_JSON,
                format!("{label} must be an object"),
                Some("declare each suite as { type, path }"),
            );
            continue;
        };
        for key in entry
            .keys()
            .filter(|key| !matches!(key.as_str(), "type" | "path"))
        {
            ctx.error(
                EVALS_INVALID,
                PACKAGE_JSON,
                format!("{label} contains unknown field '{key}'"),
                Some("declare each suite as { type, path }"),
            );
        }
        let kind = match entry.get("type").and_then(JsonValue::as_str) {
            Some("harbor") => Some(EvalSuiteKind::Harbor),
            Some("vitest") => Some(EvalSuiteKind::Vitest),
            _ => {
                ctx.error(
                    EVALS_INVALID,
                    PACKAGE_JSON,
                    format!("{label}.type must be 'harbor' or 'vitest'"),
                    Some("set type to exactly harbor or vitest"),
                );
                None
            }
        };
        let path = match entry.get("path") {
            Some(path) => eval_path(path, &format!("{label}.path"), ctx),
            None => {
                ctx.error(
                    EVALS_INVALID,
                    PACKAGE_JSON,
                    format!("{label}.path is required"),
                    Some("name the suite directory relative to the package root"),
                );
                None
            }
        };
        let Some(path) = path else { continue };
        if suites.iter().any(|suite| suite.path == path) {
            ctx.error(
                EVALS_INVALID,
                PACKAGE_JSON,
                format!("package.json#pi.evals.suites contains duplicate path '{path}'"),
                Some("give every suite its own path"),
            );
            continue;
        }
        if let Some(kind) = kind {
            suites.push(EvalSuite {
                kind,
                path,
                configured: true,
            });
        }
    }
    suites
}

/// A normalized package-relative eval path, or `None` after reporting why the
/// authored value is not one. Containment is lexical: the snapshot carries no
/// symlink information.
fn eval_path(value: &JsonValue, label: &str, ctx: &mut CheckContext) -> Option<String> {
    let Some(raw) = value.as_str() else {
        ctx.error(
            EVALS_INVALID,
            PACKAGE_JSON,
            format!("{label} must be a string path"),
            Some(EVALS_PATH_HELP),
        );
        return None;
    };
    let reason = if raw.trim().is_empty() {
        Some("must be non-empty")
    } else if raw.contains('\\') {
        Some("must use '/' separators")
    } else if raw.starts_with('/') || Path::new(raw).is_absolute() || raw.contains(':') {
        Some("must be relative to the package root")
    } else if raw.split('/').any(|segment| segment == "..") {
        Some("must stay inside the package")
    } else if has_glob(raw) || raw.contains(['[', ']', '{', '}']) {
        Some("must be a path, not a glob pattern")
    } else {
        None
    };
    let normalized = normalize_relative(raw);
    let reason = reason.or_else(|| {
        if normalized.is_empty() || normalized == "." {
            Some("must name a directory below the package root")
        } else if normalized
            .split('/')
            .any(|segment| segment.is_empty() || segment == ".")
        {
            Some("must be a normalized path")
        } else {
            None
        }
    });
    if let Some(reason) = reason {
        ctx.error(
            EVALS_PATH_INVALID,
            PACKAGE_JSON,
            format!("{label} {reason}: '{raw}'"),
            Some(EVALS_PATH_HELP),
        );
        return None;
    }
    Some(normalized)
}

fn validate_eval_suites(layout: &EvalLayout, ctx: &mut CheckContext) {
    for suite in &layout.suites {
        if !ctx.path_exists(&suite.path) {
            if suite.configured {
                ctx.error(
                    EVALS_SUITE_MISSING,
                    PACKAGE_JSON,
                    format!(
                        "package.json#pi.evals suite path '{}' does not exist",
                        suite.path
                    ),
                    Some("create the suite directory or remove the suite from pi.evals.suites"),
                );
            }
            continue;
        }
        if suite.kind != EvalSuiteKind::Harbor {
            continue;
        }
        for task in ctx.child_dirs(&suite.path) {
            let manifest = format!("{task}/task.toml");
            if !ctx.has_file(&manifest) {
                ctx.warning(
                    EVALS_TASK_MISSING,
                    task.clone(),
                    format!("Harbor task folder '{task}' has no task.toml"),
                    Some("give every folder in a harbor suite a task.toml, or move shared code to evals/lib"),
                );
            }
        }
    }
}

fn validate_eval_ignore(layout: &EvalLayout, ctx: &mut CheckContext) {
    let existing: Vec<String> = layout
        .paths()
        .into_iter()
        .filter(|path| ctx.path_exists(path))
        .map(str::to_owned)
        .collect();
    if existing.is_empty() {
        return;
    }
    let patterns = if ctx.has_file(RECIPE_IGNORE) {
        let Some(content) = ctx.content(RECIPE_IGNORE) else {
            ctx.warning(
                EVALS_IGNORE_UNREADABLE,
                RECIPE_IGNORE,
                ".recipeignore content was not provided, so eval path exclusion was not checked",
                Some("supply .recipeignore content to the validator"),
            );
            return;
        };
        parse_recipe_ignore(content)
    } else {
        Vec::new()
    };
    for path in existing {
        if !recipe_ignore_excludes_dir(&path, &patterns) {
            let help = if path == "evals" || path.starts_with("evals/") {
                EVALS_IGNORE_HELP.to_owned()
            } else {
                format!("add a '{path}/' line to .recipeignore so eval-only files never reach a deployed runtime")
            };
            ctx.warning(
                EVALS_NOT_IGNORED,
                RECIPE_IGNORE,
                format!("eval path '{path}' is not excluded by .recipeignore"),
                Some(help),
            );
        }
    }
}

/// Warn about eval-looking files outside every eval path: a vitest-evals
/// suite (`*.eval.ts`) or a Harbor task manifest (`task.toml` with a
/// `[verifier]` table). A `task.toml` whose content was not supplied is
/// skipped; this heuristic never reports a file as unreadable.
fn validate_stray_eval_content(layout: &EvalLayout, ctx: &mut CheckContext) {
    let stray: Vec<(String, &'static str)> = ctx
        .files
        .iter()
        .filter(|(path, _)| !layout.contains(path))
        .filter_map(|(path, content)| {
            let name = path.rsplit('/').next().unwrap_or(path);
            if name.ends_with(".eval.ts") {
                Some((path.clone(), "a vitest-evals suite"))
            } else if name == "task.toml" && content.as_deref().is_some_and(toml_has_verifier_table)
            {
                Some((path.clone(), "a Harbor task"))
            } else {
                None
            }
        })
        .collect();
    for (path, what) in stray {
        ctx.warning(
            EVALS_STRAY_CONTENT,
            path.clone(),
            format!("'{path}' looks like {what} but is outside every eval path"),
            Some("move it under an eval suite (evals/vitest or evals/harbor/<task>) or declare its location in package.json#pi.evals"),
        );
    }
}

/// One runner's implementation of a case: a Vitest row or a Harbor task.
struct CaseImplementation {
    case: String,
    /// The file or folder diagnostics point at.
    path: String,
    span: Option<Span>,
    /// How messages name it, such as "row 3 of 'evals/vitest/a.eval.jsonl'".
    label: String,
}

/// Link implementations to case files: every implementation names a case
/// that exists, a case has one implementation across both runners, and an
/// implemented case is approved.
/// A broken link or case file is an error; an unapproved case only warns,
/// since a draft case is how the improve loop proposes one.
fn validate_eval_cases(layout: &EvalLayout, ctx: &mut CheckContext) {
    let cases_dir = layout.support_path("cases").unwrap_or("evals/cases");
    // Case id (the file name) -> its file and, when it parsed, front matter.
    let mut cases: BTreeMap<String, (String, Option<spec::EvalCase>)> = BTreeMap::new();
    let files: Vec<String> = ctx
        .child_files(cases_dir)
        .into_iter()
        .filter(|file| file.ends_with(".md"))
        .map(str::to_owned)
        .collect();
    for file in files {
        let name = file.rsplit('/').next().unwrap_or(&file);
        let id = name.trim_end_matches(".md").to_owned();
        let parsed = match ctx.content(&file).map(spec::parse_eval_case) {
            None => None,
            Some(Err(err)) => {
                ctx.error(
                    EVALS_CASE_INVALID,
                    file.clone(),
                    format!("case file '{file}' {err}"),
                    Some(EVALS_CASE_HELP),
                );
                None
            }
            Some(Ok(case)) => {
                validate_case_fields(&file, &id, &case, ctx);
                Some(case)
            }
        };
        cases.insert(id, (file, parsed));
    }

    let mut implementations = vitest_case_rows(layout, ctx);
    implementations.extend(harbor_case_tasks(layout, ctx));

    for implementation in &implementations {
        if cases.contains_key(&implementation.case) {
            continue;
        }
        ctx.push(
            EVALS_CASE_UNKNOWN,
            Severity::Error,
            implementation.path.clone(),
            implementation.span,
            format!(
                "{} names case '{}', which has no {cases_dir}/{}.md",
                implementation.label, implementation.case, implementation.case
            ),
            Some(format!(
                "write the case file {cases_dir}/{}.md, or name an existing case",
                implementation.case
            )),
        );
    }

    let mut first: BTreeMap<&str, &CaseImplementation> = BTreeMap::new();
    for implementation in &implementations {
        let Some(earlier) = first.get(implementation.case.as_str()) else {
            first.insert(implementation.case.as_str(), implementation);
            continue;
        };
        let message = format!(
            "case '{}' has a second implementation: {} repeats {}",
            implementation.case, implementation.label, earlier.label
        );
        ctx.push(
            EVALS_CASE_DUPLICATE,
            Severity::Error,
            implementation.path.clone(),
            implementation.span,
            message,
            Some("give a case one implementation, on one runner: keep one and delete the other, or give the second its own case"),
        );
    }

    let implemented: BTreeSet<&str> = implementations
        .iter()
        .map(|implementation| implementation.case.as_str())
        .collect();
    for (id, (file, case)) in &cases {
        let Some(case) = case else { continue };
        if !implemented.contains(id.as_str()) {
            continue;
        }
        let missing = case.missing_approval();
        if !missing.is_empty() {
            ctx.warning(
                EVALS_CASE_UNAPPROVED,
                file.clone(),
                format!(
                    "case '{id}' has an implementation but is not approved: {} empty",
                    missing.join(", ")
                ),
                Some(
                    "have the owner approve the case: fill in approved_by, approved_at and approved_in",
                ),
            );
            continue;
        }
        let body = ctx.content(file).and_then(spec::eval_case_body);
        if body.is_some_and(|body| case.approved_hash_matches(&body) == Some(false)) {
            ctx.warning(
                EVALS_CASE_UNAPPROVED,
                file.clone(),
                format!(
                    "case '{id}' has an implementation but changed since it was approved: its body no longer matches approved_hash"
                ),
                Some(format!(
                    "have the owner review the case and approve it again: introspection eval approve {id}"
                )),
            );
        }
    }
}

/// A string-literal judge reference in eval code: `recipeJudge("<name or
/// path>")` in a Vitest suite or the eval lib, `judge_reward("<name>")` in a
/// Harbor task's Python.
struct JudgeReference {
    path: String,
    span: Span,
    call: &'static str,
    reference: String,
}

/// `recipeJudge(...)` and `judge_reward(...)` whose first argument is one
/// literal and nothing else. A concatenation, a template literal with `${`
/// and a Python f-string are built at run time and not matched.
fn judge_reference_patterns() -> &'static (regex::Regex, regex::Regex) {
    static PATTERNS: std::sync::OnceLock<(regex::Regex, regex::Regex)> = std::sync::OnceLock::new();
    PATTERNS.get_or_init(|| {
        let script = regex::Regex::new(
            r#"(?:^|[^\w$])recipeJudge\s*\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`([^`$\\]*)`)\s*[,)]"#,
        )
        .expect("recipeJudge pattern");
        let python = regex::Regex::new(
            r#"(?:^|[^\w])judge_reward\s*\(\s*(?:name\s*=\s*)?(?:[rRuU]?"((?:[^"\\\n]|\\.)*)"|[rRuU]?'((?:[^'\\\n]|\\.)*)')\s*[,)]"#,
        )
        .expect("judge_reward pattern");
        (script, python)
    })
}

const SCRIPT_EXTENSIONS: [&str; 6] = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/// Every literal judge reference in the eval code: script files in the Vitest
/// suites and the eval lib, Python files in the Harbor suites. A line comment
/// is skipped; anything else that looks like a call is read as one.
fn eval_judge_references(layout: &EvalLayout, ctx: &CheckContext) -> Vec<JudgeReference> {
    let mut roots: Vec<(&str, bool)> = layout
        .suites
        .iter()
        .map(|suite| (suite.path.as_str(), suite.kind == EvalSuiteKind::Harbor))
        .collect();
    if let Some(lib) = layout.support_path("lib") {
        roots.push((lib, false));
    }
    let (script, python) = judge_reference_patterns();
    let mut seen = BTreeSet::new();
    let mut references = Vec::new();
    for (root, harbor) in roots {
        let prefix = format!("{root}/");
        for (path, content) in ctx
            .files
            .range(prefix.clone()..)
            .take_while(|(path, _)| path.starts_with(&prefix))
        {
            let (pattern, call, comment) = if harbor && path.ends_with(".py") {
                (python, "judge_reward", "#")
            } else if !harbor && SCRIPT_EXTENSIONS.iter().any(|ext| path.ends_with(ext)) {
                (script, "recipeJudge", "//")
            } else {
                continue;
            };
            let Some(content) = content.as_deref() else {
                continue;
            };
            if !seen.insert(path.clone()) {
                continue;
            }
            for captures in pattern.captures_iter(content) {
                let Some(literal) = captures.iter().skip(1).flatten().next() else {
                    continue;
                };
                // The match may open on the character before the call.
                let matched = captures.get(0).map_or(0, |m| m.start());
                let start = matched + content[matched..].find(call).unwrap_or(0);
                let line_start = content[..start].rfind('\n').map_or(0, |index| index + 1);
                let before = content[line_start..start].trim_start();
                if before.starts_with(comment) || before.starts_with('*') {
                    continue;
                }
                let reference = literal.as_str().trim();
                if reference.is_empty() || reference.contains('\\') {
                    continue;
                }
                references.push(JudgeReference {
                    path: path.clone(),
                    span: Span {
                        line: content[..start].matches('\n').count() + 1,
                        column: 1,
                    },
                    call,
                    reference: reference.to_owned(),
                });
            }
        }
    }
    references
}

/// Whether `introspection judges evaluate --judge` reads a reference as a
/// YAML path rather than a judge name.
fn judge_reference_is_path(reference: &str) -> bool {
    let lower = reference.to_ascii_lowercase();
    reference.starts_with('.')
        || reference.starts_with('/')
        || reference.contains('/')
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
}

/// The `name` of every online judge in `judges/`, or `None` when a judge file
/// was not supplied or does not parse, since a name could hide there.
fn online_judge_names(ctx: &CheckContext) -> Option<BTreeSet<String>> {
    let mut names = BTreeSet::new();
    for file in ctx.child_files("judges") {
        let lower = file.to_ascii_lowercase();
        if !lower.ends_with(".yaml") && !lower.ends_with(".yml") {
            continue;
        }
        let parsed: JsonValue = serde_saphyr::from_str(ctx.content(file)?).ok()?;
        if parsed.get("type").and_then(JsonValue::as_str) == Some(spec::MISSION_JUDGE_TYPE) {
            continue;
        }
        if let Some(name) = parsed
            .get("name")
            .or_else(|| parsed.get("judge"))
            .and_then(JsonValue::as_str)
        {
            names.insert(name.to_owned());
        }
    }
    Some(names)
}

/// Warn about a literal judge name with no online judge of that name in
/// `judges/`, and a literal `recipeJudge` YAML path naming no file. Names
/// built at run time are not seen; review keeps those.
fn validate_eval_judge_references(layout: &EvalLayout, ctx: &mut CheckContext) {
    let references = eval_judge_references(layout, ctx);
    if references.is_empty() {
        return;
    }
    let names = online_judge_names(ctx);
    for reference in references {
        let JudgeReference {
            path,
            span,
            call,
            reference,
        } = reference;
        if call == "recipeJudge" && judge_reference_is_path(&reference) {
            // A path is resolved from the Recipe root, where the eval runs.
            let relative = normalize_relative(&reference);
            if reference.starts_with('/')
                || relative.split('/').any(|segment| segment == "..")
                || ctx.has_file(&relative)
            {
                continue;
            }
            ctx.push(
                EVALS_JUDGE_UNKNOWN,
                Severity::Warning,
                path.clone(),
                Some(span),
                format!("'{path}' calls recipeJudge(\"{reference}\"), but '{relative}' does not exist"),
                Some("point recipeJudge at an existing judge YAML (relative to the Recipe root), or pass an online judge's name"),
            );
            continue;
        }
        let Some(names) = &names else { continue };
        if names.contains(&reference) {
            continue;
        }
        ctx.push(
            EVALS_JUDGE_UNKNOWN,
            Severity::Warning,
            path.clone(),
            Some(span),
            format!("'{path}' calls {call}(\"{reference}\"), but judges/ has no online judge named '{reference}'"),
            Some("name an online judge defined in judges/, or define the eval's own judge in its suite"),
        );
    }
}

const EVALS_CASE_HELP: &str = "start the case file with YAML front matter: id (the file name without .md), check (code, person or later), approved_by, approved_at, approved_in, and optional approved_hash, conversation and issue";

/// The front-matter rules a case file can break on its own.
fn validate_case_fields(file: &str, id: &str, case: &spec::EvalCase, ctx: &mut CheckContext) {
    if let Some(written) = case.id.as_deref().filter(|written| *written != id) {
        ctx.error(
            EVALS_CASE_INVALID,
            file.to_owned(),
            format!(
                "case file '{file}' has id '{written}', but a case's id is its file name, '{id}'"
            ),
            Some("set id to the file name without .md, or rename the file"),
        );
    }
    if let Some(hash) = case
        .approved_hash
        .as_deref()
        .filter(|hash| !is_sha256(hash))
    {
        ctx.error(
            EVALS_CASE_INVALID,
            file.to_owned(),
            format!("case file '{file}' has approved_hash '{hash}', which is not sha256:<64 hex digits>"),
            Some("approve the case again so approved_hash is written for you, or remove it"),
        );
    }
    if let Some(issue) = case.issue.as_deref().filter(|issue| !is_uuid(issue)) {
        ctx.error(
            EVALS_CASE_INVALID,
            file.to_owned(),
            format!("case file '{file}' has issue '{issue}', which is not a UUID"),
            Some("set issue to the /v1/issues id of the hypothesis the case tests, or remove it"),
        );
    }
}

/// `sha256:` and 64 hexadecimal digits, in either case.
fn is_sha256(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|hex| hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()))
}

/// `8-4-4-4-12` hexadecimal digits, in either case.
fn is_uuid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(group, len)| group.len() == len && group.chars().all(|c| c.is_ascii_hexdigit()))
}

/// The `case` of every JSON-object row in each Vitest suite's `*.eval.jsonl`
/// files, reporting rows without one. Lines that are not JSON objects are
/// left to the runner, and rows built in a `.eval.ts` are not read. Suite
/// paths may nest, so each file is read once.
fn vitest_case_rows(layout: &EvalLayout, ctx: &mut CheckContext) -> Vec<CaseImplementation> {
    let mut seen = BTreeSet::new();
    let files: Vec<(String, String)> = layout
        .suites
        .iter()
        .filter(|suite| suite.kind == EvalSuiteKind::Vitest)
        .flat_map(|suite| {
            let prefix = format!("{}/", suite.path);
            ctx.files
                .range(prefix.clone()..)
                .take_while(move |(path, _)| path.starts_with(&prefix))
                .filter(|(path, _)| path.ends_with(".eval.jsonl"))
                .filter_map(|(path, content)| Some((path.clone(), content.clone()?)))
        })
        .filter(|(path, _)| seen.insert(path.clone()))
        .collect();
    let mut rows = Vec::new();
    for (file, content) in files {
        for (index, line) in content.lines().enumerate() {
            let Ok(JsonValue::Object(row)) = serde_json::from_str::<JsonValue>(line.trim()) else {
                continue;
            };
            let span = Some(Span {
                line: index + 1,
                column: 1,
            });
            let label = format!("row {} of '{file}'", index + 1);
            match row.get("case").and_then(JsonValue::as_str).map(str::trim) {
                Some(case) if !case.is_empty() => rows.push(CaseImplementation {
                    case: case.to_owned(),
                    path: file.clone(),
                    span,
                    label,
                }),
                _ => ctx.push(
                    EVALS_CASE_ROW_MISSING_ID,
                    Severity::Error,
                    file.clone(),
                    span,
                    format!("{label} has no case"),
                    Some("add \"case\": \"<id>\" naming its evals/cases/<id>.md; schema_version 3 requires it"),
                ),
            }
        }
    }
    rows
}

/// Each Harbor task's case: `[metadata] case` in its `task.toml`, or else the
/// folder name. A task whose `task.toml` content was not supplied is skipped.
fn harbor_case_tasks(layout: &EvalLayout, ctx: &CheckContext) -> Vec<CaseImplementation> {
    let mut tasks = Vec::new();
    let mut seen = BTreeSet::new();
    for suite in layout
        .suites
        .iter()
        .filter(|suite| suite.kind == EvalSuiteKind::Harbor)
    {
        for task in ctx.child_dirs(&suite.path) {
            if !seen.insert(task.clone()) {
                continue;
            }
            let Some(content) = ctx.content(&format!("{task}/task.toml")) else {
                continue;
            };
            let folder = task.rsplit('/').next().unwrap_or(&task).to_owned();
            let (case, label) = match toml_metadata_case(content) {
                Some(case) => (case, format!("Harbor task '{task}' ([metadata] case)")),
                None => (folder, format!("Harbor task '{task}' (by its folder name)")),
            };
            tasks.push(CaseImplementation {
                case,
                path: task.clone(),
                span: None,
                label,
            });
        }
    }
    tasks
}

/// `case` in a `task.toml`'s `[metadata]` table (or a root `metadata.case`),
/// as a basic or literal string. A line reader, not a TOML parser: it does
/// not see an inline `metadata = { case = ... }` table.
fn toml_metadata_case(content: &str) -> Option<String> {
    let mut table = String::new();
    for line in content.lines() {
        let line = line.trim();
        if let Some(header) = line.strip_prefix('[') {
            table = header
                .trim_start_matches('[')
                .split(']')
                .next()
                .unwrap_or_default()
                .trim()
                .to_owned();
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key: String = key
            .split('.')
            .map(|part| part.trim().trim_matches(|c| c == '"' || c == '\''))
            .collect::<Vec<_>>()
            .join(".");
        let named =
            (table == "metadata" && key == "case") || (table.is_empty() && key == "metadata.case");
        if named {
            return toml_string(value.trim()).filter(|case| !case.trim().is_empty());
        }
    }
    None
}

/// A one-line TOML basic (`"..."`) or literal (`'...'`) string.
fn toml_string(value: &str) -> Option<String> {
    if let Some(rest) = value.strip_prefix('\'') {
        return rest.split_once('\'').map(|(text, _)| text.to_owned());
    }
    let rest = value.strip_prefix('"')?;
    let mut text = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(text),
            '\\' => match chars.next()? {
                'n' => text.push('\n'),
                't' => text.push('\t'),
                other => text.push(other),
            },
            other => text.push(other),
        }
    }
    None
}

fn toml_has_verifier_table(content: &str) -> bool {
    content.lines().any(|line| {
        let line = line.trim();
        line.starts_with("[verifier]") || line.starts_with("[verifier.")
    })
}

/// One `.recipeignore` rule, in the runtime materializer's small ordered
/// language: `#` comments, `!` negation, a trailing `/` for directories only,
/// and slash-free patterns that match any path segment.
#[derive(Debug, Clone)]
struct RecipeIgnorePattern {
    negated: bool,
    directory_only: bool,
    pattern: String,
}

fn parse_recipe_ignore(content: &str) -> Vec<RecipeIgnorePattern> {
    content
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let (negated, rest) = line
                .strip_prefix('!')
                .map_or((false, line), |rest| (true, rest));
            let marked = rest.trim_start_matches('/');
            let pattern = marked.trim_end_matches('/');
            (!pattern.is_empty()).then(|| RecipeIgnorePattern {
                negated,
                directory_only: marked.ends_with('/'),
                pattern: pattern.to_owned(),
            })
        })
        .collect()
}

fn recipe_ignore_matches(path: &str, directory: bool, patterns: &[RecipeIgnorePattern]) -> bool {
    let mut ignored = false;
    for rule in patterns {
        if rule.directory_only && !directory {
            continue;
        }
        let matched = if rule.pattern.contains('/') {
            glob_matches(&rule.pattern, path) || glob_matches(&format!("**/{}", rule.pattern), path)
        } else {
            path.split('/')
                .any(|segment| segment_match(&rule.pattern, segment))
        };
        if matched {
            ignored = !rule.negated;
        }
    }
    ignored
}

/// Whether the runtime prunes directory `path`: it or one of its ancestors is
/// ignored. The runtime removes an ignored directory without visiting its
/// children, so a later negation cannot bring a child back.
fn recipe_ignore_excludes_dir(path: &str, patterns: &[RecipeIgnorePattern]) -> bool {
    let segments: Vec<&str> = path.split('/').collect();
    (1..=segments.len())
        .any(|end| recipe_ignore_matches(&segments[..end].join("/"), true, patterns))
}

fn resource_patterns(
    key: &'static str,
    value: Option<&JsonValue>,
    required: bool,
    ctx: &mut CheckContext,
) -> ResourcePatterns {
    match value {
        Some(JsonValue::Array(items)) => {
            let mut patterns = Vec::with_capacity(items.len());
            let mut seen = BTreeSet::new();
            for (index, item) in items.iter().enumerate() {
                match string_value(Some(item)) {
                    Some(pattern) => {
                        if !seen.insert(pattern.clone()) {
                            ctx.error(
                                format!("pi.{key}_duplicate"),
                                PACKAGE_JSON,
                                format!(
                                    "package.json#pi.{key} contains duplicate entry '{pattern}'"
                                ),
                                Some("remove duplicate entries"),
                            );
                        }
                        patterns.push(pattern);
                    }
                    None => ctx.error(
                        format!("pi.{key}_invalid"),
                        PACKAGE_JSON,
                        format!("package.json#pi.{key}[{index}] must be a non-empty string"),
                        Some("remove the entry or replace it with a relative resource path"),
                    ),
                }
            }
            ResourcePatterns {
                explicit: true,
                patterns,
            }
        }
        Some(_) => {
            ctx.error(
                format!("pi.{key}_invalid"),
                PACKAGE_JSON,
                format!("package.json#pi.{key} must be an array of strings"),
                Some("use a list of relative resource paths"),
            );
            ResourcePatterns {
                explicit: true,
                patterns: Vec::new(),
            }
        }
        None => {
            let patterns = if required || key != "extensions" {
                if ctx.path_exists(key) {
                    vec![key.to_owned()]
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };
            ResourcePatterns {
                explicit: false,
                patterns,
            }
        }
    }
}

fn resolve_resource_patterns(
    key: &'static str,
    patterns: &ResourcePatterns,
    required: bool,
    package: &Package,
    ctx: &mut CheckContext,
) -> Vec<String> {
    let mut resolved = BTreeSet::new();
    for pattern in &patterns.patterns {
        if let Err(message) = validate_relative_pattern(pattern) {
            ctx.error(
                format!("package.{key}_invalid"),
                PACKAGE_JSON,
                message,
                Some("use paths relative to the recipe directory"),
            );
            continue;
        }

        let matches = match_paths(ctx, pattern);
        let uninstalled = (key == "agents")
            .then(|| uninstalled_dependency_of(pattern, package, ctx))
            .flatten();
        if let (true, Some(dependency)) = (matches.is_empty(), uninstalled) {
            ctx.warning(
                "agent.agent_unverified",
                PACKAGE_JSON,
                format!(
                    "package.json#pi.agents pattern '{pattern}' is in dependency '{dependency}', which is not installed, so it was not checked"
                ),
                Some("install dependencies before checking to verify agents from dependency packages"),
            );
        } else if matches.is_empty() && (required || patterns.explicit) {
            ctx.error(
                format!("package.{key}_unmatched"),
                PACKAGE_JSON,
                format!("package.json#pi.{key} pattern '{pattern}' matched no files"),
                Some("update or remove the unmatched resource pattern"),
            );
        }
        for path in matches {
            if key == "extensions" {
                let entries = resolve_extension_entry(ctx, &path);
                if entries.is_empty() {
                    ctx.error(
                        "package.extensions_non_loadable",
                        path.clone(),
                        format!(
                            "package.json#pi.extensions pattern '{pattern}' matched no loadable extension modules"
                        ),
                        Some(
                            "point extension patterns at modules or directories with an index, direct modules, or indexed child directories",
                        ),
                    );
                }
                resolved.extend(entries);
            } else {
                resolved.insert(path);
            }
        }
    }

    if required && !patterns.explicit && patterns.patterns.is_empty() {
        ctx.error(
            "package.agents_missing",
            PACKAGE_JSON,
            "Recipe has no package.json#pi.agents and no conventional agents directory",
            Some("add agents/*.yaml or configure package.json#pi.agents"),
        );
    }

    resolved.into_iter().collect()
}

/// The declared dependency or peer a `./node_modules/<name>/...` pattern points
/// into, when the snapshot does not hold that dependency's `package.json`.
fn uninstalled_dependency_of<'a>(
    pattern: &str,
    package: &'a Package,
    ctx: &CheckContext,
) -> Option<&'a str> {
    let normalized = normalize_slashes(pattern.trim().trim_start_matches("./"));
    let rest = normalized.strip_prefix("node_modules/")?;
    package
        .dependencies
        .iter()
        .chain(&package.peer_dependencies)
        .find(|name| rest.starts_with(&format!("{name}/")))
        .filter(|name| !ctx.has_file(&format!("node_modules/{name}/package.json")))
        .map(String::as_str)
}

/// The declared dependencies `pi.agents` patterns point into that are not
/// installed. Their agents are unknown here: a file's name need not be its
/// agent's `name`, so a subagent this check can't find may be one of them.
fn uninstalled_agent_dependencies(package: &Package, ctx: &CheckContext) -> BTreeSet<String> {
    let Some(patterns) = package
        .pi
        .as_ref()
        .and_then(|pi| pi.get("agents"))
        .and_then(JsonValue::as_array)
    else {
        return BTreeSet::new();
    };
    patterns
        .iter()
        .filter_map(JsonValue::as_str)
        .filter_map(|pattern| uninstalled_dependency_of(pattern, package, ctx))
        .map(str::to_owned)
        .collect()
}

/// The agents a reference may name, decided once: a name the Recipe's
/// agents declare is `Found`; any other is `Missing`, unless `pi.agents`
/// points into a dependency that is not installed, whose agents may hold it,
/// and then it is `Unknown`. Every reference to an agent by name looks it up here.
pub(crate) struct AgentSet<V> {
    pub(crate) by_name: HashMap<String, V>,
    pub(crate) uninstalled: BTreeSet<String>,
}

pub(crate) enum AgentLookup<'a, V> {
    Found(&'a V),
    Missing,
    Unknown,
}

pub(crate) const AGENT_REFERENCE_UNVERIFIED: &str = "agent.reference_unverified";

impl<V> AgentSet<V> {
    pub(crate) fn lookup(&self, name: &str) -> AgentLookup<'_, V> {
        match self.by_name.get(name) {
            Some(agent) => AgentLookup::Found(agent),
            None if self.uninstalled.is_empty() => AgentLookup::Missing,
            None => AgentLookup::Unknown,
        }
    }

    /// Warn that `reference` (who refers, and how) names `name`, which may be
    /// an agent in a dependency that is not installed.
    pub(crate) fn warn_unknown(
        &self,
        path: impl Into<String>,
        reference: &str,
        name: &str,
        ctx: &mut CheckContext,
    ) {
        ctx.warning(
            AGENT_REFERENCE_UNVERIFIED,
            path,
            format!(
                "{reference} '{name}', which is not in the Recipe and was not checked against agents in dependencies that are not installed: {}",
                self.uninstalled.iter().cloned().collect::<Vec<_>>().join(", ")
            ),
            Some("install dependencies before checking to verify agents from dependency packages"),
        );
    }
}

type Agents<'a> = AgentSet<&'a RawAgent>;

/// Where an agent's `from` chain ends.
enum ChainEnd {
    /// An agent with no `from`.
    Root,
    /// A base that may be in an uninstalled dependency.
    Unknown {
        child: String,
        base: String,
    },
    Missing {
        child: String,
        base: String,
    },
    Cycle,
    TooDeep,
}

impl Agents<'_> {
    /// The agents `name` resolves through, itself first, and where the chain ends.
    fn chain(&self, name: &str) -> (Vec<&RawAgent>, ChainEnd) {
        let mut chain: Vec<&RawAgent> = Vec::new();
        let mut current = name.to_owned();
        loop {
            if chain.len() >= MAX_INHERITANCE_DEPTH {
                return (chain, ChainEnd::TooDeep);
            }
            let agent = match self.lookup(&current) {
                AgentLookup::Found(agent) => *agent,
                AgentLookup::Unknown => {
                    let child = chain
                        .last()
                        .map(|agent| agent.name.clone())
                        .unwrap_or_default();
                    return (
                        chain,
                        ChainEnd::Unknown {
                            child,
                            base: current,
                        },
                    );
                }
                AgentLookup::Missing => {
                    let child = chain
                        .last()
                        .map(|agent| agent.name.clone())
                        .unwrap_or_default();
                    return (
                        chain,
                        ChainEnd::Missing {
                            child,
                            base: current,
                        },
                    );
                }
            };
            if chain.iter().any(|seen| seen.name == agent.name) {
                return (chain, ChainEnd::Cycle);
            }
            chain.push(agent);
            let Some(from) = &agent.from else {
                return (chain, ChainEnd::Root);
            };
            current = from.clone();
        }
    }
}

fn resolve_agents(
    resources: &HashMap<&'static str, Vec<String>>,
    ctx: &CheckContext,
) -> Vec<String> {
    let mut agents = BTreeSet::new();
    for path in resources.get("agents").into_iter().flatten() {
        if ctx.has_file(path) {
            if is_yaml_path(path) {
                agents.insert(path.clone());
            }
        } else if ctx.has_dir(path) {
            for child in ctx.child_files(path) {
                if is_yaml_path(child) {
                    agents.insert(child.to_owned());
                }
            }
        }
    }
    agents.into_iter().collect()
}

/// Skills the Recipe's direct `dependencies` and `peerDependencies` declare with `pi.skills`, read
/// from `node_modules/<name>` in the snapshot.
#[derive(Debug, Default)]
struct DependencySkills {
    /// Resource paths (snapshot-relative) each declaring package resolved to.
    resources: Vec<String>,
    /// Roots (`node_modules/<name>`) of the dependencies that declare `pi.skills`.
    /// A `SKILL.md` directly in one is named `skill` when it has no frontmatter
    /// name, as the runtime names it, not after the dependency's folder.
    roots: Vec<String>,
    /// Direct dependencies whose `package.json` the snapshot does not hold.
    /// A snapshot usually leaves `node_modules` out, so their skills are unknown.
    uninstalled: Vec<String>,
}

const DEPENDENCY_SKILLS_INVALID: &str = "dependency.skills_invalid";

/// Resolve the `pi.skills` of each direct `dependencies` or `peerDependencies`
/// entry installed in the snapshot's `node_modules` (a peer is provided by the
/// platform). Dev and transitive dependencies are not read, and only an explicit `pi.skills` counts: a dependency's `skills/`
/// folder is not discovered by convention.
fn resolve_dependency_skills(package: &Package, ctx: &mut CheckContext) -> DependencySkills {
    let mut found = DependencySkills::default();
    // The host's own imports (Recipes, Pi) ship no skills, and a snapshot
    // rarely holds them, so they never make a skill unverifiable.
    let peers = package
        .peer_dependencies
        .iter()
        .filter(|name| !HOST_PEER_PACKAGES.contains(&name.as_str()));
    let names: BTreeSet<&String> = package.dependencies.iter().chain(peers).collect();
    for name in names {
        let root = format!("node_modules/{name}");
        let manifest_path = format!("{root}/package.json");
        let Some(content) = ctx.content(&manifest_path).map(str::to_owned) else {
            found.uninstalled.push(name.clone());
            continue;
        };
        let pi_skills = serde_json::from_str::<JsonValue>(&content)
            .ok()
            .and_then(|manifest| manifest.get("pi")?.get("skills").cloned());
        let Some(pi_skills) = pi_skills else {
            continue;
        };
        found.roots.push(root.clone());
        let Some(patterns) = pi_skills.as_array().and_then(|items| {
            items
                .iter()
                .map(|item| string_value(Some(item)))
                .collect::<Option<Vec<_>>>()
        }) else {
            ctx.error(
                DEPENDENCY_SKILLS_INVALID,
                manifest_path,
                format!("dependency '{name}' package.json#pi.skills must be an array of non-empty strings"),
                Some("fix the dependency's package.json or remove it from dependencies"),
            );
            continue;
        };
        for pattern in patterns {
            if let Err(message) = validate_relative_pattern(&pattern) {
                ctx.error(
                    DEPENDENCY_SKILLS_INVALID,
                    manifest_path.clone(),
                    format!("dependency '{name}' package.json#pi.skills: {message}"),
                    Some("skill paths must stay inside the dependency package"),
                );
                continue;
            }
            let pattern = pattern.trim().trim_start_matches("./");
            let matches = match_paths(ctx, &format!("{root}/{pattern}"));
            if matches.is_empty() {
                ctx.error(
                    "dependency.skills_unmatched",
                    manifest_path.clone(),
                    format!("dependency '{name}' package.json#pi.skills pattern '{pattern}' matched no files"),
                    Some("every explicit pi.skills path must match; fix or upgrade the dependency"),
                );
            }
            found.resources.extend(matches);
        }
    }
    found
}

/// The `name` each readable agent file declares, the identity a task selects
/// it by. A file that does not parse contributes nothing; `validate_agents`
/// reports it.
fn declared_agent_names(agent_paths: &[String], ctx: &CheckContext) -> HashMap<String, ()> {
    agent_paths
        .iter()
        .filter_map(|path| ctx.content(path))
        .filter_map(|content| serde_saphyr::from_str::<JsonValue>(content).ok())
        .filter_map(|agent| {
            agent
                .get("name")?
                .as_str()
                .map(|name| (name.to_owned(), ()))
        })
        .collect()
}

/// The browser's `run` takes both `pi.browser` allowing it and an agent's
/// `ai.decision`: warn when one is there without the other.
fn validate_browser_decisions(
    agent_paths: &[String],
    package: &Package,
    agents_complete: bool,
    ctx: &mut CheckContext,
) {
    let deciding: Vec<&String> = agent_paths
        .iter()
        .filter(|path| {
            ctx.content(path)
                .and_then(|content| serde_saphyr::from_str::<JsonValue>(content).ok())
                .is_some_and(|agent| agent.pointer("/ai/decision").is_some())
        })
        .collect();
    let browser = package.pi.as_ref().and_then(|pi| pi.get("browser"));
    let commands = browser
        .and_then(|browser| browser.get("commands"))
        .and_then(JsonValue::as_array);
    let names_run = commands.is_some_and(|commands| commands.iter().any(|name| name == "run"));
    if names_run && deciding.is_empty() && agents_complete {
        ctx.warning(
            "pi.browser_run_unavailable",
            PACKAGE_JSON,
            "package.json#pi.browser.commands allows run, but no agent sets ai.decision, so none gets it",
            Some("set ai.decision.model on the agent that uses run, or remove run"),
        );
    }
    if browser.is_none() || (commands.is_some() && !names_run) {
        for path in deciding {
            ctx.warning(
                "agent.ai.decision_unused",
                path,
                "Agent ai.decision drives the browser's run, which package.json#pi.browser does not allow",
                Some("declare pi.browser with run among its commands, or remove ai.decision"),
            );
        }
    }
}

fn validate_agents(
    agent_paths: &[String],
    resources: &HashMap<&'static str, Vec<String>>,
    dependency_skills: &DependencySkills,
    uninstalled: BTreeSet<String>,
    mcp_tool_policy: Option<&McpToolPolicy>,
    tool_catalog: &[String],
    ctx: &mut CheckContext,
) {
    let mut sources = Vec::new();
    for path in agent_paths {
        if let Some(agent) = read_agent(path, ctx) {
            sources.push(agent);
        }
    }
    if sources.is_empty() {
        return;
    }

    validate_agent_names(&sources, ctx);
    for source in &sources {
        validate_agent_tool_activation(source, tool_catalog, ctx);
    }

    let agents = AgentSet {
        by_name: sources
            .iter()
            .map(|source| (source.name.clone(), source))
            .collect(),
        uninstalled,
    };

    let mut unique_names: Vec<String> = agents.by_name.keys().cloned().collect();
    unique_names.sort();
    let skill_resources: Vec<String> = resources
        .get("skills")
        .into_iter()
        .flatten()
        .chain(&dependency_skills.resources)
        .cloned()
        .collect();
    let skill_names = packaged_skill_names(&skill_resources, &dependency_skills.roots, ctx);
    for name in unique_names {
        let AgentLookup::Found(agent) = agents.lookup(&name) else {
            continue;
        };
        let agent = *agent;
        let (chain, end) = agents.chain(&name);
        validate_agent_inheritance(&name, &end, &agents, ctx);
        // A base that may be a dependency's agent may provide the skills.
        if matches!(end, ChainEnd::Root) {
            validate_phase_skills(&name, &chain, &agent.path, ctx);
        }
        for field in AgentField::REQUIRED {
            // A base that may be a dependency's agent may provide it.
            let provided = chain.iter().any(|base| base.fields.contains(&field))
                || matches!(end, ChainEnd::Unknown { .. });
            if !provided {
                ctx.error(
                    format!("agent.{}_missing", field.label()),
                    agent.path.clone(),
                    format!(
                        "Recipe agent '{name}' must declare {} directly or inherit it with from",
                        field.label()
                    ),
                    field.help(),
                );
            }
        }
        validate_declared_agent_references(
            agent,
            &agents,
            &skill_names,
            &dependency_skills.uninstalled,
            ctx,
        );
        // A conflict within one `ai` block is reported where that file is read.
        if chain.len() > 1 || agent.ai_from_model {
            if let Some(field) = resolved_thinking_conflict(&chain).filter(|_| {
                agent.ai_from_model || resolved_thinking_conflict(&chain[..1]).is_none()
            }) {
                ctx.error(
                    "agent.thinking_level_conflict",
                    agent.path.clone(),
                    format!(
                        "Recipe agent '{name}' resolves through from to both ai.thinking_level and ai.providers.{field}"
                    ),
                    Some("keep one"),
                );
            }
        }
        validate_resolved_agent_mcp(
            agent,
            &chain,
            matches!(end, ChainEnd::Unknown { .. }),
            mcp_tool_policy,
            tool_catalog,
            ctx,
        );
    }
}

/// The longest `brand` an agent may declare, so Pi's footer keeps room for the step.
const MAX_BRAND_CHARS: usize = 32;

/// An agent's `brand`: a string that, trimmed, has 1 to
/// [`MAX_BRAND_CHARS`] characters and no control characters.
fn valid_brand(value: &JsonValue) -> bool {
    let Some(brand) = value.as_str().map(str::trim) else {
        return false;
    };
    !brand.is_empty()
        && brand.chars().count() <= MAX_BRAND_CHARS
        && !brand.chars().any(char::is_control)
}

fn brand_message(field: &str) -> String {
    format!(
        "{field} must be a non-empty string of at most {MAX_BRAND_CHARS} characters, without control characters"
    )
}

fn read_agent(path: &str, ctx: &mut CheckContext) -> Option<RawAgent> {
    let Some(content) = ctx.content(path).map(str::to_owned) else {
        ctx.error(
            "agent.unreadable",
            path,
            "Agent YAML content was not provided",
            Some("supply agent YAML content to the validator"),
        );
        return None;
    };
    let parsed: JsonValue = match serde_saphyr::from_str(&content) {
        Ok(value) => value,
        Err(err) => {
            let message = err.to_string();
            let span = span_from_message(&message);
            ctx.error_at(
                "agent.yaml_malformed",
                path,
                span,
                format!("Agent file is not valid YAML: {message}"),
                Some("fix the YAML syntax"),
            );
            return None;
        }
    };
    let Some(map) = parsed.as_object() else {
        ctx.error(
            "agent.invalid",
            path,
            "Agent file must contain a YAML object",
            Some("make the top-level YAML value a mapping"),
        );
        return None;
    };
    const AGENT_KEYS: &[&str] = &[
        "name",
        "from",
        "description",
        "brand",
        "model",
        "ai",
        "session",
        "tools",
        "mcp",
        "skills",
        "phases",
        "subagents",
        "system_instructions",
        "preprocess",
        "resources",
    ];
    for key in map.keys().filter(|key| !AGENT_KEYS.contains(&key.as_str())) {
        ctx.error(
            "agent.key_unknown",
            path,
            format!("Agent contains unknown field '{key}'"),
            Some(format!("supported fields: {}", AGENT_KEYS.join(", "))),
        );
    }

    let name = match map.get("name") {
        Some(JsonValue::String(name)) if !name.trim().is_empty() => name.clone(),
        Some(JsonValue::String(_)) | None => {
            ctx.error(
                "agent.name_missing",
                path,
                "Agent must declare a non-empty name",
                Some("set name to the stable identity used by references and telemetry"),
            );
            return None;
        }
        Some(_) => {
            ctx.error(
                "agent.name_invalid",
                path,
                "Agent name must be a string",
                Some("set name to the stable identity used by references and telemetry"),
            );
            return None;
        }
    };
    if !portable_agent_name(&name) {
        ctx.error(
            "agent.name_invalid",
            path,
            "Agent name must use lowercase kebab-case",
            Some("use lowercase letters and numbers separated by single hyphens"),
        );
    }

    if map.contains_key("description")
        && !matches!(map.get("description"), Some(JsonValue::String(_)))
    {
        ctx.error(
            "agent.description_invalid",
            path,
            "Agent description must be a string",
            Some("remove description or provide a string"),
        );
    }
    if map.get("brand").is_some_and(|brand| !valid_brand(brand)) {
        ctx.error(
            "agent.brand_invalid",
            path,
            brand_message("Agent brand"),
            Some("set brand to the product name Pi's footer shows, or remove it"),
        );
    }

    let from = match map.get("from") {
        Some(JsonValue::String(value)) if !value.trim().is_empty() => {
            let value = value.to_owned();
            if !portable_agent_name(&value) {
                ctx.error(
                    "agent.from_invalid",
                    path,
                    "Agent from must use lowercase kebab-case",
                    Some("reference an agent by its portable name"),
                );
            }
            Some(value)
        }
        Some(_) => {
            ctx.error(
                "agent.from_invalid",
                path,
                "Agent from must be a non-empty string",
                Some("remove the field or reference an existing agent"),
            );
            None
        }
        None => None,
    };

    let mut fields = HashSet::new();
    if map.contains_key("model") && map.contains_key("ai") {
        ctx.error(
            "agent.ai_model_conflict",
            path,
            "Agent must not declare both ai and model",
            Some("use ai; model is retained only for backwards compatibility"),
        );
    }
    validate_agent_model(map, path, &name, &mut fields, ctx);
    validate_agent_ai(map, path, &name, &mut fields, ctx);
    validate_agent_session(map, path, ctx);
    validate_agent_cache_retention(map, path, ctx);
    let tools = validate_agent_tools(map, path, ctx);
    let reserved_tools = tools
        .iter()
        .filter_map(|tools| tools.include.as_ref())
        .flatten()
        .filter(|tool| tool.as_str() == "agent")
        .cloned()
        .collect::<Vec<_>>();
    if !reserved_tools.is_empty() {
        ctx.error(
            "agent.tools_reserved",
            path,
            format!(
                "Agent tools must not declare session-generated tools: {}",
                reserved_tools.join(", ")
            ),
            Some("remove the generated tool from the tools list"),
        );
    }
    let mcp = validate_agent_mcp(map, path, ctx);
    let skills = validate_agent_string_array(map, "skills", path, ctx);
    let phase_skills = validate_agent_phases(map, path, ctx);
    let subagents = validate_agent_string_array(map, "subagents", path, ctx);
    validate_agent_system_instructions(map, path, ctx);
    validate_agent_preprocess(map, path, ctx);
    validate_agent_resources(map, path, ctx);

    Some(RawAgent {
        name,
        path: path.to_owned(),
        from,
        fields,
        skills,
        phase_skills,
        subagents,
        tools,
        mcp,
        ai: map
            .get("ai")
            .cloned()
            .or_else(|| map.get("model").map(legacy_model_as_ai)),
        ai_from_model: !map.contains_key("ai") && map.contains_key("model"),
    })
}

/// A legacy `model` block as the `ai` block Recipes reads it as: `name` is `model`, and
/// `thinking_level` and `providers` carry over unchanged.
fn legacy_model_as_ai(model: &JsonValue) -> JsonValue {
    let mut ai = JsonMap::new();
    for (from, to) in [
        ("name", "model"),
        ("thinking_level", "thinking_level"),
        ("providers", "providers"),
    ] {
        if let Some(value) = model.get(from) {
            ai.insert(to.to_owned(), value.clone());
        }
    }
    JsonValue::Object(ai)
}

/// The tools Recipes owns: the only names an agent's `tools.defer` and `tools.eager` may hold.
const PLATFORM_TOOL_NAMES: [&str; 5] = ["issues", "mail", "calendar", "drive", "web_search"];

/// Tools every agent session has, which `tools.include: ["*"]` selects.
const BUILTIN_TOOL_NAMES: [&str; 12] = [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "ask_user_question",
    "show_artifact",
    "review_artifacts",
    "introspection_open",
    "today",
];

/// What `tools.include: ["*"]` selects: the built-ins plus the first-party tools `package.json#pi`
/// declares. A Recipe's own extension and connector tools are never in it and must be named.
fn agent_tool_catalog(package: &Package) -> Vec<String> {
    let pi = package.pi.as_ref().and_then(JsonValue::as_object);
    let declared = |key: &str| pi.and_then(|pi| pi.get(key)).is_some();
    let mut catalog: Vec<String> = BUILTIN_TOOL_NAMES
        .iter()
        .map(|tool| (*tool).to_owned())
        .collect();
    // As the runtime does: an undeclared fallback provider is implicit.
    if let Some(issues) = pi
        .and_then(|pi| pi.get("issues"))
        .and_then(JsonValue::as_array)
    {
        let enabled = issues
            .iter()
            .any(|declaration| declaration.get("enabled") != Some(&JsonValue::Bool(false)));
        let fallback = issues.iter().any(|declaration| {
            declaration.get("provider").and_then(JsonValue::as_str) == ISSUES_FAMILY.fallback
        });
        if enabled || !fallback {
            catalog.push("issues".to_owned());
        }
    }
    if declared("productivity") {
        let allowed = pi
            .and_then(|pi| pi.get("productivity"))
            .and_then(JsonValue::as_array)
            .and_then(|declarations| declarations.first())
            .and_then(|declaration| declaration.get("tools"))
            .and_then(JsonValue::as_object);
        // An omitted allowlist exposes every supported command; only an empty one disables the tool.
        let enabled = |tool: &str| {
            allowed
                .and_then(|allowed| allowed.get(tool))
                .and_then(JsonValue::as_array)
                .is_none_or(|commands| !commands.is_empty())
        };
        catalog.extend(
            PRODUCTIVITY_COMMANDS
                .iter()
                .map(|(tool, _)| *tool)
                .filter(|tool| enabled(tool))
                .map(str::to_owned),
        );
    }
    if declared("search") {
        catalog.push("web_search".to_owned());
    }
    catalog
}

/// The tools a selector set picks: `include`, with `*` expanded from the catalog, minus `exclude`.
fn selected_tools(selectors: &McpToolSelectors, catalog: &[String]) -> BTreeSet<String> {
    let include = selectors.include.iter().flatten();
    let expanded: BTreeSet<String> = include
        .flat_map(|tool| {
            if tool == "*" {
                catalog.to_vec()
            } else {
                vec![tool.clone()]
            }
        })
        .collect();
    expanded
        .into_iter()
        .filter(|tool| {
            !selectors
                .exclude
                .as_ref()
                .is_some_and(|exclude| exclude.contains(tool))
        })
        .collect()
}

/// `tools`: a list of names, short for `include`, or a mapping of `mode` and the selectors an
/// `mcp.servers` entry takes. `defer` and `eager` hold only first-party tools.
fn validate_agent_tools(
    map: &JsonMap,
    path: &str,
    ctx: &mut CheckContext,
) -> Option<McpToolSelectors> {
    const CODE: &str = "agent.tools_invalid";
    let Some(tools) = map.get("tools")?.as_object() else {
        let include = validate_agent_string_array(map, "tools", path, ctx)?;
        return Some(McpToolSelectors {
            include: Some(include.into_iter().collect()),
            ..McpToolSelectors::default()
        });
    };
    for key in tools.keys().filter(|key| {
        !matches!(
            key.as_str(),
            "mode" | "include" | "exclude" | "defer" | "eager"
        )
    }) {
        ctx.error(
            CODE,
            path,
            format!("Agent tools contains unknown field '{key}'"),
            Some("use only mode, include, exclude, defer and eager"),
        );
    }
    let mode = match tools.get("mode") {
        None => Some(ToolMode::Tools),
        Some(value) => match parse_tool_mode(value) {
            Some(mode) => Some(mode),
            None => {
                ctx.error(
                    CODE,
                    path,
                    "Agent tools.mode must be 'tools', 'codemode' or 'cli'",
                    Some("set tools.mode to tools, codemode or cli"),
                );
                None
            }
        },
    };
    let selectors = validate_tool_selectors(tools, mode, SelectorOwner::Tools, path, ctx);
    if mode == Some(ToolMode::Cli) {
        let names = |key: &str| -> Vec<&str> {
            tools
                .get(key)
                .and_then(JsonValue::as_array)
                .map(|items| items.iter().filter_map(JsonValue::as_str).collect())
                .unwrap_or_default()
        };
        let (include, exclude) = (names("include"), names("exclude"));
        let bash =
            (include.contains(&"bash") || include.contains(&"*")) && !exclude.contains(&"bash");
        if !bash {
            ctx.error(
                CODE,
                path,
                "tools.mode cli runs the tools command from bash; select bash",
                Some("add bash to tools.include"),
            );
        }
    }
    for (key, names) in [("defer", &selectors.defer), ("eager", &selectors.eager)] {
        let foreign: Vec<&str> = names
            .iter()
            .flatten()
            .map(String::as_str)
            .filter(|name| *name != "*" && !PLATFORM_TOOL_NAMES.contains(name))
            .collect();
        if !foreign.is_empty() {
            ctx.error(
                CODE,
                path,
                format!(
                    "Agent tools.{key} names tool(s) that are not first-party tools: {}",
                    foreign.join(", ")
                ),
                Some(format!(
                    "name tools from {}",
                    PLATFORM_TOOL_NAMES.join(", ")
                )),
            );
        }
    }
    Some(selectors)
}

/// `tools.defer` and `tools.eager` name only tools the same block selects.
fn validate_agent_tool_activation(agent: &RawAgent, catalog: &[String], ctx: &mut CheckContext) {
    let Some(tools) = &agent.tools else {
        return;
    };
    let selected = selected_tools(tools, catalog);
    for (key, names) in [("defer", &tools.defer), ("eager", &tools.eager)] {
        let unselected: Vec<&str> = names
            .iter()
            .flatten()
            .map(String::as_str)
            .filter(|name| *name != "*" && !selected.contains(*name))
            .collect();
        if !unselected.is_empty() {
            ctx.error(
                "agent.tools_invalid",
                agent.path.clone(),
                format!(
                    "Agent tools.{key} names tool(s) the agent does not select: {}",
                    unselected.join(", ")
                ),
                Some("select the tool with include, or remove it"),
            );
        }
    }
}

fn validate_agent_model(
    map: &JsonMap,
    path: &str,
    name: &str,
    fields: &mut HashSet<AgentField>,
    ctx: &mut CheckContext,
) {
    let Some(value) = map.get("model") else {
        return;
    };
    let Some(model) = value.as_object() else {
        ctx.error(
            "agent.model_invalid",
            path,
            "Agent model must be an object",
            Some("make model a mapping of supported model settings"),
        );
        return;
    };
    const MODEL_KEYS: &[&str] = &[
        "name",
        "thinking_level",
        "temperature",
        "max_tokens",
        "cache_retention",
        "timeout_ms",
        "max_retries",
        "max_retry_delay_ms",
        "providers",
    ];
    for key in model
        .keys()
        .filter(|key| !MODEL_KEYS.contains(&key.as_str()))
    {
        ctx.error(
            "agent.model_key_unknown",
            path,
            format!("Agent model contains unknown field '{key}'"),
            Some(format!("supported fields: {}", MODEL_KEYS.join(", "))),
        );
    }

    if let Some(model_name) = obj_string(model, "name") {
        fields.insert(AgentField::ModelName);
        if !valid_model_spec(&model_name) {
            ctx.error(
                "agent.model.name_invalid",
                path,
                format!(
                    "Recipe agent '{name}' has invalid model.name '{model_name}' - expected '<provider>/<model_id>'"
                ),
                Some("use an available provider and model identifier"),
            );
        }
    } else if model.contains_key("name") {
        ctx.error(
            "agent.model.name_invalid",
            path,
            "Agent model.name must be a non-empty string",
            Some("set an available provider and model identifier"),
        );
    }

    if let Some(value) = model.get("thinking_level") {
        let valid = value.as_str().is_some_and(|level| {
            matches!(
                level,
                "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
            )
        });
        if !valid {
            ctx.error(
                "agent.model.thinking_level_invalid",
                path,
                "Agent model.thinking_level is unsupported",
                Some("use off, minimal, low, medium, high, xhigh, or max"),
            );
        }
    }
    validate_non_negative_number(model, "temperature", false, path, ctx);
    validate_non_negative_number(model, "max_tokens", true, path, ctx);
    validate_non_negative_number(model, "timeout_ms", true, path, ctx);
    validate_non_negative_number(model, "max_retries", false, path, ctx);
    validate_non_negative_number(model, "max_retry_delay_ms", false, path, ctx);
    if let Some(value) = model.get("cache_retention") {
        if !value
            .as_str()
            .is_some_and(|retention| matches!(retention, "none" | "short" | "long"))
        {
            ctx.error(
                "agent.model.cache_retention_invalid",
                path,
                "Agent model.cache_retention is unsupported",
                Some("use none, short, or long"),
            );
        }
    }
    validate_model_providers(
        model.get("providers"),
        path,
        ctx,
        false,
        &AiOwner::agent(name),
    );
}

fn snake_case_key(value: &str) -> bool {
    let mut chars = value.chars();
    if !chars.next().is_some_and(|ch| ch.is_ascii_lowercase()) {
        return false;
    }
    let mut previous_underscore = false;
    for ch in chars {
        if ch == '_' {
            if previous_underscore {
                return false;
            }
            previous_underscore = true;
        } else if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            previous_underscore = false;
        } else {
            return false;
        }
    }
    !previous_underscore
}

/// Who declares an `ai:` block: the prefix of its diagnostic codes and the
/// wording of its messages.
pub(crate) struct AiOwner {
    code: &'static str,
    label: &'static str,
    subject: String,
    providers: &'static str,
}

impl AiOwner {
    fn agent(name: &str) -> Self {
        Self {
            code: "agent",
            label: "Agent",
            subject: format!("Recipe agent '{name}'"),
            providers: "model.providers",
        }
    }

    pub(crate) fn judge() -> Self {
        Self {
            code: "judge",
            label: "Judge",
            subject: "Judge".to_owned(),
            providers: "ai.providers",
        }
    }

    fn code(&self, suffix: &str) -> String {
        format!("{}.{suffix}", self.code)
    }

    fn providers_code(&self, suffix: &str) -> String {
        format!("{}.{}{suffix}", self.code, self.providers)
    }

    fn providers_label(&self) -> String {
        format!("{} {}", self.label, self.providers)
    }
}

fn validate_agent_ai(
    map: &JsonMap,
    path: &str,
    name: &str,
    fields: &mut HashSet<AgentField>,
    ctx: &mut CheckContext,
) {
    let Some(value) = map.get("ai") else { return };
    if validate_ai_block(value, path, &AiOwner::agent(name), ctx) {
        fields.insert(AgentField::ModelName);
    }
}

/// The messages of the errors a judge's `ai:` block draws, for the strict
/// judge parser.
pub(crate) fn judge_ai_errors(ai: &JsonValue) -> Vec<String> {
    let mut ctx = CheckContext::new(&RecipeFiles::default());
    validate_ai_block(ai, "", &AiOwner::judge(), &mut ctx);
    ctx.diagnostics
        .into_iter()
        .map(|diagnostic| diagnostic.message)
        .collect()
}

/// Validate an `ai:` block, as an agent and a judge declare it. Returns
/// whether it names a model.
pub(crate) fn validate_ai_block(
    value: &JsonValue,
    path: &str,
    owner: &AiOwner,
    ctx: &mut CheckContext,
) -> bool {
    let label = owner.label;
    let Some(ai) = value.as_object() else {
        ctx.error(
            owner.code("ai_invalid"),
            path,
            format!("{label} ai must be an object"),
            None::<String>,
        );
        return false;
    };
    const AI_KEYS: &[&str] = &[
        "model",
        "fallbacks",
        "thinking_level",
        "options",
        "providers",
        "decision",
    ];
    // Only an agent drives a browser, so only its block takes `decision`.
    let known: Vec<&str> = AI_KEYS
        .iter()
        .copied()
        .filter(|key| *key != "decision" || owner.code == "agent")
        .collect();
    for key in ai.keys().filter(|key| !known.contains(&key.as_str())) {
        ctx.error(
            owner.code("ai_key_unknown"),
            path,
            format!("{label} ai contains unknown field '{key}'"),
            Some(format!("supported fields: {}", known.join(", "))),
        );
    }
    let model_name = obj_string(ai, "model");
    if let Some(model_name) = &model_name {
        if !valid_model_spec(model_name) {
            ctx.error(
                owner.code("ai.model_invalid"),
                path,
                format!(
                    "{} has invalid ai.model '{model_name}' - expected '<provider>/<model_id>'",
                    owner.subject
                ),
                Some("use an available provider and model identifier"),
            );
        }
    } else if ai.contains_key("model") {
        ctx.error(
            owner.code("ai.model_invalid"),
            path,
            format!("{label} ai.model must be a non-empty string"),
            None::<String>,
        );
    }
    if let Some(value) = ai.get("fallbacks") {
        validate_ai_fallbacks(value, path, owner, ctx);
    }
    if let Some(value) = ai.get("decision").filter(|_| owner.code == "agent") {
        validate_ai_decision(value, path, owner, ctx);
    }
    if let Some(value) = ai.get("thinking_level") {
        if !value.as_str().is_some_and(|level| {
            matches!(
                level,
                "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
            )
        }) {
            ctx.error(
                owner.code("ai.thinking_level_invalid"),
                path,
                format!("{label} ai.thinking_level is unsupported"),
                Some("use off, minimal, low, medium, high, xhigh, or max"),
            );
        }
        for (provider, field, key) in [
            ("anthropic", "output_config", "effort"),
            ("openai", "reasoning", "effort"),
            ("google", "thinking_config", "thinkingLevel"),
            ("google", "thinking_config", "thinkingBudget"),
        ] {
            if ai
                .get("providers")
                .and_then(|providers| providers.get(provider))
                .and_then(|block| block.get(field))
                .and_then(|object| object.get(key))
                .is_some()
            {
                ctx.error(
                    owner.code("ai.thinking_level_conflict"),
                    path,
                    format!(
                        "{label} sets both ai.thinking_level and ai.providers.{provider}.{field}.{key}"
                    ),
                    Some("keep one"),
                );
            }
        }
    }
    if let Some(value) = ai.get("options") {
        let Some(options) = value.as_object() else {
            ctx.error(
                owner.code("ai.options_invalid"),
                path,
                format!("{label} ai.options must be an object"),
                None::<String>,
            );
            return model_name.is_some();
        };
        const BLOCKED: &[&str] = &[
            "api_key",
            "azure_api_version",
            "azure_base_url",
            "azure_deployment_name",
            "azure_resource_name",
            "bearer_token",
            "client",
            "env",
            "fetch",
            "headers",
            "location",
            "on_payload",
            "on_response",
            "profile",
            "project",
            "reasoning",
            "region",
            "session_id",
            "signal",
            "telemetry_context",
            "transform_headers",
        ];
        for key in options.keys() {
            if !snake_case_key(key) {
                ctx.error(
                    owner.code("ai.options_key_invalid"),
                    path,
                    format!("{label} ai.options key '{key}' must use snake_case"),
                    None::<String>,
                );
            } else if BLOCKED.contains(&key.as_str()) {
                ctx.error(
                    owner.code("ai.options_key_blocked"),
                    path,
                    format!("{label} ai.options cannot configure host-owned option '{key}'"),
                    None::<String>,
                );
            }
        }
    }
    validate_model_providers(ai.get("providers"), path, ctx, true, owner);
    model_name.is_some()
}

/// An agent's `ai.decision`: the decision model behind the browser's `run`.
/// Whether Pi knows a model as one is checked when the agent starts.
fn validate_ai_decision(value: &JsonValue, path: &str, owner: &AiOwner, ctx: &mut CheckContext) {
    let valid_spec = |value: &JsonValue| {
        value
            .as_str()
            .is_some_and(|spec| valid_model_spec(spec.trim()))
    };
    let mut invalid = |message: String| {
        ctx.error(
            owner.code("ai.decision_invalid"),
            path,
            message,
            Some("set model, and optionally fallbacks, to '<provider>/<model_id>' decision models"),
        );
    };
    let Some(decision) = value.as_object() else {
        invalid(format!("{} ai.decision must be an object", owner.label));
        return;
    };
    for key in decision
        .keys()
        .filter(|key| !matches!(key.as_str(), "model" | "fallbacks"))
    {
        invalid(format!(
            "{} ai.decision contains unknown field '{key}'",
            owner.label
        ));
    }
    if !decision.get("model").is_some_and(valid_spec) {
        invalid(format!(
            "{} ai.decision.model must be '<provider>/<model_id>'",
            owner.label
        ));
    }
    if decision.get("fallbacks").is_some_and(|fallbacks| {
        !fallbacks
            .as_array()
            .is_some_and(|specs| specs.iter().all(valid_spec))
    }) {
        invalid(format!(
            "{} ai.decision.fallbacks must be a list of '<provider>/<model_id>' strings",
            owner.label
        ));
    }
}

fn validate_ai_fallbacks(value: &JsonValue, path: &str, owner: &AiOwner, ctx: &mut CheckContext) {
    let not_a_list = format!(
        "{} ai.fallbacks must be a list of '<provider>/<model_id>' strings",
        owner.label
    );
    let Some(fallbacks) = value.as_array() else {
        ctx.error(
            owner.code("ai.fallbacks_invalid"),
            path,
            not_a_list,
            None::<String>,
        );
        return;
    };
    for fallback in fallbacks {
        match fallback.as_str() {
            Some(spec) if valid_model_spec(spec.trim()) => {}
            Some(spec) => ctx.error(
                owner.code("ai.fallback_invalid"),
                path,
                format!(
                    "{} has invalid ai.fallbacks entry '{spec}' - expected '<provider>/<model_id>'",
                    owner.subject
                ),
                Some("use an available provider and model identifier"),
            ),
            None => ctx.error(
                owner.code("ai.fallbacks_invalid"),
                path,
                not_a_list.clone(),
                None::<String>,
            ),
        }
    }
}

fn validate_agent_session(map: &JsonMap, path: &str, ctx: &mut CheckContext) {
    let Some(value) = map.get("session") else {
        return;
    };
    let Some(session) = value.as_object() else {
        ctx.error(
            "agent.session_invalid",
            path,
            "Agent session must be an object",
            None::<String>,
        );
        return;
    };
    const SESSION_KEYS: &[&str] = &[
        "steering_mode",
        "follow_up_mode",
        "tool_execution",
        "max_concurrency",
        "retry",
        "cache",
        "compaction",
        "context",
        "images",
    ];
    for key in session
        .keys()
        .filter(|key| !SESSION_KEYS.contains(&key.as_str()))
    {
        ctx.error(
            "agent.session_key_unknown",
            path,
            format!("Agent session contains unknown field '{key}'"),
            Some(format!("supported fields: {}", SESSION_KEYS.join(", "))),
        );
    }
    for key in ["steering_mode", "follow_up_mode"] {
        if let Some(value) = session.get(key) {
            if !value
                .as_str()
                .is_some_and(|mode| matches!(mode, "all" | "one-at-a-time"))
            {
                ctx.error(
                    format!("agent.session.{key}_invalid"),
                    path,
                    format!("Agent session.{key} must be all or one-at-a-time"),
                    None::<String>,
                );
            }
        }
    }
    if let Some(value) = session.get("tool_execution") {
        if !value
            .as_str()
            .is_some_and(|mode| matches!(mode, "parallel" | "sequential"))
        {
            ctx.error(
                "agent.session.tool_execution_invalid",
                path,
                "Agent session.tool_execution must be parallel or sequential",
                None::<String>,
            );
        }
    }
    if let Some(value) = session.get("max_concurrency") {
        if !value
            .as_u64()
            .is_some_and(|limit| (1..=32).contains(&limit))
        {
            ctx.error(
                "agent.session.max_concurrency_invalid",
                path,
                "Agent session.max_concurrency must be an integer from 1 to 32",
                None::<String>,
            );
        }
    }
    if let Some(value) = session.get("retry") {
        validate_session_retry(value, path, ctx);
    }
    if let Some(value) = session.get("cache") {
        validate_session_cache(value, path, ctx);
    }
    if let Some(value) = session.get("compaction") {
        validate_session_compaction(value, path, ctx);
    }
    if let Some(value) = session.get("context") {
        validate_session_context(value, map, path, ctx);
    }
    if let Some(value) = session.get("images") {
        validate_session_settings_object(
            value,
            path,
            "images",
            &["auto_resize", "block_images"],
            &["auto_resize", "block_images"],
            &[],
            ctx,
        );
    }
}

/// The deprecated spellings of `session.cache.retention`, as (code, label).
fn deprecated_cache_retention(map: &JsonMap) -> Option<(&'static str, &'static str)> {
    if map
        .get("ai")
        .and_then(|ai| ai.get("options"))
        .and_then(|options| options.get("cache_retention"))
        .is_some()
    {
        return Some((
            "agent.ai.options.cache_retention_deprecated",
            "ai.options.cache_retention",
        ));
    }
    map.get("model")
        .and_then(|model| model.get("cache_retention"))
        .map(|_| {
            (
                "agent.model.cache_retention_deprecated",
                "model.cache_retention",
            )
        })
}

fn validate_agent_cache_retention(map: &JsonMap, path: &str, ctx: &mut CheckContext) {
    let Some((code, label)) = deprecated_cache_retention(map) else {
        return;
    };
    let declared = map
        .get("session")
        .and_then(|session| session.get("cache"))
        .and_then(|cache| cache.get("retention"))
        .is_some();
    if declared {
        ctx.error(
            "agent.session.cache.retention_conflict",
            path,
            format!("Agent must not declare both session.cache.retention and {label}"),
            Some(format!("keep session.cache.retention and remove {label}")),
        );
    } else {
        ctx.warning(
            code,
            path,
            format!("Agent {label} is deprecated"),
            Some("move it to session.cache.retention"),
        );
    }
}

fn validate_session_cache(value: &JsonValue, path: &str, ctx: &mut CheckContext) {
    let Some(cache) = validate_session_settings_object(
        value,
        path,
        "cache",
        &["retention", "warming"],
        &[],
        &[],
        ctx,
    ) else {
        return;
    };
    if cache.get("retention").is_some_and(|retention| {
        !retention
            .as_str()
            .is_some_and(|retention| matches!(retention, "none" | "short" | "long"))
    }) {
        ctx.error(
            "agent.session.cache.retention_invalid",
            path,
            "Agent session.cache.retention must be none, short, or long",
            None::<String>,
        );
    }
    if cache.get("warming").is_some_and(|warming| {
        !warming
            .as_str()
            .is_some_and(|warming| matches!(warming, "off" | "streaming" | "idle"))
    }) {
        ctx.error(
            "agent.session.cache.warming_invalid",
            path,
            "Agent session.cache.warming must be off, streaming, or idle",
            None::<String>,
        );
    }
}

fn validate_session_compaction(value: &JsonValue, path: &str, ctx: &mut CheckContext) {
    let Some(compaction) = validate_session_settings_object(
        value,
        path,
        "compaction",
        &[
            "enabled",
            "reserve_tokens",
            "keep_recent_tokens",
            "model_overrides",
            "instructions",
        ],
        &["enabled"],
        &[("reserve_tokens", false), ("keep_recent_tokens", false)],
        ctx,
    ) else {
        return;
    };
    if compaction
        .get("instructions")
        .is_some_and(|value| !value.as_str().is_some_and(|text| !text.trim().is_empty()))
    {
        ctx.error(
            "agent.session.compaction.instructions_invalid",
            path,
            "Agent session.compaction.instructions must be a non-empty string",
            None::<String>,
        );
    }
    let Some(value) = compaction.get("model_overrides") else {
        return;
    };
    let Some(overrides) = value.as_object() else {
        ctx.error(
            "agent.session.compaction.model_overrides_invalid",
            path,
            "Agent session.compaction.model_overrides must be an object keyed by '<provider>/<model_id>'",
            None::<String>,
        );
        return;
    };
    for (model, settings) in overrides {
        if !valid_model_spec(model) {
            ctx.error(
                "agent.session.compaction.model_overrides_invalid",
                path,
                format!(
                    "Agent session.compaction.model_overrides key '{model}' must be '<provider>/<model_id>'"
                ),
                None::<String>,
            );
        }
        let valid = settings.as_object().is_some_and(|settings| {
            !settings.is_empty()
                && settings.iter().all(|(key, value)| {
                    matches!(key.as_str(), "reserve_tokens" | "keep_recent_tokens")
                        && value.as_f64().is_some_and(|number| {
                            (0.0..=9_007_199_254_740_991.0).contains(&number)
                                && number.fract() == 0.0
                        })
                })
        });
        if !valid {
            ctx.error(
                "agent.session.compaction.model_overrides_invalid",
                path,
                format!(
                    "Agent session.compaction.model_overrides['{model}'] must set reserve_tokens or keep_recent_tokens to integers >= 0"
                ),
                None::<String>,
            );
        }
    }
}

fn tool_names(value: Option<&JsonValue>) -> Vec<&str> {
    value
        .and_then(JsonValue::as_array)
        .map(|items| items.iter().filter_map(JsonValue::as_str).collect())
        .unwrap_or_default()
}

fn validate_session_context(
    value: &JsonValue,
    agent: &JsonMap,
    path: &str,
    ctx: &mut CheckContext,
) {
    let Some(context) = validate_session_settings_object(
        value,
        path,
        "context",
        &["meter", "editing", "offload"],
        &["meter"],
        &[],
        ctx,
    ) else {
        return;
    };
    let editing = match context.get("editing") {
        None => "off",
        Some(value) => match value.as_str() {
            Some(mode @ ("off" | "tool" | "transcript" | "files")) => mode,
            _ => {
                ctx.error(
                    "agent.session.context.editing_invalid",
                    path,
                    "Agent session.context.editing must be off, tool, transcript, or files",
                    None::<String>,
                );
                return;
            }
        },
    };
    let offload = context
        .get("offload")
        .is_some_and(|value| validate_session_context_offload(value, path, ctx));
    // Omitted tools are Pi's defaults or the parent's, which are not checked here.
    let selected = |name: &str| -> Option<bool> {
        let tools = agent.get("tools")?;
        let (include, exclude) = match tools.as_object() {
            Some(mapping) => (
                tool_names(mapping.get("include")),
                tool_names(mapping.get("exclude")),
            ),
            None => (tool_names(Some(tools)), Vec::new()),
        };
        Some((include.contains(&name) || include.contains(&"*")) && !exclude.contains(&name))
    };
    let missing = match editing {
        "transcript" => selected("bash") == Some(false),
        "files" => {
            selected("bash") == Some(false)
                && !(selected("edit") == Some(true) && selected("write") == Some(true))
        }
        _ => false,
    };
    if offload && selected("bash") == Some(false) && selected("read") == Some(false) {
        ctx.error(
            "agent.session.context.tools_missing",
            path,
            "Agent session.context.offload results are read back from files and need bash or read in tools",
            Some("add the tools to the agent's tools"),
        );
    }
    if missing {
        ctx.error(
            "agent.session.context.tools_missing",
            path,
            format!(
                "Agent session.context.editing {editing} needs {}",
                if editing == "files" {
                    "bash, or edit and write, in tools"
                } else {
                    "bash in tools"
                }
            ),
            Some("add the tools to the agent's tools"),
        );
    }
}

const OFFLOAD_DEFAULT_KEEP_TOKENS: u64 = 250;

/// Whether `session.context.offload` turns offloading on; reports what is invalid.
fn validate_session_context_offload(value: &JsonValue, path: &str, ctx: &mut CheckContext) -> bool {
    match value {
        JsonValue::Bool(on) => return *on,
        JsonValue::String(mode) if matches!(mode.as_str(), "on" | "auto") => return true,
        JsonValue::String(mode) if mode == "off" => return false,
        JsonValue::Object(_) => (),
        _ => {
            ctx.error(
                "agent.session.context.offload_invalid",
                path,
                "Agent session.context.offload must be true, false, auto, or a mapping",
                None::<String>,
            );
            return false;
        }
    }
    let Some(offload) = validate_session_settings_object(
        value,
        path,
        "context.offload",
        &[
            "mode",
            "max_result_tokens",
            "keep_tokens",
            "model_overrides",
        ],
        &[],
        &[("max_result_tokens", true), ("keep_tokens", true)],
        ctx,
    ) else {
        return false;
    };
    let mode = match offload.get("mode") {
        None => "on",
        Some(value) => match value.as_str() {
            Some(mode @ ("off" | "on" | "auto")) => mode,
            _ => {
                ctx.error(
                    "agent.session.context.offload.mode_invalid",
                    path,
                    "Agent session.context.offload.mode must be off, on, or auto",
                    None::<String>,
                );
                return false;
            }
        },
    };
    let size = |settings: &JsonMap, key: &str| settings.get(key).and_then(JsonValue::as_u64);
    let default_max = if mode == "auto" { 8000 } else { 2000 };
    let block_max = size(offload, "max_result_tokens").unwrap_or(default_max);
    let block_keep = size(offload, "keep_tokens").unwrap_or(OFFLOAD_DEFAULT_KEEP_TOKENS);
    if block_keep >= block_max {
        ctx.error(
            "agent.session.context.offload.keep_tokens_invalid",
            path,
            format!("Agent session.context.offload.keep_tokens must be less than max_result_tokens ({block_max})"),
            None::<String>,
        );
    }
    if let Some(value) = offload.get("model_overrides") {
        let Some(overrides) = value.as_object() else {
            ctx.error(
                "agent.session.context.offload.model_overrides_invalid",
                path,
                "Agent session.context.offload.model_overrides must be an object keyed by '<provider>/<model_id>'",
                None::<String>,
            );
            return mode != "off";
        };
        for (model, settings) in overrides {
            if !valid_model_spec(model) {
                ctx.error(
                    "agent.session.context.offload.model_overrides_invalid",
                    path,
                    format!(
                        "Agent session.context.offload.model_overrides key '{model}' must be '<provider>/<model_id>'"
                    ),
                    None::<String>,
                );
            }
            let Some(settings) = settings.as_object().filter(|settings| {
                !settings.is_empty()
                    && settings.iter().all(|(key, value)| {
                        matches!(key.as_str(), "max_result_tokens" | "keep_tokens")
                            && value
                                .as_u64()
                                .is_some_and(|number| (1..=9_007_199_254_740_991).contains(&number))
                    })
            }) else {
                ctx.error(
                    "agent.session.context.offload.model_overrides_invalid",
                    path,
                    format!(
                        "Agent session.context.offload.model_overrides['{model}'] must set max_result_tokens or keep_tokens to integers >= 1"
                    ),
                    None::<String>,
                );
                continue;
            };
            let max = size(settings, "max_result_tokens").unwrap_or(block_max);
            let keep = size(settings, "keep_tokens").unwrap_or(block_keep);
            if keep >= max {
                ctx.error(
                    "agent.session.context.offload.model_overrides_invalid",
                    path,
                    format!(
                        "Agent session.context.offload.model_overrides['{model}'] keep_tokens must be less than max_result_tokens ({max})"
                    ),
                    None::<String>,
                );
            }
        }
    }
    mode != "off"
}

fn validate_session_retry(value: &JsonValue, path: &str, ctx: &mut CheckContext) {
    let Some(retry) = validate_session_settings_object(
        value,
        path,
        "retry",
        &[
            "enabled",
            "max_retries",
            "base_delay_ms",
            "max_agent_delay_ms",
            "provider",
        ],
        &["enabled"],
        &[
            ("max_retries", false),
            ("base_delay_ms", false),
            ("max_agent_delay_ms", false),
        ],
        ctx,
    ) else {
        return;
    };
    if let Some(provider) = retry.get("provider") {
        validate_session_settings_object(
            provider,
            path,
            "retry.provider",
            &["timeout_ms", "max_retries", "max_retry_delay_ms"],
            &[],
            &[
                ("timeout_ms", true),
                ("max_retries", false),
                ("max_retry_delay_ms", false),
            ],
            ctx,
        );
    }
}

fn validate_session_settings_object<'a>(
    value: &'a JsonValue,
    path: &str,
    section: &str,
    allowed_keys: &[&str],
    boolean_keys: &[&str],
    integer_keys: &[(&str, bool)],
    ctx: &mut CheckContext,
) -> Option<&'a JsonMap> {
    let prefix = format!("session.{section}");
    let Some(settings) = value.as_object() else {
        ctx.error(
            format!("agent.{prefix}_invalid"),
            path,
            format!("Agent {prefix} must be an object"),
            None::<String>,
        );
        return None;
    };
    for key in settings
        .keys()
        .filter(|key| !allowed_keys.contains(&key.as_str()))
    {
        ctx.error(
            format!("agent.{prefix}_key_unknown"),
            path,
            format!("Agent {prefix} contains unknown field '{key}'"),
            Some(format!("supported fields: {}", allowed_keys.join(", "))),
        );
    }
    for key in boolean_keys {
        if settings.get(*key).is_some_and(|value| !value.is_boolean()) {
            ctx.error(
                format!("agent.{prefix}.{key}_invalid"),
                path,
                format!("Agent {prefix}.{key} must be a boolean"),
                None::<String>,
            );
        }
    }
    for (key, strictly_positive) in integer_keys {
        let Some(value) = settings.get(*key) else {
            continue;
        };
        let minimum = if *strictly_positive { 1.0 } else { 0.0 };
        let valid = value.as_f64().is_some_and(|number| {
            number.is_finite()
                && number >= minimum
                && number <= 9_007_199_254_740_991.0
                && number.fract() == 0.0
        });
        if !valid {
            ctx.error(
                format!("agent.{prefix}.{key}_invalid"),
                path,
                format!(
                    "Agent {prefix}.{key} must be an integer >= {}",
                    minimum as u8
                ),
                None::<String>,
            );
        }
    }
    Some(settings)
}

fn validate_non_negative_number(
    model: &JsonMap,
    key: &str,
    strictly_positive: bool,
    path: &str,
    ctx: &mut CheckContext,
) {
    let Some(value) = model.get(key) else {
        return;
    };
    let valid = value.as_f64().is_some_and(|number| {
        number.is_finite()
            && if strictly_positive {
                number >= 1.0 && number.fract() == 0.0
            } else if key == "temperature" {
                number >= 0.0
            } else {
                number >= 0.0 && number.fract() == 0.0
            }
    });
    if !valid {
        ctx.error(
            format!("agent.model.{key}_invalid"),
            path,
            format!(
                "Agent model.{key} must be {}",
                if strictly_positive {
                    "an integer >= 1"
                } else if key == "temperature" {
                    "a number >= 0"
                } else {
                    "an integer >= 0"
                }
            ),
            None::<String>,
        );
    }
}

/// OpenAI's `reasoning` and Gemini's `thinking_config`: each provider block holds only its one field, an object.
fn validate_provider_thinking(
    providers: &JsonMap,
    path: &str,
    ctx: &mut CheckContext,
    owner: &AiOwner,
) {
    for (provider, field) in [("openai", "reasoning"), ("google", "thinking_config")] {
        let Some(value) = providers.get(provider) else {
            continue;
        };
        let Some(block) = value.as_object() else {
            ctx.error(
                owner.providers_code(&format!(".{provider}_invalid")),
                path,
                format!("{}.{provider} must be an object", owner.providers_label()),
                None::<String>,
            );
            continue;
        };
        for key in block.keys().filter(|key| key.as_str() != field) {
            ctx.error(
                owner.providers_code(&format!(".{provider}_key_unknown")),
                path,
                format!(
                    "{}.{provider} contains unknown field '{key}'",
                    owner.providers_label()
                ),
                Some(format!("use only {field}")),
            );
        }
        if block.get(field).is_some_and(|value| !value.is_object()) {
            ctx.error(
                owner.providers_code(&format!(".{provider}_{field}_invalid")),
                path,
                format!(
                    "{}.{provider}.{field} must be an object",
                    owner.providers_label()
                ),
                None::<String>,
            );
        }
    }
}

fn validate_model_providers(
    value: Option<&JsonValue>,
    path: &str,
    ctx: &mut CheckContext,
    transparent_provider_payloads: bool,
    owner: &AiOwner,
) {
    let Some(value) = value else {
        return;
    };
    let Some(providers) = value.as_object() else {
        ctx.error(
            owner.providers_code("_invalid"),
            path,
            format!("{} must be an object", owner.providers_label()),
            None::<String>,
        );
        return;
    };
    for key in providers.keys().filter(|key| {
        let known = match key.as_str() {
            "openrouter" | "anthropic" => true,
            "vercel_ai_gateway" | "openai" | "google" => transparent_provider_payloads,
            _ => false,
        };
        !known
    }) {
        ctx.error(
            owner.providers_code("_key_unknown"),
            path,
            format!("{} contains unknown field '{key}'", owner.providers_label()),
            Some(if transparent_provider_payloads {
                "use only openrouter, anthropic, vercel_ai_gateway, openai, and google"
            } else {
                "use only openrouter and anthropic"
            }),
        );
    }
    if let Some(value) = providers.get("openrouter") {
        let Some(openrouter) = value.as_object() else {
            ctx.error(
                owner.providers_code(".openrouter_invalid"),
                path,
                format!("{}.openrouter must be an object", owner.providers_label()),
                None::<String>,
            );
            return;
        };
        for key in openrouter.keys().filter(|key| key.as_str() != "routing") {
            ctx.error(
                owner.providers_code(".openrouter_key_unknown"),
                path,
                format!(
                    "{}.openrouter contains unknown field '{key}'",
                    owner.providers_label()
                ),
                Some("use only routing"),
            );
        }
        if let Some(value) = openrouter.get("routing") {
            validate_openrouter_routing(value, path, ctx, transparent_provider_payloads, owner);
        }
    }
    if let Some(value) = providers.get("anthropic") {
        let Some(anthropic) = value.as_object() else {
            ctx.error(
                owner.providers_code(".anthropic_invalid"),
                path,
                format!("{}.anthropic must be an object", owner.providers_label()),
                None::<String>,
            );
            return;
        };
        for key in anthropic.keys().filter(|key| {
            !matches!(
                key.as_str(),
                "betas" | "context_management" | "thinking" | "output_config"
            )
        }) {
            ctx.error(
                owner.providers_code(".anthropic_key_unknown"),
                path,
                format!(
                    "{}.anthropic contains unknown field '{key}'",
                    owner.providers_label()
                ),
                Some("use only betas, context_management, thinking and output_config"),
            );
        }
        if let Some(value) = anthropic.get("betas") {
            if string_array(value).is_err() {
                ctx.error(
                    owner.providers_code(".anthropic_betas_invalid"),
                    path,
                    format!(
                        "{}.anthropic.betas must be an array of non-empty strings",
                        owner.providers_label()
                    ),
                    None::<String>,
                );
            }
        }
        for (key, code) in [
            (
                "context_management",
                ".anthropic_context_management_invalid",
            ),
            ("thinking", ".anthropic_thinking_invalid"),
            ("output_config", ".anthropic_output_config_invalid"),
        ] {
            if anthropic.get(key).is_some_and(|value| !value.is_object()) {
                ctx.error(
                    owner.providers_code(code),
                    path,
                    format!(
                        "{}.anthropic.{key} must be an object",
                        owner.providers_label()
                    ),
                    None::<String>,
                );
            }
        }
    }
    if transparent_provider_payloads {
        validate_provider_thinking(providers, path, ctx, owner);
        if let Some(value) = providers.get("vercel_ai_gateway") {
            let Some(vercel) = value.as_object() else {
                ctx.error(
                    owner.code("ai.providers.vercel_ai_gateway_invalid"),
                    path,
                    format!(
                        "{} ai.providers.vercel_ai_gateway must be an object",
                        owner.label
                    ),
                    None::<String>,
                );
                return;
            };
            for key in vercel.keys().filter(|key| key.as_str() != "routing") {
                ctx.error(
                    owner.code("ai.providers.vercel_ai_gateway_key_unknown"),
                    path,
                    format!(
                        "{} ai.providers.vercel_ai_gateway contains unknown field '{key}'",
                        owner.label
                    ),
                    Some("use only routing"),
                );
            }
            if let Some(value) = vercel.get("routing") {
                let Some(routing) = value.as_object() else {
                    ctx.error(
                        owner.code("ai.providers.vercel_ai_gateway.routing_invalid"),
                        path,
                        format!(
                            "{} ai.providers.vercel_ai_gateway.routing must be an object",
                            owner.label
                        ),
                        None::<String>,
                    );
                    return;
                };
                if routing.contains_key("byok") {
                    ctx.error(
                        owner.code("ai.providers.vercel_ai_gateway.routing_key_blocked"),
                        path,
                        format!("{} ai.providers.vercel_ai_gateway.routing cannot configure host-owned field 'byok'", owner.label),
                        None::<String>,
                    );
                }
            }
        }
    }
}

fn validate_openrouter_routing(
    value: &JsonValue,
    path: &str,
    ctx: &mut CheckContext,
    transparent: bool,
    owner: &AiOwner,
) {
    const ROUTING_KEYS: &[&str] = &[
        "allow_fallbacks",
        "require_parameters",
        "data_collection",
        "zdr",
        "enforce_distillable_text",
        "order",
        "only",
        "ignore",
        "quantizations",
        "sort",
        "max_price",
        "preferred_min_throughput",
        "preferred_max_latency",
    ];
    let Some(routing) = value.as_object() else {
        ctx.error(
            owner.providers_code(".openrouter.routing_invalid"),
            path,
            format!(
                "{}.openrouter.routing must be an object",
                owner.providers_label()
            ),
            None::<String>,
        );
        return;
    };
    if transparent {
        return;
    }
    for key in routing
        .keys()
        .filter(|key| !ROUTING_KEYS.contains(&key.as_str()))
    {
        ctx.error(
            owner.providers_code(".openrouter.routing_key_unknown"),
            path,
            format!(
                "{} OpenRouter routing contains unknown field '{key}'",
                owner.label
            ),
            Some(format!("supported fields: {}", ROUTING_KEYS.join(", "))),
        );
    }
}

fn validate_agent_string_array(
    map: &JsonMap,
    key: &'static str,
    path: &str,
    ctx: &mut CheckContext,
) -> Option<Vec<String>> {
    let value = map.get(key)?;
    match string_array(value) {
        Ok(()) => {
            let values: Vec<String> = value
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(JsonValue::as_str)
                .map(str::trim)
                .map(str::to_owned)
                .collect();
            let unique: BTreeSet<&str> = values.iter().map(String::as_str).collect();
            if unique.len() != values.len() {
                ctx.error(
                    format!("agent.{key}_duplicate"),
                    path,
                    format!("Agent {key} must not contain duplicate entries"),
                    Some("remove duplicate entries"),
                );
            }
            Some(values)
        }
        Err(message) => {
            ctx.error(
                format!("agent.{key}_invalid"),
                path,
                message,
                Some("use a list containing only non-empty strings"),
            );
            None
        }
    }
}

/// `phases`: each entry a phase name matched by prefix, or `{ name, skills }`
/// naming its step skills, each in at most one phase. Returns the listed
/// skills, which `validate_phase_skills` checks against the resolved agent.
fn validate_agent_phases(map: &JsonMap, path: &str, ctx: &mut CheckContext) -> Option<Vec<String>> {
    let value = map.get("phases")?;
    let invalid = |ctx: &mut CheckContext| {
        ctx.error(
            "agent.phases_invalid",
            path,
            "Agent phases must be a list of phase names or { name, skills } entries".to_owned(),
            Some("list each phase as a name, or as name plus a non-empty skills list"),
        );
    };
    let Some(entries) = value.as_array() else {
        invalid(ctx);
        return None;
    };
    let mut names = Vec::new();
    let mut listed = Vec::new();
    for entry in entries {
        if let Some(name) = entry.as_str() {
            if name.trim().is_empty() {
                invalid(ctx);
                return None;
            }
            names.push(name.trim().to_owned());
            continue;
        }
        let Some(phase) = entry.as_object() else {
            invalid(ctx);
            return None;
        };
        let name = phase.get("name").and_then(JsonValue::as_str).map(str::trim);
        let phase_skills = phase.get("skills");
        let well_formed = phase.keys().all(|key| key == "name" || key == "skills")
            && name.is_some_and(|name| !name.is_empty())
            && phase_skills.is_some_and(|value| {
                string_array(value).is_ok() && value.as_array().is_some_and(|list| !list.is_empty())
            });
        if !well_formed {
            invalid(ctx);
            return None;
        }
        names.push(name.unwrap_or_default().to_owned());
        listed.extend(
            phase_skills
                .and_then(JsonValue::as_array)
                .into_iter()
                .flatten()
                .filter_map(JsonValue::as_str)
                .map(|skill| skill.trim().to_owned()),
        );
    }
    if names.iter().collect::<BTreeSet<_>>().len() != names.len() {
        ctx.error(
            "agent.phases_duplicate",
            path,
            "Agent phases must not contain duplicate entries".to_owned(),
            Some("remove duplicate entries"),
        );
    }
    if listed.iter().collect::<BTreeSet<_>>().len() != listed.len() {
        ctx.error(
            "agent.phases_skill_duplicate",
            path,
            "Agent phases must not list a skill in more than one phase".to_owned(),
            Some("list each skill under one phase"),
        );
    }
    Some(listed)
}

/// Every skill the agent's phases list is one of the skills it resolves to:
/// each through `from`, a child's `phases` or `skills` replacing its base's.
fn validate_phase_skills(name: &str, chain: &[&RawAgent], path: &str, ctx: &mut CheckContext) {
    let Some(listed) = chain.iter().find_map(|agent| agent.phase_skills.as_deref()) else {
        return;
    };
    let skills = chain
        .iter()
        .find_map(|agent| agent.skills.as_deref())
        .unwrap_or_default();
    let unknown: Vec<&str> = listed
        .iter()
        .map(String::as_str)
        .filter(|skill| !skills.iter().any(|known| known == skill))
        .collect();
    if !unknown.is_empty() {
        ctx.error(
            "agent.phases_skill_unknown",
            path,
            format!(
                "Recipe agent '{name}' phases list skills the agent does not select: {}",
                unknown.join(", ")
            ),
            Some("add the skill to the agent's skills, or remove it from the phase"),
        );
    }
}

const AGENT_MCP_SERVER_KEYS: [&str; 5] = ["include", "exclude", "defer", "eager", "behind"];

fn validate_agent_mcp(map: &JsonMap, path: &str, ctx: &mut CheckContext) -> Option<AgentMcpConfig> {
    let value = map.get("mcp")?;
    let Some(mcp) = value.as_object() else {
        ctx.error(
            "agent.mcp_invalid",
            path,
            "Agent mcp must be an object",
            Some("remove mcp for no access, or declare server policies"),
        );
        return Some(AgentMcpConfig::default());
    };
    let mode = mcp.get("mode").and_then(|value| {
        let mode = parse_tool_mode(value);
        if mode.is_none() {
            ctx.error(
                "agent.mcp_mode_invalid",
                path,
                "Agent mcp.mode must be 'cli', 'tools' or 'codemode'",
                Some("set mcp.mode to cli, tools or codemode"),
            );
        }
        mode
    });
    let empty_servers = JsonMap::new();
    let servers = match mcp.get("servers") {
        Some(JsonValue::Object(servers)) => servers,
        Some(_) => {
            ctx.error(
                "agent.mcp_servers_invalid",
                path,
                "Agent mcp.servers must be an object",
                Some("move server selections under mcp.servers"),
            );
            return Some(AgentMcpConfig {
                mode,
                ..AgentMcpConfig::default()
            });
        }
        None => {
            ctx.error(
                "agent.mcp_servers_invalid",
                path,
                "Agent mcp.servers is required",
                Some("declare server selections under mcp.servers"),
            );
            &empty_servers
        }
    };
    for key in mcp
        .keys()
        .filter(|key| !matches!(key.as_str(), "mode" | "servers"))
    {
        ctx.error(
            "agent.mcp_key_unknown",
            path,
            format!("Unknown Agent mcp field '{key}'"),
            Some("use only mode and servers"),
        );
    }
    let mut parsed = BTreeMap::new();
    for (server_key, value) in servers {
        if server_key.trim().is_empty() {
            ctx.error(
                "agent.mcp_server_invalid",
                path,
                "Agent mcp server ids must be non-empty strings",
                Some("remove the entry or give the server a non-empty identifier"),
            );
            continue;
        }
        let server_id = server_key.as_str();
        let Some(server) = value.as_object() else {
            ctx.error(
                "agent.mcp_invalid",
                path,
                format!("Agent mcp server '{server_id}' must be an object"),
                Some("remove the server for no access, or declare its tool policy"),
            );
            continue;
        };
        reject_unknown_mcp_server_keys(server, server_id, path, ctx);
        let behind = validate_mcp_behind(server, server_id, path, ctx);
        let selectors = McpToolSelectors {
            behind,
            ..validate_tool_selectors(server, mode, SelectorOwner::McpServer(server_id), path, ctx)
        };
        let normalized_server_id = safe_mcp_server_id(server_id);
        if parsed.contains_key(&normalized_server_id) {
            ctx.error(
                "agent.mcp_server_collision",
                path,
                format!(
                    "Agent mcp server '{server_id}' collides with another server after id normalization"
                ),
                Some("use server ids that remain unique after normalization"),
            );
            continue;
        }
        parsed.insert(normalized_server_id, selectors);
    }
    Some(AgentMcpConfig {
        mode,
        servers: parsed,
    })
}

fn parse_tool_mode(value: &JsonValue) -> Option<ToolMode> {
    match value.as_str()? {
        "cli" => Some(ToolMode::Cli),
        "tools" => Some(ToolMode::Tools),
        "codemode" => Some(ToolMode::Codemode),
        _ => None,
    }
}

/// Where a selector set is declared, which names its diagnostics.
#[derive(Debug, Clone, Copy)]
enum SelectorOwner<'a> {
    McpServer(&'a str),
    Tools,
    /// A tool rule for this MCP server in `policies/bindings.yaml`.
    PolicyRule(&'a str),
}

impl SelectorOwner<'_> {
    fn code(self, mcp_code: &'static str) -> &'static str {
        match self {
            Self::McpServer(_) => mcp_code,
            Self::Tools => "agent.tools_invalid",
            Self::PolicyRule(_) => "policies.bindings_selector_invalid",
        }
    }

    fn subject(self) -> String {
        match self {
            Self::McpServer(id) => format!("Agent mcp server '{id}'"),
            Self::Tools => "Agent tools".to_owned(),
            Self::PolicyRule(id) => format!("policies/bindings.yaml mcp.{id} rule"),
        }
    }

    fn field(self, key: &str) -> String {
        match self {
            Self::McpServer(id) | Self::PolicyRule(id) => format!("mcp.{id}.{key}"),
            Self::Tools => format!("tools.{key}"),
        }
    }

    const fn mode_field(self) -> &'static str {
        match self {
            Self::McpServer(_) | Self::PolicyRule(_) => "mcp.mode",
            Self::Tools => "tools.mode",
        }
    }
}

/// `include`, `exclude`, `defer` and `eager`, as an `mcp.servers` entry and the `tools` block take
/// them: unique non-empty names, `*` only in `include` or alone in `defer`/`eager`, and `defer` and
/// `eager` only in a mode that declares tools to the model.
fn validate_tool_selectors(
    object: &JsonMap,
    mode: Option<ToolMode>,
    owner: SelectorOwner<'_>,
    path: &str,
    ctx: &mut CheckContext,
) -> McpToolSelectors {
    let subject = owner.subject();
    let mut selectors = McpToolSelectors::default();
    for key in ["include", "exclude", "defer", "eager"] {
        let Some(value) = object.get(key) else {
            continue;
        };
        if matches!(key, "defer" | "eager") && mode.is_some() && !activation_allowed(key, mode) {
            ctx.error(
                owner.code("agent.mcp_activation_invalid"),
                path,
                format!(
                    "{subject} {key} is not valid when {} is {}",
                    owner.mode_field(),
                    mode_name(mode)
                ),
                Some(activation_help(key, owner.mode_field())),
            );
        }
        if let Err(message) = string_array(value) {
            ctx.error(
                owner.code("agent.mcp_invalid"),
                path,
                format!("{}: {message}", owner.field(key)),
                Some("use a list containing only non-empty tool names"),
            );
            continue;
        }
        let Some(items) = value.as_array() else {
            continue;
        };
        let authored_values = items
            .iter()
            .filter_map(JsonValue::as_str)
            .map(str::trim)
            .collect::<Vec<_>>();
        if authored_values.iter().collect::<BTreeSet<_>>().len() != authored_values.len() {
            ctx.error(
                owner.code("agent.mcp_selector_duplicate"),
                path,
                format!("{subject} {key} must not contain duplicates"),
                Some("remove duplicate selectors"),
            );
        }
        let values = authored_values
            .into_iter()
            .map(str::to_owned)
            .collect::<BTreeSet<_>>();
        let star_allowed = matches!(key, "include" | "defer" | "eager");
        for selector in &values {
            let valid = !selector.is_empty()
                && (selector == "*" && star_allowed || !selector.contains('*'));
            if !valid {
                ctx.error(
                    owner.code("agent.mcp_selector_invalid"),
                    path,
                    format!(
                        "{subject} {key} entry '{selector}' must be {}",
                        if star_allowed {
                            "an exact tool name or '*'"
                        } else {
                            "an exact tool name"
                        }
                    ),
                    None::<String>,
                );
            }
        }
        if matches!(key, "defer" | "eager") && values.contains("*") && items.len() != 1 {
            ctx.error(
                owner.code("agent.mcp_activation_selector_invalid"),
                path,
                format!("{subject} {key} must use '*' by itself"),
                None::<String>,
            );
        }
        match key {
            "include" => selectors.include = Some(values),
            "exclude" => selectors.exclude = Some(values),
            "defer" => selectors.defer = Some(values),
            "eager" => selectors.eager = Some(values),
            _ => unreachable!(),
        }
    }
    selectors
}

fn reject_unknown_mcp_server_keys(
    server: &JsonMap,
    server_id: &str,
    path: &str,
    ctx: &mut CheckContext,
) {
    for key in server
        .keys()
        .filter(|key| !AGENT_MCP_SERVER_KEYS.contains(&key.as_str()))
    {
        ctx.error(
            "agent.mcp_key_unknown",
            path,
            format!("Agent mcp server '{server_id}' contains unknown field '{key}'"),
            Some("use only include, exclude, defer, eager, and behind"),
        );
    }
}

/// `behind` puts a server behind the named tools: a non-empty list of exact tool names, and never
/// with `defer` or `eager`, since the model is not to see the server's tools at all.
fn validate_mcp_behind(
    server: &JsonMap,
    server_id: &str,
    path: &str,
    ctx: &mut CheckContext,
) -> Option<BTreeSet<String>> {
    let value = server.get("behind")?;
    let items = match (string_array(value), value.as_array()) {
        (Ok(()), Some(items)) if !items.is_empty() => items,
        (Err(message), _) => {
            ctx.error(
                "agent.mcp_invalid",
                path,
                format!("mcp.{server_id}.behind: {message}"),
                Some("list the tools that call the server, such as [mail]"),
            );
            return None;
        }
        _ => {
            ctx.error(
                "agent.mcp_invalid",
                path,
                format!("Agent mcp server '{server_id}' behind must name at least one tool"),
                Some("list the tools that call the server, or remove behind"),
            );
            return None;
        }
    };
    let names = items
        .iter()
        .filter_map(JsonValue::as_str)
        .map(str::trim)
        .collect::<Vec<_>>();
    if names.iter().collect::<BTreeSet<_>>().len() != names.len() {
        ctx.error(
            "agent.mcp_selector_duplicate",
            path,
            format!("Agent mcp server '{server_id}' behind must not contain duplicates"),
            Some("remove duplicate tool names"),
        );
    }
    for name in names.iter().filter(|name| name.contains('*')) {
        ctx.error(
            "agent.mcp_selector_invalid",
            path,
            format!(
                "Agent mcp server '{server_id}' behind entry '{name}' must be an exact tool name"
            ),
            None::<String>,
        );
    }
    for key in ["defer", "eager"]
        .into_iter()
        .filter(|key| server.contains_key(*key))
    {
        ctx.error(
            "agent.mcp_behind_activation",
            path,
            format!("Agent mcp server '{server_id}' may not use {key} with behind"),
            Some("a server behind a tool is never declared to the model; remove defer and eager"),
        );
    }
    Some(names.into_iter().map(str::to_owned).collect())
}

/// `resources:` says what the agent's sandbox may use; only `memory` today,
/// as a Kubernetes quantity.
fn validate_agent_resources(map: &JsonMap, path: &str, ctx: &mut CheckContext) {
    let Some(value) = map.get("resources") else {
        return;
    };
    let hint = Some("for example: resources: { memory: 512Mi }");
    let Some(resources) = value.as_object() else {
        ctx.error(
            "agent.resources_invalid",
            path,
            "Agent resources must be a map",
            hint,
        );
        return;
    };
    for key in resources.keys().filter(|key| key.as_str() != "memory") {
        ctx.error(
            "agent.resources_invalid",
            path,
            format!("Agent resources contains unknown field '{key}'"),
            hint,
        );
    }
    if let Some(memory) = resources.get("memory") {
        if !memory.as_str().is_some_and(is_memory_quantity) {
            ctx.error(
                "agent.resources_invalid",
                path,
                "Agent resources.memory must be a quantity such as 512Mi or 1Gi",
                hint,
            );
        }
    }
}

/// A Kubernetes memory quantity in whole units: `512Mi`, `1Gi`, `500M`.
fn is_memory_quantity(text: &str) -> bool {
    ["Ki", "Mi", "Gi", "K", "M", "G"].iter().any(|unit| {
        text.strip_suffix(unit).is_some_and(|digits| {
            !digits.is_empty()
                && !digits.starts_with('0')
                && digits.bytes().all(|b| b.is_ascii_digit())
        })
    })
}

fn validate_agent_preprocess(map: &JsonMap, path: &str, ctx: &mut CheckContext) {
    let Some(value) = map.get("preprocess") else {
        return;
    };
    for message in preprocess_problems(value) {
        ctx.error(
            "agent.preprocess_invalid",
            path,
            format!("Agent {message}"),
            Some("for example: preprocess: conversation_synthesis@1"),
        );
    }
}

/// A `preprocess:` names its builder, alone or with a map of options; which
/// builders exist and what options they read is the runtime's to check, so a
/// new builder needs no checker release.
pub(crate) fn preprocess_problems(value: &JsonValue) -> Vec<String> {
    match value {
        JsonValue::String(_) => vec![],
        JsonValue::Object(map) => {
            let mut problems = vec![];
            if !map.get("builder").is_some_and(JsonValue::is_string) {
                problems.push("preprocess must name its builder".to_owned());
            }
            if map
                .get("options")
                .is_some_and(|options| !options.is_object())
            {
                problems.push("preprocess.options must be a map".to_owned());
            }
            problems
        }
        _ => {
            vec!["preprocess must be a builder name, or a map with builder and options".to_owned()]
        }
    }
}

fn validate_agent_system_instructions(map: &JsonMap, path: &str, ctx: &mut CheckContext) {
    let Some(value) = map.get("system_instructions") else {
        return;
    };
    let Some(system) = value.as_object() else {
        ctx.error(
            "agent.system_instructions_invalid",
            path,
            "Agent system_instructions must be an object",
            None::<String>,
        );
        return;
    };
    for key in system
        .keys()
        .filter(|key| !matches!(key.as_str(), "mode" | "content"))
    {
        ctx.error(
            "agent.system_instructions_key_unknown",
            path,
            format!("Agent system_instructions contains unknown field '{key}'"),
            Some("use only mode and content"),
        );
    }
    match system.get("content") {
        Some(JsonValue::String(_)) => {}
        Some(_) => ctx.error(
            "agent.system_instructions_invalid",
            path,
            "Agent system_instructions.content must be a string",
            None::<String>,
        ),
        None => ctx.error(
            "agent.system_instructions_invalid",
            path,
            "Agent system_instructions must declare content",
            None::<String>,
        ),
    }
    if let Some(mode) = system.get("mode") {
        match mode {
            JsonValue::String(value) if value == "append" || value == "replace" => {}
            JsonValue::String(_) => ctx.error(
                "agent.system_instructions_invalid",
                path,
                "Agent system_instructions.mode must be append or replace",
                None::<String>,
            ),
            _ => ctx.error(
                "agent.system_instructions_invalid",
                path,
                "Agent system_instructions.mode must be a string",
                None::<String>,
            ),
        }
    }
}

fn validate_agent_names(sources: &[RawAgent], ctx: &mut CheckContext) {
    let mut name_counts: HashMap<&str, usize> = HashMap::new();
    for source in sources {
        *name_counts.entry(source.name.as_str()).or_default() += 1;
    }
    for (name, count) in name_counts {
        if count > 1 {
            ctx.error(
                "agent.name_duplicate",
                "agents",
                format!("Recipe agent name '{name}' is declared by multiple files"),
                Some("choose unique agent names"),
            );
        }
    }
}

fn validate_agent_inheritance(name: &str, end: &ChainEnd, agents: &Agents, ctx: &mut CheckContext) {
    let path_of = |agent: &str| match agents.lookup(agent) {
        AgentLookup::Found(found) => found.path.clone(),
        _ => "agents".to_owned(),
    };
    match end {
        ChainEnd::Root => {}
        ChainEnd::TooDeep => ctx.error(
            "agent.from_depth",
            path_of(name),
            format!(
                "Recipe agent '{name}' exceeds the maximum from depth of {MAX_INHERITANCE_DEPTH}"
            ),
            Some("flatten the inheritance chain"),
        ),
        ChainEnd::Cycle => ctx.error(
            "agent.from_cycle",
            path_of(name),
            format!("Recipe agent '{name}' has cyclic from chain"),
            Some("remove the inheritance cycle"),
        ),
        // Reported once, by the agent whose `from` names it.
        ChainEnd::Unknown { child, base } if child == name => agents.warn_unknown(
            path_of(child),
            &format!("Recipe agent '{child}' inherits from"),
            base,
            ctx,
        ),
        ChainEnd::Missing { child, base } if child == name => ctx.error(
            "agent.from_missing",
            path_of(child),
            format!("Recipe agent '{child}' inherits from missing agent '{base}'"),
            Some("update from to reference an existing agent"),
        ),
        ChainEnd::Unknown { .. } | ChainEnd::Missing { .. } => {}
    }
}

fn packaged_skill_names(
    resource_paths: &[String],
    package_roots: &[String],
    ctx: &CheckContext,
) -> BTreeMap<String, Vec<String>> {
    let mut skill_files = BTreeSet::new();
    for resource in resource_paths {
        if ctx.has_file(resource) {
            if resource.ends_with("/SKILL.md") || resource == "SKILL.md" {
                skill_files.insert(resource.clone());
            }
            continue;
        }
        discover_skill_files(resource, ctx, &mut skill_files);
    }
    let mut names = BTreeMap::<String, Vec<String>>::new();
    for path in skill_files {
        let name = skill_frontmatter_name(&path, ctx).unwrap_or_else(|| {
            let parent = Path::new(&path)
                .parent()
                .and_then(Path::to_str)
                .unwrap_or("");
            if parent.is_empty() || package_roots.iter().any(|root| root == parent) {
                return "skill".to_owned();
            }
            Path::new(parent)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("skill")
                .to_owned()
        });
        names.entry(name).or_default().push(path);
    }
    names
}

fn discover_skill_files(resource: &str, ctx: &CheckContext, skill_files: &mut BTreeSet<String>) {
    if !ctx.has_dir(resource) {
        return;
    }
    let direct = format!("{}/SKILL.md", resource.trim_end_matches('/'));
    if ctx.has_file(&direct) {
        skill_files.insert(direct);
        return;
    }
    let prefix = format!("{}/", resource.trim_end_matches('/'));
    let children = ctx
        .directories
        .iter()
        .filter(|path| path.starts_with(&prefix) && !path[prefix.len()..].contains('/'))
        .cloned()
        .collect::<Vec<_>>();
    for child in children {
        discover_skill_files(&child, ctx, skill_files);
    }
}

fn skill_frontmatter_name(path: &str, ctx: &CheckContext) -> Option<String> {
    let content = ctx.content(path)?;
    let normalized = content.replace("\r\n", "\n");
    let rest = normalized.strip_prefix("---\n")?;
    let end = rest
        .find("\n---\n")
        .or_else(|| rest.strip_suffix("\n---").map(str::len))?;
    let frontmatter = &rest[..end];
    let parsed: JsonValue = serde_saphyr::from_str(frontmatter).ok()?;
    obj_string(parsed.as_object()?, "name")
}

fn validate_declared_agent_references(
    agent: &RawAgent,
    agents: &Agents,
    skill_names: &BTreeMap<String, Vec<String>>,
    uninstalled_dependencies: &[String],
    ctx: &mut CheckContext,
) {
    let name = &agent.name;
    let path = &agent.path;
    for skill in agent.skills.as_deref().unwrap_or_default() {
        let matches = skill_names
            .get(skill)
            .map(Vec::as_slice)
            .unwrap_or_default();
        match matches.len() {
            // A dependency missing from the snapshot may ship the skill, and a
            // check without node_modules (CI) must not fail on that.
            0 if !uninstalled_dependencies.is_empty() => ctx.warning(
                "agent.skill_unverified",
                path,
                format!(
                    "Recipe agent '{name}' skill '{skill}' is not in the Recipe and was not checked against dependencies that are not installed: {}",
                    uninstalled_dependencies.join(", ")
                ),
                Some("install dependencies before checking to verify skills from dependency packages"),
            ),
            0 => ctx.error(
                "agent.skill_missing",
                path,
                format!("Recipe agent '{name}' references missing packaged skill '{skill}'"),
                Some("declare the skill under package.json#pi.skills, or in a dependency's pi.skills, or remove the reference"),
            ),
            1 => {}
            count => ctx.error(
                "agent.skill_ambiguous",
                path,
                format!(
                    "Recipe agent '{name}' skill '{skill}' resolves to {count} packaged SKILL.md files: {}",
                    matches.join(", ")
                ),
                Some("give packaged skills unique frontmatter names, across the Recipe and its dependencies"),
            ),
        }
    }
    for subagent in agent.subagents.as_deref().unwrap_or_default() {
        match agents.lookup(subagent) {
            AgentLookup::Found(_) => {}
            AgentLookup::Missing => ctx.error(
                "agent.subagent_missing",
                path,
                format!("Recipe agent '{name}' references missing subagent '{subagent}'"),
                Some("add the agent definition or remove the reference"),
            ),
            AgentLookup::Unknown => agents.warn_unknown(
                path,
                &format!("Recipe agent '{name}' references subagent"),
                subagent,
                ctx,
            ),
        }
    }
}

/// The provider effort an agent's thinking_level contradicts once its `from` chain is merged as
/// Recipes merges it: the nearest agent naming a model replaces its bases, and each provider field
/// is the nearest agent's.
fn resolved_thinking_conflict(chain: &[&RawAgent]) -> Option<String> {
    let end = chain
        .iter()
        .position(|agent| agent.fields.contains(&AgentField::ModelName))
        .map_or(chain.len(), |index| index + 1);
    let chain = &chain[..end];
    let ai = |agent: &&RawAgent| agent.ai.clone();
    chain
        .iter()
        .filter_map(ai)
        .find_map(|ai| ai.get("thinking_level").cloned())?;
    [
        ("anthropic", "output_config", "effort"),
        ("openai", "reasoning", "effort"),
        ("google", "thinking_config", "thinkingLevel"),
        ("google", "thinking_config", "thinkingBudget"),
    ]
    .into_iter()
    .find(|(provider, field, key)| {
        chain
            .iter()
            .filter_map(ai)
            .find_map(|ai| ai.get("providers")?.get(provider)?.get(field).cloned())
            .is_some_and(|object| object.get(key).is_some())
    })
    .map(|(provider, field, key)| format!("{provider}.{field}.{key}"))
}

/// The `mcp` an agent resolves to: its own, else the nearest base's.
fn resolved_agent_mcp(chain: &[&RawAgent]) -> Option<AgentMcpConfig> {
    let agent = chain.iter().find(|agent| agent.mcp.is_some())?;
    let mut merged = agent.mcp.clone()?;
    if merged.mode.is_some() {
        for selection in merged.servers.values_mut() {
            if !activation_allowed("defer", merged.mode) {
                selection.defer = None;
            }
            if !activation_allowed("eager", merged.mode) {
                selection.eager = None;
            }
        }
    }
    (!merged.servers.is_empty() || merged.mode.is_some()).then_some(merged)
}

/// `defer` hides a declared tool behind tool search, so it needs `tools`; `eager` declares a tool
/// directly, which `tools` and `codemode` both do. A resolved mode is never absent: it defaults to cli.
fn activation_allowed(key: &str, mode: Option<ToolMode>) -> bool {
    match key {
        "defer" => mode == Some(ToolMode::Tools),
        _ => matches!(mode, Some(ToolMode::Tools | ToolMode::Codemode)),
    }
}

fn mode_name(mode: Option<ToolMode>) -> &'static str {
    match mode {
        Some(ToolMode::Tools) => "tools",
        Some(ToolMode::Codemode) => "codemode",
        Some(ToolMode::Cli) | None => "cli",
    }
}

fn activation_help(key: &str, mode_field: &str) -> String {
    if key == "defer" {
        format!(
            "defer needs {mode_field} tools; in codemode every tool is already off the model's declarations"
        )
    } else {
        format!("eager needs {mode_field} tools or codemode")
    }
}

fn portable_agent_name(value: &str) -> bool {
    let mut parts = value.split('-');
    let valid_part = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    parts.all(valid_part)
}

/// The tools an agent resolves to: its own, else the nearest base's. `None`
/// when no agent in the chain declares them but a base may be a dependency's agent.
fn resolved_agent_tools(
    chain: &[&RawAgent],
    base_unknown: bool,
    catalog: &[String],
) -> Option<BTreeSet<String>> {
    match chain.iter().find_map(|agent| agent.tools.as_ref()) {
        Some(tools) => Some(selected_tools(tools, catalog)),
        None if base_unknown => None,
        None => Some(BTreeSet::new()),
    }
}

/// Checks an agent's resolved `mcp`. A value that would come from a base in an
/// uninstalled dependency is unknown, and the checks on it wait for that base.
fn validate_resolved_agent_mcp(
    agent: &RawAgent,
    chain: &[&RawAgent],
    base_unknown: bool,
    mcp_tool_policy: Option<&McpToolPolicy>,
    tool_catalog: &[String],
    ctx: &mut CheckContext,
) {
    let Some(mcp) = resolved_agent_mcp(chain) else {
        return;
    };
    let name = &agent.name;
    let path = agent.path.clone();

    let tools = resolved_agent_tools(chain, base_unknown, tool_catalog);
    let servers = if tools.is_some() {
        mcp.servers.iter().collect()
    } else {
        Vec::new()
    };
    let tools = tools.unwrap_or_default();
    for (server_id, selection) in servers {
        for tool in selection
            .behind
            .iter()
            .flatten()
            .filter(|tool| !tools.contains(*tool))
        {
            ctx.error(
                "agent.mcp_behind_tool_undeclared",
                path.clone(),
                format!(
                    "Recipe agent '{name}' puts MCP server '{server_id}' behind tool '{tool}', which it does not declare"
                ),
                Some("add the tool to the agent's tools, or name a tool it declares"),
            );
        }
    }

    for (key, used) in [
        (
            "defer",
            mcp.servers
                .values()
                .any(|selection| selection.defer.is_some()),
        ),
        (
            "eager",
            mcp.servers
                .values()
                .any(|selection| selection.eager.is_some()),
        ),
    ] {
        if used && !activation_allowed(key, mcp.mode) {
            ctx.error(
                "agent.mcp_activation_invalid",
                path.clone(),
                format!(
                    "Recipe agent '{name}' may not use {key} when its resolved mcp.mode is {}",
                    mode_name(mcp.mode)
                ),
                Some(activation_help(key, "mcp.mode")),
            );
        }
    }

    for (server_id, selection) in &mcp.servers {
        let Some(server_policy) = mcp_tool_policy.and_then(|policy| policy.get(server_id)) else {
            ctx.error(
                "agent.mcp_server_undeclared",
                path.clone(),
                format!("Recipe agent '{name}' references undeclared MCP server '{server_id}'"),
                Some("add the server to package.json#pi.mcp.servers or remove it from the agent"),
            );
            continue;
        };
        let Some(include) = &selection.include else {
            continue;
        };
        for tool in include.iter().filter(|tool| tool.as_str() != "*") {
            if mcp_package_policy_allows(server_policy, tool) {
                continue;
            }
            ctx.error(
                "agent.mcp_tool_undeclared",
                path.clone(),
                format!(
                    "Recipe agent '{name}' MCP tool '{server_id}/{tool}' is not included by the package policy"
                ),
                Some("include the tool in the package MCP policy or update the agent"),
            );
        }
    }
    for (server_id, selection) in &mcp.servers {
        for (kind, selectors) in [
            ("defer", selection.defer.as_ref()),
            ("eager", selection.eager.as_ref()),
        ] {
            let Some(selectors) = selectors else {
                continue;
            };
            for tool in selectors.iter().filter(|tool| tool.as_str() != "*") {
                if mcp_package_policy_allows(selection, tool) {
                    continue;
                }
                ctx.error(
                    "agent.mcp_activation_tool_unauthorized",
                    path.clone(),
                    format!(
                        "Recipe agent '{name}' {kind} selector '{server_id}/{tool}' is outside its mcp.servers authorization"
                    ),
                    Some(format!(
                        "authorize the tool under mcp.servers or remove it from {kind}"
                    )),
                );
            }
        }
    }
}

fn validate_mcp_config(value: Option<&JsonValue>, ctx: &mut CheckContext) {
    let Some(value) = value else {
        return;
    };
    match value {
        JsonValue::Object(map) => {
            for key in map
                .keys()
                .filter(|key| !matches!(key.as_str(), "manifests" | "servers"))
            {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!("package.json#pi.mcp contains unknown field '{key}'"),
                    Some("use only manifests and servers"),
                );
            }
            if let Some(manifests) = map.get("manifests") {
                match manifests {
                    JsonValue::Array(items) => {
                        let mut seen = BTreeSet::new();
                        for (index, item) in items.iter().enumerate() {
                            if let Some(path) = string_value(Some(item)) {
                                if !seen.insert(path.clone()) {
                                    ctx.error(
                                        "pi.mcp_invalid",
                                        PACKAGE_JSON,
                                        format!(
                                            "package.json#pi.mcp.manifests contains duplicate entry '{path}'"
                                        ),
                                        Some("remove duplicate MCP manifest declarations"),
                                    );
                                    continue;
                                }
                                validate_mcp_manifest_pattern(&path, ctx);
                            } else {
                                ctx.error(
                                    "pi.mcp_invalid",
                                    PACKAGE_JSON,
                                    format!("package.json#pi.mcp.manifests[{index}] must be a non-empty string"),
                                    Some("remove the entry or provide a relative manifest path"),
                                );
                            }
                        }
                    }
                    _ => ctx.error(
                        "pi.mcp_invalid",
                        PACKAGE_JSON,
                        "package.json#pi.mcp.manifests must be an array of strings",
                        Some("use a list of relative manifest paths"),
                    ),
                }
            }
            validate_mcp_servers(map.get("servers"), ctx);
        }
        _ => ctx.error(
            "pi.mcp_invalid",
            PACKAGE_JSON,
            "package.json#pi.mcp must be an object",
            Some("remove mcp for no access, or use manifests and servers"),
        ),
    }
}

fn validate_mcp_servers(value: Option<&JsonValue>, ctx: &mut CheckContext) {
    let Some(value) = value else {
        return;
    };
    let JsonValue::Array(servers) = value else {
        ctx.error(
            "pi.mcp_invalid",
            PACKAGE_JSON,
            "package.json#pi.mcp.servers must be an array",
            Some("use a list of MCP server declarations"),
        );
        return;
    };
    let mut seen_ids = BTreeSet::new();
    let mut seen_normalized_ids = BTreeSet::new();
    for (index, server) in servers.iter().enumerate() {
        let JsonValue::Object(server) = server else {
            ctx.error(
                "pi.mcp_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.mcp.servers[{index}] must be an object"),
                Some("remove the entry or make it a server declaration"),
            );
            continue;
        };
        for key in server
            .keys()
            .filter(|key| !matches!(key.as_str(), "id" | "required" | "discovery" | "tools"))
        {
            ctx.error(
                "pi.mcp_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.mcp.servers[{index}] contains unknown field '{key}'"),
                Some("use only id, required, discovery, and tools"),
            );
        }
        let server_id = string_value(server.get("id"));
        if server_id.is_none() {
            ctx.error(
                "pi.mcp_invalid",
                PACKAGE_JSON,
                format!("package.json#pi.mcp.servers[{index}].id must be a non-empty string"),
                Some("give the server a non-empty identifier"),
            );
        } else if let Some(server_id) = server_id {
            let normalized = safe_mcp_server_id(&server_id);
            if !seen_ids.insert(server_id.clone()) {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!("package.json#pi.mcp contains duplicate server id '{server_id}'"),
                    Some("remove the duplicate server"),
                );
            }
            if !seen_normalized_ids.insert(normalized) {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!(
                        "package.json#pi.mcp server id '{server_id}' collides after normalization"
                    ),
                    Some("use server ids that remain unique after normalization"),
                );
            }
        }
        if let Some(required) = server.get("required") {
            if !required.is_boolean() {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!("package.json#pi.mcp.servers[{index}].required must be boolean"),
                    Some("remove required or set it to a boolean value"),
                );
            }
        }
        if let Some(discovery) = server.get("discovery") {
            if !matches!(discovery.as_str(), Some("require" | "defer")) {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!(
                        "package.json#pi.mcp.servers[{index}].discovery must be \"require\" or \"defer\""
                    ),
                    Some("remove discovery or set it to \"require\" or \"defer\""),
                );
            }
        }
        if let Some(tools) = server.get("tools") {
            let JsonValue::Object(tools) = tools else {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!("package.json#pi.mcp.servers[{index}].tools must be an object"),
                    Some("remove tools for no access, or declare a tool policy"),
                );
                continue;
            };
            for key in tools
                .keys()
                .filter(|key| !matches!(key.as_str(), "include" | "exclude"))
            {
                ctx.error(
                    "pi.mcp_invalid",
                    PACKAGE_JSON,
                    format!(
                        "package.json#pi.mcp.servers[{index}].tools contains unknown field '{key}'"
                    ),
                    Some("use only include and exclude"),
                );
            }
            for key in ["include", "exclude"] {
                let Some(selectors) = tools.get(key) else {
                    continue;
                };
                validate_json_string_array(
                    selectors,
                    &format!("package.json#pi.mcp.servers[{index}].tools.{key}"),
                    "pi.mcp_invalid",
                    ctx,
                );
                if let Some(selectors) = selectors.as_array() {
                    for selector in selectors
                        .iter()
                        .filter_map(JsonValue::as_str)
                        .map(str::trim)
                    {
                        let valid = if key == "include" {
                            !selector.is_empty() && (selector == "*" || !selector.contains('*'))
                        } else {
                            !selector.is_empty() && !selector.contains('*')
                        };
                        if !valid {
                            ctx.error(
                                "pi.mcp_selector_invalid",
                                PACKAGE_JSON,
                                format!(
                                    "package.json#pi.mcp.servers[{index}].tools.{key} entry '{selector}' must be {}",
                                    if key == "include" {
                                        "an exact tool name or '*'"
                                    } else {
                                        "an exact tool name"
                                    }
                                ),
                                None::<String>,
                            );
                        }
                    }
                }
            }
        }
    }
}

fn mcp_tool_policy(value: Option<&JsonValue>) -> Option<McpToolPolicy> {
    let JsonValue::Object(map) = value? else {
        return None;
    };
    let servers = map.get("servers")?;
    let JsonValue::Array(servers) = servers else {
        return None;
    };

    let mut policy: McpToolPolicy = BTreeMap::new();
    for server in servers {
        let JsonValue::Object(server) = server else {
            continue;
        };
        let Some(id) = string_value(server.get("id")) else {
            continue;
        };
        let tools = server.get("tools").and_then(JsonValue::as_object);
        let include = tools
            .and_then(|tools| tools.get("include"))
            .and_then(json_string_set);
        let exclude = tools.and_then(|tools| tools.get("exclude"));
        policy.insert(
            safe_mcp_server_id(&id),
            McpToolSelectors {
                include,
                exclude: exclude.and_then(json_string_set),
                defer: None,
                eager: None,
                behind: None,
            },
        );
    }
    Some(policy)
}

fn validate_mcp_manifest_pattern(pattern: &str, ctx: &mut CheckContext) {
    if let Err(message) = validate_relative_pattern(pattern) {
        ctx.error(
            "pi.mcp_manifest_invalid",
            PACKAGE_JSON,
            message,
            Some("use manifest paths relative to the recipe directory"),
        );
        return;
    }
    let matches = match_paths(ctx, pattern);
    if matches.is_empty() {
        ctx.error(
            "pi.mcp_manifest_missing",
            PACKAGE_JSON,
            format!("MCP manifest pattern '{pattern}' matched no files"),
            Some("add the manifest file or update package.json#pi.mcp"),
        );
    }
}

fn validate_json_string_array(value: &JsonValue, label: &str, code: &str, ctx: &mut CheckContext) {
    let JsonValue::Array(items) = value else {
        ctx.error(
            code,
            PACKAGE_JSON,
            format!("{label} must be an array of strings"),
            Some("use a list containing only non-empty strings"),
        );
        return;
    };
    let mut seen = BTreeSet::new();
    for (index, item) in items.iter().enumerate() {
        if string_value(Some(item)).is_none() {
            ctx.error(
                code,
                PACKAGE_JSON,
                format!("{label}[{index}] must be a non-empty string"),
                Some("remove the entry or replace it with a non-empty string"),
            );
        } else if let Some(value) = string_value(Some(item)) {
            if !seen.insert(value.clone()) {
                ctx.error(
                    code,
                    PACKAGE_JSON,
                    format!("{label} contains duplicate entry '{value}'"),
                    Some("remove duplicate entries"),
                );
            }
        }
    }
}

fn match_paths(ctx: &CheckContext, pattern: &str) -> Vec<String> {
    let normalized = normalize_slashes(pattern.trim().trim_start_matches("./"));
    if !has_glob(&normalized) {
        return ctx
            .path_exists(&normalized)
            .then_some(normalized)
            .into_iter()
            .collect();
    }

    let mut matches = BTreeSet::new();
    for path in ctx
        .files
        .keys()
        .map(String::as_str)
        .chain(ctx.directories.iter().map(String::as_str))
    {
        if glob_matches(&normalized, path) {
            matches.insert(path.to_owned());
        }
    }
    matches.into_iter().collect()
}

fn glob_matches(pattern: &str, path: &str) -> bool {
    let pattern = normalize_slashes(pattern);
    let path = normalize_slashes(path);
    glob_match_parts(
        &pattern.split('/').collect::<Vec<_>>(),
        &path.split('/').collect::<Vec<_>>(),
    )
}

fn glob_match_parts(pattern: &[&str], path: &[&str]) -> bool {
    if pattern.is_empty() {
        return path.is_empty();
    }
    if pattern[0] == "**" {
        return glob_match_parts(&pattern[1..], path)
            || (!path.is_empty() && glob_match_parts(pattern, &path[1..]));
    }
    if path.is_empty() {
        return false;
    }
    segment_match(pattern[0], path[0]) && glob_match_parts(&pattern[1..], &path[1..])
}

fn segment_match(pattern: &str, text: &str) -> bool {
    let pattern = pattern.as_bytes();
    let text = text.as_bytes();
    let (mut pi, mut ti) = (0, 0);
    let mut star = None;
    let mut match_i = 0;
    while ti < text.len() {
        if pi < pattern.len() && (pattern[pi] == b'?' || pattern[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == b'*' {
            star = Some(pi);
            match_i = ti;
            pi += 1;
        } else if let Some(star_i) = star {
            pi = star_i + 1;
            match_i += 1;
            ti = match_i;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == b'*' {
        pi += 1;
    }
    pi == pattern.len()
}

fn validate_relative_pattern(pattern: &str) -> Result<(), String> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err("resource pattern must be non-empty".to_owned());
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return Err(format!("resource pattern '{pattern}' must be relative"));
    }
    if path.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) || trimmed
        .split(['/', '\\'])
        .any(|segment| segment == ".." || segment.is_empty())
    {
        return Err(format!(
            "resource pattern '{pattern}' escapes the recipe directory"
        ));
    }
    Ok(())
}

/// The strings in `value` when it is an array of unique non-empty strings.
fn unique_names(value: &JsonValue) -> Option<BTreeSet<&str>> {
    let mut seen = BTreeSet::new();
    value
        .as_array()?
        .iter()
        .all(|value| {
            value
                .as_str()
                .is_some_and(|value| !value.trim().is_empty() && seen.insert(value))
        })
        .then_some(seen)
}

fn string_value(value: Option<&JsonValue>) -> Option<String> {
    match value {
        Some(JsonValue::String(value)) if !value.trim().is_empty() => Some(value.trim().to_owned()),
        _ => None,
    }
}

fn has_dependency_lockfile(ctx: &CheckContext) -> bool {
    ctx.path_exists(PNPM_LOCKFILE)
}

fn has_non_empty_object(value: Option<&JsonValue>) -> bool {
    matches!(value, Some(JsonValue::Object(map)) if !map.is_empty())
}

fn obj_string(map: &JsonMap, key: &str) -> Option<String> {
    match map.get(key) {
        Some(JsonValue::String(value)) if !value.trim().is_empty() => Some(value.trim().to_owned()),
        _ => None,
    }
}

fn string_array(value: &JsonValue) -> Result<(), String> {
    let Some(items) = value.as_array() else {
        return Err("field must be an array of strings".to_owned());
    };
    for (index, item) in items.iter().enumerate() {
        if !matches!(item, JsonValue::String(value) if !value.trim().is_empty()) {
            return Err(format!("item {index} must be a non-empty string"));
        }
    }
    Ok(())
}

fn valid_model_spec(value: &str) -> bool {
    let Some((provider, model)) = value.split_once('/') else {
        return false;
    };
    !provider.is_empty()
        && !model.is_empty()
        && !provider.chars().any(|ch| ch.is_whitespace() || ch == ':')
}

fn json_string_set(value: &JsonValue) -> Option<BTreeSet<String>> {
    let items = value.as_array()?;
    Some(
        items
            .iter()
            .filter_map(|item| string_value(Some(item)))
            .collect(),
    )
}

fn mcp_package_policy_allows(policy: &McpToolSelectors, tool: &str) -> bool {
    let included = match &policy.include {
        Some(include) => include.contains("*") || include.contains(tool),
        None => false,
    };
    included
        && !policy
            .exclude
            .as_ref()
            .is_some_and(|exclude| exclude.contains(tool))
}

fn safe_mcp_server_id(value: &str) -> String {
    spec::mcp_server_id(value)
}

fn has_glob(value: &str) -> bool {
    value.chars().any(|ch| matches!(ch, '*' | '?'))
}

fn is_yaml_path(path: &str) -> bool {
    matches!(extension(path), Some("yaml" | "yml"))
}

fn is_loadable_extension_file(ctx: &CheckContext, path: &str) -> bool {
    ctx.has_file(path)
        && matches!(
            extension(path),
            Some("ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs")
        )
}

fn resolve_extension_entry(ctx: &CheckContext, path: &str) -> Vec<String> {
    if is_loadable_extension_file(ctx, path) {
        return vec![path.to_owned()];
    }
    if !ctx.has_dir(path) {
        return Vec::new();
    }

    if let Some(index) = extension_index(ctx, path) {
        return vec![index];
    }

    let prefix = format!("{path}/");
    let mut entries = BTreeSet::new();
    for file in ctx.files.keys() {
        let Some(relative) = file.strip_prefix(&prefix) else {
            continue;
        };
        if !relative.contains('/') && is_loadable_extension_file(ctx, file) {
            entries.insert(file.clone());
            continue;
        }
        let Some((child, remainder)) = relative.split_once('/') else {
            continue;
        };
        if !remainder.contains('/')
            && remainder.starts_with("index.")
            && is_loadable_extension_file(ctx, file)
            && extension_index(ctx, &format!("{path}/{child}")).as_deref() == Some(file.as_str())
        {
            entries.insert(file.clone());
        }
    }
    entries.into_iter().collect()
}

fn extension_index(ctx: &CheckContext, directory: &str) -> Option<String> {
    ["ts", "tsx", "js", "jsx", "mjs", "cjs"]
        .into_iter()
        .map(|extension| format!("{directory}/index.{extension}"))
        .find(|path| ctx.has_file(path))
}

fn extension(path: &str) -> Option<&str> {
    let name = path.rsplit('/').next()?;
    let (stem, extension) = name.rsplit_once('.')?;
    (!stem.is_empty()).then_some(extension)
}

fn normalize_slashes(value: &str) -> String {
    value.replace('\\', "/")
}

fn normalize_relative(path: &str) -> String {
    let mut normalized = normalize_slashes(path.trim());
    while let Some(stripped) = normalized.strip_prefix("./") {
        normalized = stripped.to_owned();
    }
    normalized.trim_matches('/').to_owned()
}

fn ancestor_dirs(path: &str) -> Vec<String> {
    let mut ancestors = Vec::new();
    for (index, ch) in path.char_indices() {
        if ch == '/' {
            ancestors.push(path[..index].to_owned());
        }
    }
    ancestors
}

/// Best-effort extraction of "line N column M" from a parser error message.
fn span_from_message(message: &str) -> Option<Span> {
    fn number_after<'a>(message: &'a str, keyword: &str) -> Option<(usize, &'a str)> {
        let start = message.find(keyword)? + keyword.len();
        let rest = message[start..].trim_start();
        let digits_len = rest.chars().take_while(char::is_ascii_digit).count();
        if digits_len == 0 {
            return None;
        }
        let value = rest[..digits_len].parse().ok()?;
        Some((value, &rest[digits_len..]))
    }

    let (line, rest) = number_after(message, "line")?;
    let column = number_after(rest, "column").map(|(value, _)| value)?;
    Some(Span { line, column })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    #[derive(Deserialize)]
    struct ConformanceFixture {
        name: String,
        valid: bool,
        files: BTreeMap<String, String>,
    }

    #[test]
    fn shared_format_conformance_fixtures() {
        let fixtures: Vec<ConformanceFixture> = serde_json::from_str(include_str!(
            "../../../test/fixtures/format-conformance.json"
        ))
        .expect("shared conformance fixtures must parse");
        for fixture in fixtures {
            let input = RecipeFiles {
                files: fixture
                    .files
                    .into_iter()
                    .map(|(path, content)| RecipeFile::new(path, content))
                    .collect(),
                directories: Vec::new(),
            };
            let report = check_recipe_files(&input);
            assert_eq!(
                report.valid, fixture.valid,
                "{}: {:?}",
                fixture.name, report.diagnostics
            );
        }
    }

    fn recipe_files(files: &[(&str, &str)]) -> RecipeFiles {
        RecipeFiles {
            files: files
                .iter()
                .map(|(path, content)| RecipeFile::new(*path, *content))
                .collect(),
            directories: Vec::new(),
        }
    }

    fn selector_recipe(
        package_tools: JsonValue,
        agent_mcp: &str,
        include_bash: bool,
    ) -> RecipeFiles {
        let package = json!({
            "name": "mcp-selector-test",
            "version": "0.1.0",
            "pi": {
                "agents": ["agents/*.yaml"],
                "mcp": {
                    "servers": [{
                        "id": "salesforce",
                        "tools": package_tools
                    }]
                }
            }
        });
        let bash = if include_bash { "  - bash\n" } else { "" };
        let agent = format!(
            concat!(
                "name: agent\n",
                "description: Test agent\n",
                "model:\n",
                "  name: test/provider-model\n",
                "  thinking_level: low\n",
                "tools:\n",
                "  - read\n",
                "{}",
                "mcp:\n",
                "{}",
                "skills: []\n",
                "subagents: []\n",
                "system_instructions:\n",
                "  mode: append\n",
                "  content: Test instructions\n",
            ),
            bash, agent_mcp
        );
        recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/agent.yaml", &agent),
        ])
    }

    fn connector_recipe(agent_tools: &[&str]) -> RecipeFiles {
        let package = json!({
            "name": "connector-test",
            "version": "0.1.0",
            "dependencies": {
                "@introspection-ai/recipe-channel-slack": "0.1.0"
            },
            "pi": {
                "agents": ["agents/*.yaml"],
                "channels": [{
                    "provider": "slack"
                }]
            }
        });
        let tools = agent_tools
            .iter()
            .map(|tool| format!("  - {tool}\n"))
            .collect::<String>();
        let agent = format!(
            concat!(
                "name: agent\n",
                "model:\n",
                "  name: test/provider-model\n",
                "tools:\n",
                "{}",
            ),
            tools
        );
        recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            ("agents/agent.yaml", &agent),
        ])
    }

    fn documents_recipe(documents: JsonValue, dependencies: JsonValue) -> RecipeFiles {
        let package = json!({
            "name": "documents-test",
            "version": "0.1.0",
            "dependencies": dependencies,
            "pi": { "agents": ["agents/*.yaml"], "documents": documents }
        });
        recipe_files(&[
            (
                "package.json",
                &serde_json::to_string(&package).expect("serialize package"),
            ),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\ntools: [documents]\n",
            ),
        ])
    }

    fn documents_dependencies() -> JsonValue {
        json!({
            "@introspection-ai/recipe-documents-docx": "0.1.0",
            "@introspection-ai/recipe-documents-pdf": "0.1.0"
        })
    }

    fn documents_invalid(report: &Report) -> bool {
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "pi.documents_invalid")
    }

    #[test]
    fn accepts_document_format_declarations() {
        let report = check_recipe_files(&documents_recipe(
            json!([
                { "format": "docx", "commands": ["read", "propose_edits"], "profile": "legal-redlining-en-US" },
                { "format": "pdf", "profile": "./profiles/brief-reading-en-us" }
            ]),
            documents_dependencies(),
        ));
        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn companion_document_format_may_be_omitted_or_a_peer() {
        let omitted = check_recipe_files(&documents_recipe(
            json!([{ "format": "docx" }, { "format": "pdf" }]),
            json!({}),
        ));
        assert!(omitted.valid, "{:?}", omitted.diagnostics);

        let peer = |version: JsonValue| {
            let mut files = documents_recipe(json!([{ "format": "docx" }]), json!({}));
            let package_file = files
                .files
                .iter_mut()
                .find(|file| file.path == PACKAGE_JSON)
                .expect("package.json");
            let mut package: JsonValue =
                serde_json::from_str(package_file.content.as_deref().expect("package content"))
                    .expect("parse package");
            package["peerDependencies"] =
                json!({ "@introspection-ai/recipe-documents-docx": version });
            package_file.content = Some(serde_json::to_string(&package).expect("serialize"));
            check_recipe_files(&files)
        };
        let provided = peer(json!(">=0.3.0"));
        assert!(
            provided.valid && provided.diagnostics.is_empty(),
            "{:?}",
            provided.diagnostics
        );
        let versionless = peer(json!(""));
        assert_eq!(
            codes(&versionless),
            [("package.peer_version_missing", Severity::Error)]
        );

        let listed_without_version = check_recipe_files(&documents_recipe(
            json!([{ "format": "docx" }]),
            json!({ "@introspection-ai/recipe-documents-docx": "" }),
        ));
        assert!(documents_invalid(&listed_without_version));
    }

    #[test]
    fn document_format_without_a_companion_requires_its_package() {
        let report = check_recipe_files(&documents_recipe(json!([{ "format": "odt" }]), json!({})));
        assert!(
            report.diagnostics.iter().any(|diagnostic| {
                diagnostic.code == "pi.documents_invalid"
                    && diagnostic.message.contains("recipe-documents-odt")
            }),
            "{:?}",
            report.diagnostics
        );
    }

    /// The checker's companion packages are the `@introspection-ai/recipe-*`
    /// keys of `optionalDependencies` in the Recipes package.json. A release
    /// also stamps the MCP client's platform binaries there; they aren't
    /// companions.
    #[test]
    fn companion_packages_match_the_recipes_package() {
        let manifest: JsonValue = serde_json::from_str(include_str!("../../../package.json"))
            .expect("Recipes package.json must parse");
        let declared: BTreeSet<&str> = manifest["optionalDependencies"]
            .as_object()
            .expect("optionalDependencies must be an object")
            .keys()
            .map(String::as_str)
            .filter(|name| name.starts_with("@introspection-ai/recipe-"))
            .collect();
        assert_eq!(
            declared,
            COMPANION_PACKAGES.into_iter().collect::<BTreeSet<_>>()
        );
    }

    #[test]
    fn document_declaration_shape() {
        for (documents, valid) in [
            (json!([{ "format": "docx" }]), true),
            (json!([{ "format": "docx", "commands": [] }]), true),
            (json!({ "format": "docx" }), false),
            (json!(["word"]), false),
            (json!([{ "format": "" }]), false),
            (json!([{ "format": "docx" }, { "format": "docx" }]), false),
            (json!([{ "format": "docx", "provider": "word" }]), false),
            (
                json!([{ "format": "docx", "commands": ["read", "read"] }]),
                false,
            ),
            (json!([{ "format": "docx", "commands": "read" }]), false),
            (
                json!([{ "format": "docx", "commands": ["redline"] }]),
                false,
            ),
            (
                json!([{ "format": "docx", "profile": "legal-redlining-en-US" }]),
                true,
            ),
            (
                json!([{ "format": "docx", "profile": "./profiles/house-style-en-gb" }]),
                true,
            ),
            (
                json!([{ "format": "docx", "profile": "profiles/house-style-en-gb/SKILL.md" }]),
                true,
            ),
            (
                json!([{ "format": "docx", "profile": "legal-redlining" }]),
                true,
            ),
            (
                json!([{ "format": "docx", "profile": "../profile.ts" }]),
                false,
            ),
            (
                json!([{ "format": "docx", "profile": "/abs/profile.ts" }]),
                false,
            ),
            (
                json!([{ "format": "docx", "profile": "C:\\profiles\\house" }]),
                false,
            ),
            (
                json!([{ "format": "docx", "profile": "profiles/../../outside" }]),
                false,
            ),
            (json!([{ "format": "docx", "profile": "" }]), false),
            (json!([{ "format": "docx", "profile": 3 }]), false),
        ] {
            let report = check_recipe_files(&documents_recipe(
                documents.clone(),
                documents_dependencies(),
            ));
            assert_eq!(
                !documents_invalid(&report),
                valid,
                "{documents}: {:?}",
                report.diagnostics
            );
        }
    }

    fn productivity_recipe(productivity: JsonValue, dependencies: JsonValue) -> RecipeFiles {
        let package = json!({
            "name": "productivity-test",
            "version": "0.1.0",
            "dependencies": dependencies,
            "pi": { "agents": ["agents/*.yaml"], "productivity": productivity }
        });
        recipe_files(&[
            (
                "package.json",
                &serde_json::to_string(&package).expect("serialize package"),
            ),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\ntools: [mail, calendar]\n",
            ),
        ])
    }

    fn productivity_invalid(report: &Report) -> bool {
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "pi.productivity_invalid")
    }

    #[test]
    fn productivity_declaration_shape() {
        let pinned = json!({ "@introspection-ai/recipe-productivity-acme": "0.1.0" });
        for (productivity, valid) in [
            (json!([{ "provider": "acme" }]), true),
            (
                json!([{ "provider": "acme", "tools": { "mail": ["search", "read", "draft"], "calendar": [], "drive": ["search"] } }]),
                true,
            ),
            (json!({ "provider": "acme" }), false),
            (json!(["acme"]), false),
            (json!([{ "provider": "" }]), false),
            (
                json!([{ "provider": "acme" }, { "provider": "acme" }]),
                false,
            ),
            (json!([{ "provider": "acme", "commands": ["read"] }]), false),
            (json!([{ "provider": "acme", "tools": ["mail"] }]), false),
            (
                json!([{ "provider": "acme", "tools": { "chat": ["read"] } }]),
                false,
            ),
            (
                json!([{ "provider": "acme", "tools": { "mail": "send" } }]),
                false,
            ),
            (
                json!([{ "provider": "acme", "tools": { "mail": ["send", "send"] } }]),
                false,
            ),
            (
                json!([{ "provider": "acme", "tools": { "mail": ["forward"] } }]),
                false,
            ),
            (
                json!([{ "provider": "acme", "tools": { "drive": ["share"] } }]),
                false,
            ),
        ] {
            let report =
                check_recipe_files(&productivity_recipe(productivity.clone(), pinned.clone()));
            assert_eq!(
                !productivity_invalid(&report),
                valid,
                "{productivity}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn productivity_refuses_a_second_provider() {
        let report = check_recipe_files(&productivity_recipe(
            json!([{ "provider": "acme" }, { "provider": "other" }]),
            json!({
                "@introspection-ai/recipe-productivity-acme": "0.1.0",
                "@introspection-ai/recipe-productivity-other": "0.1.0"
            }),
        ));
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "pi.productivity_invalid"
                && diagnostic.message.contains("more than one provider")
        }));
    }

    #[test]
    fn productivity_provider_without_a_companion_requires_its_package() {
        let report = check_recipe_files(&productivity_recipe(
            json!([{ "provider": "acme" }]),
            json!({}),
        ));
        assert!(
            report.diagnostics.iter().any(|diagnostic| {
                diagnostic.code == "pi.productivity_invalid"
                    && diagnostic.message.contains("recipe-productivity-acme")
            }),
            "{:?}",
            report.diagnostics
        );
    }

    /// A Recipe whose `pi` carries `key: value`, with an optional provider file.
    fn provider_recipe(key: &str, value: JsonValue, dependencies: JsonValue) -> RecipeFiles {
        let package = json!({
            "name": "provider-test",
            "version": "0.1.0",
            "dependencies": dependencies,
            "pi": { "agents": ["agents/*.yaml"], key: value }
        });
        let package = serde_json::to_string(&package).expect("serialize package");
        recipe_files(&[
            ("package.json", package.as_str()),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ])
    }

    fn invalid_with(report: &Report, code: &str, text: &str) -> bool {
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == code && diagnostic.message.contains(text))
    }

    #[test]
    fn search_declarations_take_first_party_ids_or_a_source() {
        let ok = check_recipe_files(&provider_recipe(
            "search",
            json!([
                { "provider": "brave" },
                { "provider": "beta", "package": "@acme/search" }
            ]),
            json!({ "@acme/search": "1.0.0" }),
        ));
        assert!(
            !ok.diagnostics
                .iter()
                .any(|d| d.code == "pi.search_invalid" || d.code == "pi.unknown_key"),
            "{:?}",
            ok.diagnostics
        );
        for (declarations, text) in [
            (json!([{ "provider": "acme" }]), "not first-party"),
            (
                json!([{ "provider": "brave" }, { "provider": "brave" }]),
                "more than once",
            ),
            (
                json!([{ "provider": "acme", "package": "@acme/search" }]),
                "@acme/search",
            ),
            (
                json!([{ "provider": "acme", "module": "./x.ts" }]),
                "unknown field 'module'",
            ),
            (
                json!([{ "provider": "brave", "extra": true }]),
                "unknown field",
            ),
        ] {
            let report = check_recipe_files(&provider_recipe("search", declarations, json!({})));
            assert!(
                invalid_with(&report, "pi.search_invalid", text),
                "{text}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn issues_declarations_take_first_party_ids_with_their_options() {
        let ok = check_recipe_files(&provider_recipe(
            "issues",
            json!([
                { "provider": "linear", "options": { "team": "ENG", "server": "linear-mcp" } },
                { "provider": "jira", "options": { "project": "OPS", "issueType": "Task" } },
                { "provider": "introspection", "enabled": false },
                { "provider": "acme", "package": "@acme/issues", "options": { "queue": "ops", "urgent": true } }
            ]),
            json!({ "@acme/issues": "1.0.0" }),
        ));
        assert!(
            !ok.diagnostics
                .iter()
                .any(|d| d.code == "pi.issues_invalid" || d.code == "pi.unknown_key"),
            "{:?}",
            ok.diagnostics
        );
        for (declarations, text) in [
            (json!([{ "provider": "acme" }]), "not first-party"),
            (
                json!([{ "provider": "linear", "team": "ENG" }]),
                "unknown field 'team'",
            ),
            (
                json!([{ "provider": "linear", "options": { "project": "OPS" } }]),
                "takes no option 'project'",
            ),
            (
                json!([{ "provider": "jira", "options": { "project": "" } }]),
                "options.project must be a non-empty string",
            ),
            (
                json!([{ "provider": "introspection", "options": { "x": "y" } }]),
                "takes no option 'x'",
            ),
            (
                json!([{ "provider": "linear", "options": ["ENG"] }]),
                "options must be an object",
            ),
            (
                json!([{ "provider": "acme", "package": "@acme/issues", "options": { "nested": {} } }]),
                "options.nested must be a non-empty string",
            ),
            (
                json!([{ "provider": "linear", "enabled": false }]),
                "applies only to the fallback",
            ),
            (
                json!([{ "provider": "introspection", "enabled": "no" }]),
                "must be a boolean",
            ),
            (
                json!([{ "provider": "linear" }, { "provider": "linear" }]),
                "more than once",
            ),
        ] {
            let report = check_recipe_files(&provider_recipe("issues", declarations, json!({})));
            assert!(
                invalid_with(&report, "pi.issues_invalid", text),
                "{text}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn signature_declarations_take_one_provider_with_its_options() {
        let ok = check_recipe_files(&provider_recipe(
            "signature",
            json!([{ "provider": "docusign", "options": { "server": "docusign-demo", "account": "acme" } }]),
            json!({}),
        ));
        assert!(
            !ok.diagnostics
                .iter()
                .any(|d| d.code == "pi.signature_invalid" || d.code == "pi.unknown_key"),
            "{:?}",
            ok.diagnostics
        );
        for (declarations, text) in [
            (json!([{ "provider": "acme" }]), "not first-party"),
            (
                json!([{ "provider": "docusign", "options": { "team": "x" } }]),
                "takes no option 'team'",
            ),
            (
                json!([{ "provider": "docusign", "enabled": false }]),
                "unknown field 'enabled'",
            ),
            (
                json!([{ "provider": "docusign" }, { "provider": "acme", "package": "@acme/sign" }]),
                "takes at most 1",
            ),
        ] {
            let report = check_recipe_files(&provider_recipe("signature", declarations, json!({})));
            assert!(
                invalid_with(&report, "pi.signature_invalid", text),
                "{text}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn productivity_declarations_accept_a_package_source() {
        let ok = check_recipe_files(&provider_recipe(
            "productivity",
            json!([{ "provider": "acme-mail", "package": "@acme/mail" }]),
            json!({ "@acme/mail": "1.0.0" }),
        ));
        assert!(
            !ok.diagnostics
                .iter()
                .any(|d| d.code == "pi.productivity_invalid"),
            "{:?}",
            ok.diagnostics
        );
        let missing = check_recipe_files(&provider_recipe(
            "productivity",
            json!([{ "provider": "acme-mail", "package": "@acme/mail" }]),
            json!({}),
        ));
        assert!(
            invalid_with(&missing, "pi.productivity_invalid", "@acme/mail"),
            "{:?}",
            missing.diagnostics
        );
        let mut peer_only = provider_recipe(
            "productivity",
            json!([{ "provider": "acme-mail", "package": "@acme/mail" }]),
            json!({}),
        );
        let package_file = peer_only
            .files
            .iter_mut()
            .find(|file| file.path == PACKAGE_JSON)
            .expect("package.json");
        let mut package: JsonValue =
            serde_json::from_str(package_file.content.as_deref().expect("content")).expect("parse");
        package["peerDependencies"] = json!({ "@acme/mail": ">=1.0.0" });
        package_file.content = Some(serde_json::to_string(&package).expect("serialize"));
        let peer_only = check_recipe_files(&peer_only);
        assert!(
            invalid_with(
                &peer_only,
                "pi.productivity_invalid",
                "package.json#dependencies"
            ),
            "{:?}",
            peer_only.diagnostics
        );
    }

    /// `connector_recipe` with its package.json changed by `edit`.
    fn edited_connector_recipe(edit: impl FnOnce(&mut JsonValue)) -> RecipeFiles {
        let mut files = connector_recipe(&["slack_origin"]);
        let package_file = files
            .files
            .iter_mut()
            .find(|file| file.path == PACKAGE_JSON)
            .expect("package.json");
        let mut package: JsonValue =
            serde_json::from_str(package_file.content.as_deref().expect("package content"))
                .expect("parse package");
        edit(&mut package);
        package_file.content = Some(serde_json::to_string_pretty(&package).expect("serialize"));
        files
    }

    fn channels_invalid_naming(report: &Report, package: &str) -> bool {
        report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "pi.channels_invalid" && diagnostic.message.contains(package)
        })
    }

    #[test]
    fn channel_package_may_be_a_peer_and_only_a_companion_may_be_omitted() {
        let omitted = check_recipe_files(&edited_connector_recipe(|package| {
            package
                .as_object_mut()
                .expect("package object")
                .remove("dependencies");
        }));
        assert!(omitted.valid, "{:?}", omitted.diagnostics);

        let as_peer = |provider: &str| {
            let provider = provider.to_owned();
            check_recipe_files(&edited_connector_recipe(move |package| {
                package
                    .as_object_mut()
                    .expect("package object")
                    .remove("dependencies");
                package["peerDependencies"] =
                    json!({ format!("@introspection-ai/recipe-channel-{provider}"): ">=0.1.0" });
                package["pi"]["channels"] = json!([{ "provider": provider }]);
            }))
        };
        let slack = as_peer("slack");
        assert!(slack.diagnostics.is_empty(), "{:?}", slack.diagnostics);
        let teams = as_peer("teams");
        assert!(teams.valid, "{:?}", teams.diagnostics);
        assert_eq!(
            codes(&teams),
            [("package.peer_not_provided_by_default", Severity::Warning)]
        );
    }

    /// The checker's host imports are Recipes and the keys of Recipes'
    /// `peerDependencies`.
    #[test]
    fn host_peer_packages_match_the_recipes_package() {
        let manifest: JsonValue = serde_json::from_str(include_str!("../../../package.json"))
            .expect("Recipes package.json must parse");
        let mut declared: BTreeSet<&str> = manifest["peerDependencies"]
            .as_object()
            .expect("peerDependencies must be an object")
            .keys()
            .map(String::as_str)
            // A host may leave an optional peer out, so a Recipe can't count on it.
            .filter(|name| manifest["peerDependenciesMeta"][name]["optional"] != json!(true))
            .collect();
        declared.insert(manifest["name"].as_str().expect("name"));
        assert_eq!(
            declared,
            HOST_PEER_PACKAGES.into_iter().collect::<BTreeSet<_>>()
        );
    }

    #[test]
    fn channel_without_a_companion_requires_its_dependency() {
        let report = check_recipe_files(&edited_connector_recipe(|package| {
            package
                .as_object_mut()
                .expect("package object")
                .remove("dependencies");
            package["pi"]["channels"] = json!([{ "provider": "teams" }]);
        }));

        assert!(!report.valid);
        assert!(
            channels_invalid_naming(&report, "recipe-channel-teams"),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn connector_dependency_needs_a_version_when_listed() {
        for invalid_version in [JsonValue::Null, json!("")] {
            let report = check_recipe_files(&edited_connector_recipe(|package| {
                package["dependencies"]["@introspection-ai/recipe-channel-slack"] = invalid_version;
            }));
            assert!(
                channels_invalid_naming(&report, "recipe-channel-slack"),
                "{:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn accepts_generic_connector_declarations() {
        let report =
            check_recipe_files(&connector_recipe(&["slack_origin", "slack_custom_report"]));

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn connector_command_allowlist_shape() {
        for (commands, valid) in [
            (json!(["read", "reply"]), true),
            (json!([]), true),
            (json!(["read", "read"]), false),
            (json!([""]), false),
            (json!("read"), false),
            (json!([42]), false),
        ] {
            let mut files = connector_recipe(&["channels"]);
            let package_file = files
                .files
                .iter_mut()
                .find(|file| file.path == PACKAGE_JSON)
                .unwrap();
            let mut package: JsonValue =
                serde_json::from_str(package_file.content.as_deref().unwrap()).unwrap();
            package["pi"]["channels"][0]["commands"] = commands;
            package_file.content = Some(serde_json::to_string(&package).unwrap());
            let report = check_recipe_files(&files);
            assert_eq!(
                !report
                    .diagnostics
                    .iter()
                    .any(|d| d.code == "pi.channels_invalid"),
                valid
            );
        }
    }

    #[test]
    fn connector_required_reply_shape() {
        for value in [
            json!(true),
            json!(false),
            json!("true"),
            json!(1),
            JsonValue::Null,
        ] {
            let mut files = connector_recipe(&["channels"]);
            let package_file = files
                .files
                .iter_mut()
                .find(|file| file.path == PACKAGE_JSON)
                .unwrap();
            let mut package: JsonValue =
                serde_json::from_str(package_file.content.as_deref().unwrap()).unwrap();
            package["pi"]["channels"][0]["requireReply"] = value.clone();
            package_file.content = Some(serde_json::to_string(&package).unwrap());
            let report = check_recipe_files(&files);
            assert_eq!(
                !report
                    .diagnostics
                    .iter()
                    .any(|d| d.code == "pi.channels_invalid"),
                value.is_boolean()
            );
        }
    }

    #[test]
    fn browser_declaration_shape() {
        for (browser, valid) in [
            (json!({}), true),
            (
                json!({ "commands": ["observe", "act", "run"], "allowedDomains": ["app.example.com", "*.shop.test"], "profile": "optional" }),
                true,
            ),
            (json!({ "commands": [] }), true),
            (json!([]), false),
            (json!({ "commands": ["observe", "observe"] }), false),
            (json!({ "commands": ["teleport"] }), false),
            (json!({ "allowedDomains": [""] }), false),
            (
                json!({ "allowedDomains": [" APP.example.com", "*.Shop.TEST."] }),
                true,
            ),
            (
                json!({ "allowedDomains": ["app.example.com", "APP.example.com"] }),
                false,
            ),
            (
                json!({ "allowedDomains": ["https://app.example.com"] }),
                false,
            ),
            (json!({ "allowedDomains": ["app.example.com:443"] }), false),
            (json!({ "allowedDomains": ["*"] }), false),
            (json!({ "allowedDomains": [] }), false),
            (json!({ "profile": "sometimes" }), false),
            (json!({ "profile": "required" }), false),
            (json!({ "recording": "full" }), true),
            (json!({ "recording": "masked" }), true),
            (json!({ "recording": "video" }), false),
            (json!({ "backend": "sidecar" }), false),
            (
                json!({ "resources": { "requests": { "cpu": "2", "memory": "6Gi" } } }),
                true,
            ),
            (
                json!({ "resources": { "requests": { "cpu": "2500m" } } }),
                true,
            ),
            (json!({ "resources": {} }), false),
            (json!({ "resources": { "requests": {} } }), false),
            (
                json!({ "resources": { "requests": { "cpu": "lots" } } }),
                false,
            ),
            (
                json!({ "resources": { "requests": { "storage": "10Gi" } } }),
                false,
            ),
            (
                json!({ "resources": { "requests": { "cpu": "2" }, "limits": { "cpu": "2" } } }),
                false,
            ),
        ] {
            let mut files = connector_recipe(&["browser"]);
            let package_file = files
                .files
                .iter_mut()
                .find(|file| file.path == PACKAGE_JSON)
                .unwrap();
            let mut package: JsonValue =
                serde_json::from_str(package_file.content.as_deref().unwrap()).unwrap();
            package["pi"]["browser"] = browser.clone();
            package_file.content = Some(serde_json::to_string(&package).unwrap());
            let report = check_recipe_files(&files);
            let flagged = report
                .diagnostics
                .iter()
                .any(|d| d.code == "pi.browser_invalid");
            assert_eq!(!flagged, valid, "{browser}");
            assert!(!report
                .diagnostics
                .iter()
                .any(|d| d.code == "pi.unknown_key"));
        }
    }

    fn outputs_recipe(outputs: &JsonValue) -> RecipeFiles {
        let mut files = connector_recipe(&["browser"]);
        let package_file = files
            .files
            .iter_mut()
            .find(|file| file.path == PACKAGE_JSON)
            .unwrap();
        let mut package: JsonValue =
            serde_json::from_str(package_file.content.as_deref().unwrap()).unwrap();
        package["pi"]["browser"] = json!({});
        package["pi"]["outputs"] = outputs.clone();
        package_file.content = Some(package.to_string());
        files
    }

    // The loader reads the same cases in test/output-rules.test.ts.
    #[test]
    fn outputs_config_matches_the_loader() {
        let cases: JsonValue =
            serde_json::from_str(include_str!("../../../test/fixtures/output-rules.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let report = check_recipe_files(&outputs_recipe(&case["outputs"]));
            let flagged = report
                .diagnostics
                .iter()
                .any(|d| d.code == "pi.outputs_invalid");
            assert_eq!(!flagged, case["valid"].as_bool().unwrap(), "{case}");
            assert!(!report
                .diagnostics
                .iter()
                .any(|d| d.code == "pi.unknown_key"));
        }
    }

    #[test]
    fn outputs_rule_names_a_defined_agent() {
        let flagged = |agent: &str| {
            check_recipe_files(&outputs_recipe(
                &json!({ "rules": [{ "agent": agent, "ignore": true }] }),
            ))
            .diagnostics
            .iter()
            .any(|d| d.code == "pi.outputs_agent_unknown")
        };
        assert!(!flagged("agent"));
        assert!(flagged("reviewer"));
    }

    #[test]
    fn agent_decision_model() {
        let codes_for = |browser: JsonValue, decision: &str| {
            let mut files = connector_recipe(&["browser"]);
            for file in &mut files.files {
                let content = file.content.take().unwrap();
                file.content = Some(match file.path.as_str() {
                    PACKAGE_JSON => {
                        let mut package: JsonValue = serde_json::from_str(&content).unwrap();
                        if !browser.is_null() {
                            package["pi"]["browser"] = browser.clone();
                        }
                        package.to_string()
                    }
                    "agents/agent.yaml" => content.replace(
                        "model:\n  name: test/provider-model\n",
                        &format!("ai:\n  model: test/provider-model\n{decision}"),
                    ),
                    _ => content,
                });
            }
            check_recipe_files(&files)
                .diagnostics
                .into_iter()
                .map(|diagnostic| diagnostic.code)
                .filter(|code| code.contains("decision") || code.contains("run_unavailable"))
                .collect::<Vec<_>>()
        };
        let jev = "  decision:\n    model: typesafe/jev-latest\n    fallbacks: [openrouter/typesafe/jev-1.14]\n";
        assert!(codes_for(json!({}), jev).is_empty());
        assert!(codes_for(json!({ "commands": ["observe", "run"] }), jev).is_empty());
        assert!(codes_for(json!({}), "").is_empty());
        assert_eq!(
            codes_for(json!({ "commands": ["run"] }), ""),
            ["pi.browser_run_unavailable"]
        );
        for browser in [JsonValue::Null, json!({ "commands": ["observe"] })] {
            assert_eq!(codes_for(browser, jev), ["agent.ai.decision_unused"]);
        }
        for decision in [
            "  decision: typesafe/jev-latest\n",
            "  decision: {}\n",
            "  decision: { model: jev-latest }\n",
            "  decision: { model: typesafe/jev-latest, fallbacks: [jev] }\n",
            "  decision: { model: typesafe/jev-latest, confidence: 1 }\n",
        ] {
            assert_eq!(
                codes_for(json!({}), decision),
                ["agent.ai.decision_invalid"],
                "{decision}"
            );
        }
        assert!(!judge_ai_errors(&json!({
            "model": "openai/gpt-5",
            "decision": { "model": "typesafe/jev-latest" }
        }))
        .is_empty());
    }

    #[test]
    fn connector_rejects_global_tool_configuration() {
        let mut files = connector_recipe(&["slack_origin"]);
        let package_file = files
            .files
            .iter_mut()
            .find(|file| file.path == PACKAGE_JSON)
            .expect("package.json");
        let mut package: JsonValue =
            serde_json::from_str(package_file.content.as_deref().expect("package content"))
                .expect("parse package");
        package["pi"]["channels"][0]["tools"] = json!({ "include": ["origin"] });
        package_file.content = Some(serde_json::to_string_pretty(&package).expect("serialize"));

        let report = check_recipe_files(&files);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "pi.channels_invalid"
                && diagnostic.message.contains("unknown field 'tools'")
        }));
    }

    fn tools_recipe(pi: JsonValue, tools: &str) -> RecipeFiles {
        let mut package = json!({
            "name": "tools-test",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        if let (Some(target), Some(extra)) = (package["pi"].as_object_mut(), pi.as_object()) {
            target.extend(extra.clone());
        }
        let agent = format!("name: agent\nmodel:\n  name: test/provider-model\n{tools}");
        recipe_files(&[
            (
                "package.json",
                &serde_json::to_string(&package).expect("package"),
            ),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            ("agents/agent.yaml", &agent),
        ])
    }

    fn tools_diagnostics(pi: JsonValue, tools: &str) -> Vec<Diagnostic> {
        check_recipe_files(&tools_recipe(pi, tools))
            .diagnostics
            .into_iter()
            .filter(|d| d.code == "agent.tools_invalid" || d.code == "agent.key_unknown")
            .collect()
    }

    #[test]
    fn tools_accepts_the_list_shorthand_and_the_selector_mapping() {
        for tools in [
            "tools: [read, issues]\n",
            "tools:\n  include: [read, issues]\n",
            "tools:\n  mode: tools\n  include: [read, issues]\n  defer: [issues]\n",
            "tools:\n  mode: codemode\n  include: [read, issues]\n  eager: [issues]\n",
            "tools:\n  include: [read, issues, bash]\n  exclude: [bash]\n  defer: ['*']\n",
            "tools:\n  mode: cli\n  include: [bash, issues]\n",
            "tools:\n  mode: cli\n  include: ['*']\n",
        ] {
            let diagnostics = tools_diagnostics(json!({}), tools);
            assert!(diagnostics.is_empty(), "{tools}: {diagnostics:?}");
        }
    }

    #[test]
    fn tools_star_selects_builtins_and_declared_first_party_tools() {
        let productivity = json!({ "productivity": [{ "provider": "acme" }] });
        let star = "tools:\n  include: ['*']\n  defer: [mail, calendar]\n";
        assert!(tools_diagnostics(productivity.clone(), star).is_empty());
        let undeclared = tools_diagnostics(json!({}), star);
        assert!(
            undeclared
                .iter()
                .any(|d| d.message.contains("does not select: calendar, mail")),
            "{undeclared:?}"
        );

        let limited = json!({ "productivity": [{ "provider": "acme", "tools": { "mail": [], "calendar": ["list"] } }] });
        let only_calendar = tools_diagnostics(limited, star);
        assert!(
            only_calendar
                .iter()
                .any(|d| d.message.contains("does not select: mail")
                    && !d.message.contains("calendar")),
            "{only_calendar:?}"
        );

        let partial =
            json!({ "productivity": [{ "provider": "acme", "tools": { "mail": ["search"] } }] });
        let all = "tools:\n  include: ['*']\n  defer: [mail, calendar, drive]\n";
        let omitted = tools_diagnostics(partial, all);
        assert!(omitted.is_empty(), "{omitted:?}");

        let behind = check_recipe_files(&tools_recipe(
            json!({ "mcp": { "servers": [{ "id": "docs", "url": "https://example.test/mcp", "tools": { "include": ["*"] } }] } }),
            "tools:\n  include: ['*']\nmcp:\n  servers:\n    docs:\n      include: ['*']\n      behind: [read]\n",
        ));
        assert!(
            !behind
                .diagnostics
                .iter()
                .any(|d| d.code == "agent.mcp_behind_tool_undeclared"),
            "{:?}",
            behind.diagnostics
        );
    }

    #[test]
    fn tools_star_selects_issues_when_a_provider_remains() {
        let star = "tools:\n  include: ['*']\n  defer: [issues]\n";
        for issues in [
            json!([]),
            json!([{ "provider": "linear", "enabled": false }]),
        ] {
            let diagnostics = tools_diagnostics(json!({ "issues": issues }), star);
            assert!(diagnostics.is_empty(), "{issues}: {diagnostics:?}");
        }
        let none = tools_diagnostics(
            json!({ "issues": [{ "provider": "introspection", "enabled": false }] }),
            star,
        );
        assert!(
            none.iter()
                .any(|d| d.message.contains("does not select: issues")),
            "{none:?}"
        );
    }

    #[test]
    fn tools_exclude_removes_a_selected_tool() {
        let diagnostics = tools_diagnostics(
            json!({ "issues": [{ "provider": "acme" }] }),
            "tools:\n  include: ['*']\n  exclude: [issues]\n  defer: [issues]\n",
        );
        assert!(
            diagnostics
                .iter()
                .any(|d| d.message.contains("does not select: issues")),
            "{diagnostics:?}"
        );
    }

    #[test]
    fn tools_rejects_invalid_mappings() {
        for (tools, text) in [
            (
                "tools:\n  mode: codemode\n  include: [issues]\n  defer: [issues]\n",
                "defer is not valid when tools.mode is codemode",
            ),
            (
                "tools:\n  mode: cli\n  include: [issues]\n  eager: [issues]\n",
                "eager is not valid when tools.mode is cli",
            ),
            (
                "tools:\n  mode: cli\n  include: [read]\n",
                "tools.mode cli runs the tools command from bash; select bash",
            ),
            (
                "tools:\n  include: [read]\n  defer: [read]\n",
                "not first-party tools: read",
            ),
            (
                "tools:\n  include: [read]\n  eager: [issues]\n",
                "does not select: issues",
            ),
            (
                "tools:\n  include: [read]\n  expose: all\n",
                "unknown field 'expose'",
            ),
            (
                "tools:\n  include: [read]\n  exclude: ['*']\n",
                "entry '*' must be an exact tool name",
            ),
            (
                "tools:\n  include: [issues]\n  defer: ['*', issues]\n",
                "must use '*' by itself",
            ),
            (
                "tools:\n  mode: direct\n",
                "must be 'tools', 'codemode' or 'cli'",
            ),
        ] {
            let diagnostics = tools_diagnostics(json!({}), tools);
            assert!(
                diagnostics
                    .iter()
                    .any(|d| d.code == "agent.tools_invalid" && d.message.contains(text)),
                "{text}: {diagnostics:?}"
            );
        }
    }

    #[test]
    fn platform_is_an_unknown_agent_field() {
        let diagnostics = tools_diagnostics(json!({}), "platform:\n  mode: codemode\n");
        assert!(
            diagnostics
                .iter()
                .any(|d| d.code == "agent.key_unknown"
                    && d.message.contains("unknown field 'platform'")),
            "{diagnostics:?}"
        );
    }

    #[test]
    fn accepts_package_and_agent_mcp_include_exclude_selectors() {
        let input = selector_recipe(
            json!({
                "include": ["*"],
                "exclude": ["delete_org"]
            }),
            concat!(
                "  mode: cli\n",
                "  servers:\n",
                "    salesforce:\n",
                "      include:\n",
                "        - '*'\n",
                "      exclude:\n",
                "        - export_all\n",
            ),
            true,
        );

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn accepts_structured_tools_mode_with_authorized_activation() {
        let input = selector_recipe(
            json!({ "include": ["search_profiles", "get_profile"] }),
            concat!(
                "  mode: tools\n",
                "  servers:\n",
                "    salesforce:\n",
                "      include:\n",
                "        - search_profiles\n",
                "        - get_profile\n",
                "      defer:\n",
                "        - '*'\n",
                "      eager:\n",
                "        - search_profiles\n",
            ),
            true,
        );

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn rejects_invalid_structured_mcp_mode_and_unknown_keys() {
        let input = selector_recipe(
            json!({ "include": ["search_profiles"] }),
            concat!(
                "  mode: deferred\n",
                "  servers:\n",
                "    salesforce:\n",
                "      include:\n",
                "        - search_profiles\n",
                "  initial_tools:\n",
                "    salesforce: search_profiles\n",
            ),
            true,
        );

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        for code in ["agent.mcp_mode_invalid", "agent.mcp_key_unknown"] {
            assert!(
                report
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.code == code),
                "missing {code}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn rejects_activation_outside_agent_authorization() {
        let input = selector_recipe(
            json!({ "include": ["search_profiles", "delete_profile"] }),
            concat!(
                "  mode: tools\n",
                "  servers:\n",
                "    salesforce:\n",
                "      include:\n",
                "        - search_profiles\n",
                "      eager:\n",
                "        - delete_profile\n",
            ),
            true,
        );

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "agent.mcp_activation_tool_unauthorized"
                && diagnostic.message.contains("salesforce/delete_profile")
        }));
    }

    #[test]
    fn accepts_independent_mcp_modes_across_visible_agent_tree() {
        let package = json!({
            "name": "mcp-mode-conflict",
            "version": "0.1.0",
            "pi": {
                "agents": ["agents/*.yaml"],
                "mcp": {
                    "servers": [{
                        "id": "salesforce",
                        "tools": { "include": ["search_profiles"] }
                    }]
                }
            }
        });
        let root = concat!(
            "name: root\n",
            "model:\n",
            "  name: test/provider-model\n",
            "tools: []\n",
            "mcp:\n",
            "  mode: tools\n",
            "  servers:\n",
            "    salesforce:\n",
            "      include:\n",
            "        - search_profiles\n",
            "subagents:\n",
            "  - child\n",
            "system_instructions:\n",
            "  content: Root instructions\n",
        );
        let child = concat!(
            "name: child\n",
            "model:\n",
            "  name: test/provider-model\n",
            "tools: []\n",
            "mcp:\n",
            "  mode: cli\n",
            "  servers:\n",
            "    salesforce:\n",
            "      include:\n",
            "        - search_profiles\n",
            "subagents: []\n",
            "system_instructions:\n",
            "  content: Child instructions\n",
        );
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/root.yaml", root),
            ("agents/child.yaml", child),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    fn codemode_agent(servers: &str) -> String {
        format!(
            "name: root\nmodel:\n  name: test/provider-model\ntools: []\nmcp:\n  mode: codemode\n  servers:\n{servers}subagents: []\nsystem_instructions:\n  content: Root instructions\n"
        )
    }

    fn codemode_report(servers: &str) -> Report {
        let package = json!({
            "name": "mcp-codemode",
            "version": "0.1.0",
            "pi": {
                "agents": ["agents/*.yaml"],
                "mcp": {
                    "servers": [{
                        "id": "salesforce",
                        "tools": { "include": ["search_profiles", "get_profile"] }
                    }]
                }
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/root.yaml", &codemode_agent(servers)),
        ]);
        check_recipe_files(&input)
    }

    #[test]
    fn accepts_codemode_with_eager_tools() {
        let report = codemode_report(concat!(
            "    salesforce:\n",
            "      include: [\"*\"]\n",
            "      eager: [search_profiles]\n",
        ));

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn rejects_defer_in_codemode() {
        let report = codemode_report(concat!(
            "    salesforce:\n",
            "      include: [\"*\"]\n",
            "      defer: [\"*\"]\n",
        ));

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| diagnostic.code
            == "agent.mcp_activation_invalid"
            && diagnostic.message.contains("codemode")));
    }

    fn behind_report(mode: &str, server: &str) -> Report {
        let agent = codemode_agent(&format!(
            "    salesforce:\n      include: [\"*\"]\n{server}"
        ))
        .replace("tools: []", "tools: [crm]")
        .replace("mode: codemode", &format!("mode: {mode}"));
        let package = json!({
            "name": "mcp-behind",
            "version": "0.1.0",
            "pi": {
                "agents": ["agents/*.yaml"],
                "mcp": {
                    "servers": [{
                        "id": "salesforce",
                        "tools": { "include": ["search_profiles", "get_profile"] }
                    }]
                }
            }
        });
        check_recipe_files(&recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/root.yaml", &agent),
        ]))
    }

    fn has_code(report: &Report, code: &str) -> bool {
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == code)
    }

    #[test]
    fn accepts_behind_naming_a_declared_tool_in_every_mode() {
        for mode in ["cli", "tools", "codemode"] {
            let report = behind_report(mode, "      behind: [crm]\n");
            assert!(report.valid, "{mode}: {:?}", report.diagnostics);
        }
    }

    #[test]
    fn rejects_behind_naming_an_undeclared_tool() {
        let report = behind_report("cli", "      behind: [mail]\n");
        assert!(!report.valid);
        assert!(has_code(&report, "agent.mcp_behind_tool_undeclared"));
    }

    #[test]
    fn rejects_malformed_behind() {
        for (server, code) in [
            ("      behind: []\n", "agent.mcp_invalid"),
            ("      behind: crm\n", "agent.mcp_invalid"),
            ("      behind: [\"*\"]\n", "agent.mcp_selector_invalid"),
            ("      behind: [crm, crm]\n", "agent.mcp_selector_duplicate"),
            (
                "      behind: [crm]\n      eager: [search_profiles]\n",
                "agent.mcp_behind_activation",
            ),
        ] {
            let report = behind_report("codemode", server);
            assert!(!report.valid, "{server}");
            assert!(
                has_code(&report, code),
                "{server}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn rejects_agent_exact_selector_excluded_by_package_policy() {
        let input = selector_recipe(
            json!({
                "include": ["*"],
                "exclude": ["delete_org"]
            }),
            "  mode: cli\n  servers:\n    salesforce:\n      include:\n        - delete_org\n",
            true,
        );

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "agent.mcp_tool_undeclared"
                && diagnostic.message.contains("salesforce/delete_org")
        }));
    }

    #[test]
    fn rejects_agent_server_without_package_policy_or_include() {
        let input = selector_recipe(
            json!({ "include": ["*"] }),
            "  mode: cli\n  servers:\n    ghost: {}\n",
            true,
        );

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "agent.mcp_server_undeclared" && diagnostic.message.contains("ghost")
        }));
    }

    #[test]
    fn rejects_duplicate_mcp_manifest_declarations() {
        let package = json!({
            "name": "duplicate-manifests",
            "pi": {
                "mcp": {
                    "manifests": ["mcp.json", "mcp.json"]
                }
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("mcp.json", "{}"),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "pi.mcp_invalid"
                && diagnostic.message.contains("duplicate entry 'mcp.json'")
        }));
    }

    #[test]
    fn checks_mcp_server_discovery() {
        let check = |discovery: &str| {
            let package = json!({
                "name": "discovery",
                "pi": {
                    "mcp": {
                        "servers": [
                            { "id": "contacts", "required": true, "discovery": discovery }
                        ]
                    }
                }
            });
            let input = recipe_files(&[(
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            )]);
            check_recipe_files(&input)
                .diagnostics
                .into_iter()
                .any(|diagnostic| {
                    diagnostic.code == "pi.mcp_invalid" && diagnostic.message.contains("discovery")
                })
        };

        assert!(!check("defer"));
        assert!(!check("require"));
        assert!(check("later"));
    }

    #[test]
    fn rejects_malformed_agent_mcp_selectors() {
        let input = selector_recipe(
            json!({ "include": ["*"] }),
            "  mode: cli\n  servers:\n    salesforce:\n      include:\n        - search_*\n",
            true,
        );

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.mcp_selector_invalid"));
    }

    #[test]
    fn rejects_non_object_agent_mcp_blocks() {
        let package = json!({
            "name": "invalid-agent-mcp-shape",
            "description": "Test",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let agent = concat!(
            "name: agent\n",
            "description: Test agent\n",
            "model:\n",
            "  name: test/provider-model\n",
            "  thinking_level: low\n",
            "tools: []\n",
            "mcp: []\n",
            "system_instructions:\n",
            "  content: Test instructions\n",
        );
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/agent.yaml", agent),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.mcp_invalid"));
    }

    #[test]
    fn missing_agent_mcp_includes_are_silent_and_fail_closed() {
        let input = selector_recipe(
            json!({}),
            "  mode: cli\n  servers:\n    salesforce: {}\n",
            true,
        );

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(!report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "pi.mcp_include_missing"));
        assert!(!report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.mcp_include_missing"));

        let empty_agent_mcp = selector_recipe(
            json!({ "include": ["*"] }),
            "  mode: cli\n  servers: {}\n",
            true,
        );
        let empty_report = check_recipe_files(&empty_agent_mcp);
        assert!(empty_report.valid, "{:?}", empty_report.diagnostics);
        assert!(!empty_report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.mcp_empty"));
    }

    #[test]
    fn minimal_agent_requires_only_name_and_model_without_diagnostics() {
        let package = json!({
            "name": "agent-defaults",
            "description": "Test",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);

        let unnamed = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/agent.yaml", "model:\n  name: test/provider-model\n"),
        ]);
        let unnamed_report = check_recipe_files(&unnamed);
        assert!(unnamed_report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.name_missing"));

        let non_string = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: 7\nmodel:\n  name: test/provider-model\n",
            ),
        ]);
        let non_string_report = check_recipe_files(&non_string);
        assert!(non_string_report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.name_invalid"));
    }

    #[test]
    fn rejects_session_generated_tool_names() {
        let package = json!({
            "name": "reserved-tools",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\ntools: [agent]\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "agent.tools_reserved" && diagnostic.message.contains("agent")
        }));
    }

    #[test]
    fn accepts_extension_owned_tool_search() {
        let package = json!({
            "name": "extension-search",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\ntools: [tool_search]\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn checks_an_agents_resources_memory() {
        let package = json!({
            "name": "agent-resources",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let manifest = serde_json::to_string_pretty(&package).expect("serialize package");
        let check = |agent: &str| {
            check_recipe_files(&recipe_files(&[
                ("package.json", &manifest),
                ("agents/agent.yaml", agent),
            ]))
        };
        let report =
            check("name: agent\nai:\n  model: openai/gpt-5\nresources:\n  memory: 512Mi\n");
        assert!(report.valid, "{:?}", report.diagnostics);
        for agent in [
            "name: agent\nresources: 512Mi\n",
            "name: agent\nresources:\n  memory: 512\n",
            "name: agent\nresources:\n  cpu: 2\n",
        ] {
            let report = check(agent);
            assert!(
                report
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.code == "agent.resources_invalid"),
                "{agent}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn checks_an_agents_preprocess_names_a_builder() {
        let package = json!({
            "name": "agent-preprocess",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let manifest = serde_json::to_string_pretty(&package).expect("serialize package");
        let check = |agent: &str| {
            check_recipe_files(&recipe_files(&[
                ("package.json", &manifest),
                ("agents/agent.yaml", agent),
            ]))
        };

        for agent in [
            "name: agent\nai:\n  model: openai/gpt-5\npreprocess: conversation_synthesis@1\n",
            "name: agent\nai:\n  model: openai/gpt-5\npreprocess:\n  builder: trajectory_llm_classify@1\n  options: { head: 200 }\n",
        ] {
            let report = check(agent);
            assert!(report.valid, "{agent}: {:?}", report.diagnostics);
        }
        for agent in [
            "name: agent\npreprocess: [conversation_synthesis@1]\n",
            "name: agent\npreprocess:\n  options: {}\n",
            "name: agent\npreprocess:\n  builder: trajectory_llm_judge@1\n  options: 3\n",
        ] {
            let report = check(agent);
            assert!(
                report
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.code == "agent.preprocess_invalid"),
                "{agent}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn accepts_ai_and_session_and_rejects_unsafe_ai_options() {
        let package = json!({
            "name": "agent-ai-session",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let manifest = serde_json::to_string_pretty(&package).expect("serialize package");
        let valid = recipe_files(&[
            ("package.json", &manifest),
            (
                "agents/agent.yaml",
                "name: agent\nai:\n  model: openai/gpt-5\n  thinking_level: high\n  options:\n    max_tokens: 4096\nsession:\n  steering_mode: one-at-a-time\n  follow_up_mode: all\n  tool_execution: parallel\n  retry:\n    max_retries: 3\n",
            ),
        ]);
        let report = check_recipe_files(&valid);
        assert!(report.valid, "{:?}", report.diagnostics);

        let unshipped_runtime_alias = recipe_files(&[
            ("package.json", &manifest),
            (
                "agents/agent.yaml",
                "name: agent\nai:\n  model: openai/gpt-5\nruntime:\n  tool_execution: parallel\n",
            ),
        ]);
        let report = check_recipe_files(&unshipped_runtime_alias);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.key_unknown"));

        let future_openrouter_routing = recipe_files(&[
            ("package.json", &manifest),
            (
                "agents/agent.yaml",
                "name: agent\nai:\n  model: openrouter/anthropic/claude-sonnet-4\n  providers:\n    openrouter:\n      routing:\n        future_router_policy:\n          mode: strict\n",
            ),
        ]);
        let report = check_recipe_files(&future_openrouter_routing);
        assert!(report.valid, "{:?}", report.diagnostics);

        let unsafe_options = recipe_files(&[
            ("package.json", &manifest),
            (
                "agents/agent.yaml",
                "name: agent\nai:\n  model: openai/gpt-5\n  options:\n    api_key: secret\n",
            ),
        ]);
        let report = check_recipe_files(&unsafe_options);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.ai.options_key_blocked"));

        let fallbacks = recipe_files(&[
            ("package.json", &manifest),
            (
                "agents/agent.yaml",
                "name: agent\nai:\n  model: openai/gpt-6-luna\n  fallbacks: [openai-codex/gpt-6-luna, anthropic/claude-sonnet-5-5]\n",
            ),
        ]);
        let report = check_recipe_files(&fallbacks);
        assert!(report.valid, "{:?}", report.diagnostics);

        for (fallbacks, code) in [
            ("anthropic/claude-sonnet-5-5", "agent.ai.fallbacks_invalid"),
            (
                "[anthropic/claude-sonnet-5-5, 3]",
                "agent.ai.fallbacks_invalid",
            ),
            ("[claude-sonnet-5-5]", "agent.ai.fallback_invalid"),
        ] {
            let agent =
                format!("name: agent\nai:\n  model: openai/gpt-6-luna\n  fallbacks: {fallbacks}\n");
            let invalid =
                recipe_files(&[("package.json", &manifest), ("agents/agent.yaml", &agent)]);
            let report = check_recipe_files(&invalid);
            assert!(
                report
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.code == code),
                "{fallbacks}: {:?}",
                report.diagnostics
            );
        }
    }

    fn session_codes(agent_tail: &str) -> Vec<(String, Severity)> {
        let agent = format!("name: agent\n{agent_tail}");
        check_recipe_files(&recipe_files(&[
            ("package.json", r#"{"name":"cache","pi":{}}"#),
            ("agents/agent.yaml", &agent),
        ]))
        .diagnostics
        .into_iter()
        .map(|diagnostic| (diagnostic.code, diagnostic.severity))
        .collect()
    }

    #[test]
    fn checks_session_cache() {
        let ai = "ai:\n  model: openai/gpt-5\n";
        for retention in ["none", "short", "long"] {
            let tail =
                format!("{ai}session:\n  cache:\n    retention: {retention}\n    warming: idle\n");
            assert_eq!(session_codes(&tail), [], "{retention}");
        }
        for (session, code) in [
            ("  cache: long\n", "agent.session.cache_invalid"),
            ("  cache:\n    ttl: 60\n", "agent.session.cache_key_unknown"),
            (
                "  cache:\n    retention: forever\n",
                "agent.session.cache.retention_invalid",
            ),
            (
                "  cache:\n    warming: always\n",
                "agent.session.cache.warming_invalid",
            ),
        ] {
            let tail = format!("{ai}session:\n{session}");
            assert_eq!(
                session_codes(&tail),
                [(code.to_owned(), Severity::Error)],
                "{session}"
            );
        }
        assert_eq!(
            session_codes(&format!(
                "{ai}session:\n  compaction:\n    on_idle:\n      min_context_tokens: 1\n"
            )),
            [(
                "agent.session.compaction_key_unknown".to_owned(),
                Severity::Error
            )]
        );
    }

    #[test]
    fn checks_session_max_concurrency() {
        let codes = |limit: &str| {
            session_codes(&format!(
                "ai:\n  model: openai/gpt-5\nsession:\n  max_concurrency: {limit}\n"
            ))
        };
        for limit in ["1", "32"] {
            assert_eq!(codes(limit), [], "{limit}");
        }
        for limit in ["0", "33", "2.5", "many"] {
            assert_eq!(
                codes(limit),
                [(
                    "agent.session.max_concurrency_invalid".to_owned(),
                    Severity::Error
                )],
                "{limit}"
            );
        }
    }

    #[test]
    fn model_cache_retention_is_deprecated_for_session_cache() {
        let options = "ai:\n  model: openai/gpt-5\n  options:\n    cache_retention: long\n";
        assert_eq!(
            session_codes(options),
            [(
                "agent.ai.options.cache_retention_deprecated".to_owned(),
                Severity::Warning
            )]
        );
        assert_eq!(
            session_codes("model:\n  name: openai/gpt-5\n  cache_retention: long\n")
                .into_iter()
                .filter(|(code, _)| code.contains("cache_retention"))
                .collect::<Vec<_>>(),
            [(
                "agent.model.cache_retention_deprecated".to_owned(),
                Severity::Warning
            )]
        );
        assert_eq!(
            session_codes(&format!(
                "{options}session:\n  cache:\n    retention: short\n"
            )),
            [(
                "agent.session.cache.retention_conflict".to_owned(),
                Severity::Error
            )]
        );
    }

    #[test]
    fn checks_session_compaction_model_overrides_and_instructions() {
        let package = json!({ "name": "compaction", "pi": {} });
        let manifest = serde_json::to_string_pretty(&package).expect("serialize package");
        let agent = |compaction: &str| {
            recipe_files(&[
                ("package.json", &manifest),
                (
                    "agents/agent.yaml",
                    &format!(
                        "name: agent\nai:\n  model: openai/gpt-5\nsession:\n  compaction:\n{compaction}"
                    ),
                ),
            ])
        };
        let report = check_recipe_files(&agent(
            "    reserve_tokens: 16384\n    model_overrides:\n      openai/gpt-5:\n        reserve_tokens: 65536\n      openrouter/anthropic/Claude-Sonnet-4:\n        keep_recent_tokens: 0\n    instructions: Keep every open decision.\n",
        ));
        assert!(report.valid, "{:?}", report.diagnostics);

        for (compaction, code) in [
            (
                "    model_overrides: []\n",
                "agent.session.compaction.model_overrides_invalid",
            ),
            (
                "    model_overrides:\n      gpt-5:\n        reserve_tokens: 1\n",
                "agent.session.compaction.model_overrides_invalid",
            ),
            (
                "    model_overrides:\n      openai/gpt-5:\n        enabled: false\n",
                "agent.session.compaction.model_overrides_invalid",
            ),
            (
                "    model_overrides:\n      openai/gpt-5: {}\n",
                "agent.session.compaction.model_overrides_invalid",
            ),
            (
                "    model_overrides:\n      openai/gpt-5:\n        reserve_tokens: -1\n",
                "agent.session.compaction.model_overrides_invalid",
            ),
            (
                "    model_overrides:\n      openai/gpt-5:\n        keep_recent_tokens: 1.5\n",
                "agent.session.compaction.model_overrides_invalid",
            ),
            (
                "    instructions: \"  \"\n",
                "agent.session.compaction.instructions_invalid",
            ),
            (
                "    instructions: 3\n",
                "agent.session.compaction.instructions_invalid",
            ),
            (
                "    summary_model: openai/gpt-5\n",
                "agent.session.compaction_key_unknown",
            ),
        ] {
            let report = check_recipe_files(&agent(compaction));
            assert!(
                report
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.code == code),
                "{compaction}: {:?}",
                report.diagnostics
            );
        }
    }

    #[test]
    fn accepts_empty_pi_with_conventional_agents() {
        let package = json!({ "name": "minimal", "pi": {} });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn checks_agent_brand() {
        let manifest = serde_json::to_string_pretty(&json!({ "name": "branded", "pi": {} }))
            .expect("serialize package");
        let recipe = |agent_brand: &str| {
            recipe_files(&[
                ("package.json", &manifest),
                (
                    "agents/agent.yaml",
                    &format!("name: agent\nmodel:\n  name: test/provider-model\n{agent_brand}"),
                ),
            ])
        };
        let codes = |report: &Report| -> Vec<String> {
            report
                .diagnostics
                .iter()
                .filter(|d| d.code.contains("brand") || d.code.contains("unknown"))
                .map(|d| d.code.clone())
                .collect()
        };

        let ok = check_recipe_files(&recipe("brand: ◆ Acme Travel\n"));
        assert!(codes(&ok).is_empty(), "{:?}", ok.diagnostics);
        for agent_brand in [
            "brand: \"\"\n",
            "brand: \"   \"\n",
            "brand: [Acme]\n",
            "brand: Acme Travel Support For Every Traveller\n",
            "brand: \"Acme\\nTravel\"\n",
        ] {
            let report = check_recipe_files(&recipe(agent_brand));
            assert_eq!(codes(&report), ["agent.brand_invalid"], "{agent_brand}");
        }

        let package_brand = serde_json::to_string_pretty(
            &json!({ "name": "branded", "pi": { "brand": "Acme Travel" } }),
        )
        .expect("serialize package");
        let report = check_recipe_files(&recipe_files(&[
            ("package.json", &package_brand),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ]));
        assert_eq!(codes(&report), ["pi.unknown_key"]);
    }

    #[test]
    fn checks_agent_phases_as_names_or_listed_skills() {
        let package = json!({ "name": "phased", "pi": {} });
        let manifest = serde_json::to_string_pretty(&package).expect("serialize package");
        let agent = |phases: &str| {
            recipe_files(&[
                ("package.json", &manifest),
                (
                    "agents/agent.yaml",
                    &format!(
                        "name: agent\nmodel:\n  name: test/provider-model\nskills: [ar-connect, ar-scan, a, x]\nphases: {phases}\n"
                    ),
                ),
            ])
        };

        let no_phase_findings = |report: &Report| {
            !report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code.starts_with("agent.phases"))
        };
        let report = check_recipe_files(&agent("[build, improve]"));
        assert!(no_phase_findings(&report), "{:?}", report.diagnostics);
        let report = check_recipe_files(&agent(
            "[{name: check, skills: [ar-connect, ar-scan]}, improve]",
        ));
        assert!(no_phase_findings(&report), "{:?}", report.diagnostics);

        for (phases, code) in [
            ("build", "agent.phases_invalid"),
            ("[build, \"\"]", "agent.phases_invalid"),
            ("[build, build]", "agent.phases_duplicate"),
            ("[{name: check}]", "agent.phases_invalid"),
            ("[{name: check, skills: []}]", "agent.phases_invalid"),
            (
                "[{name: check, skills: [a], extra: 1}]",
                "agent.phases_invalid",
            ),
            (
                "[{name: a, skills: [x]}, {name: b, skills: [x]}]",
                "agent.phases_skill_duplicate",
            ),
            ("[{name: a, skills: [x]}, a]", "agent.phases_duplicate"),
        ] {
            let report = check_recipe_files(&agent(phases));
            assert!(
                report
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.code == code),
                "{phases}: {:?}",
                report.diagnostics
            );
        }

        let unknown = recipe_files(&[
            ("package.json", &manifest),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\nskills: [ar-connect]\nphases:\n  - name: check\n    skills: [ar-connect, ar-scan]\n",
            ),
        ]);
        let report = check_recipe_files(&unknown);
        assert!(
            report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "agent.phases_skill_unknown"
                    && diagnostic.message.contains("ar-scan")),
            "{:?}",
            report.diagnostics
        );

        // Through from: a child's phases list against the skills it inherits,
        // and a child's own skills against the phases it inherits.
        let inherited = |base: &str, child: &str| {
            recipe_files(&[
                ("package.json", &manifest),
                (
                    "agents/base.yaml",
                    &format!("name: base\nmodel:\n  name: test/provider-model\n{base}"),
                ),
                (
                    "agents/child.yaml",
                    &format!("name: child\nfrom: base\n{child}"),
                ),
            ])
        };
        let unknown_in = |report: &Report, agent: &str| {
            report.diagnostics.iter().any(|diagnostic| {
                diagnostic.code == "agent.phases_skill_unknown"
                    && diagnostic.message.contains(&format!("'{agent}'"))
            })
        };
        let report = check_recipe_files(&inherited(
            "skills: [ar-connect]\n",
            "phases:\n  - name: check\n    skills: [ar-connect, ar-scan]\n",
        ));
        assert!(unknown_in(&report, "child"), "{:?}", report.diagnostics);
        let report = check_recipe_files(&inherited(
            "skills: [ar-connect, ar-scan]\nphases:\n  - name: check\n    skills: [ar-connect, ar-scan]\n",
            "skills: [ar-connect]\n",
        ));
        assert!(unknown_in(&report, "child"), "{:?}", report.diagnostics);
        assert!(!unknown_in(&report, "base"), "{:?}", report.diagnostics);
    }

    #[test]
    fn rejects_unknown_and_noncanonical_agent_keys() {
        let package = json!({ "name": "canonical", "pi": {} });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n  thinkingLevel: low\nprompt: legacy\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.model_key_unknown"));
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.key_unknown"));
    }

    #[test]
    fn rejects_whitespace_around_inherited_agent_names() {
        let package = json!({ "name": "canonical", "pi": {} });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/base.yaml",
                "name: base\nmodel:\n  name: test/provider-model\n",
            ),
            (
                "agents/child.yaml",
                "name: child\nfrom: \" base \"\nmodel:\n  name: test/provider-model\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.from_invalid"));
    }

    #[test]
    fn validates_only_declared_skill_and_subagent_references() {
        let package = json!({
            "name": "references",
            "pi": {
                "skills": ["skills"],
                "agents": ["agents"]
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\nskills: [missing]\nsubagents: [ghost]\n",
            ),
            (
                "skills/real/SKILL.md",
                "---\nname: real\ndescription: Real\n---\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.skill_missing"));
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.subagent_missing"));
    }

    /// A Recipe depending on `@acme/skills` (and `typebox` as a peer, `acme-dev`
    /// as a devDependency), with its agent selecting `agent_skills`, plus `extra`.
    fn add_peer_dependency(input: &mut RecipeFiles, name: &str) {
        let package = input
            .files
            .iter_mut()
            .find(|file| file.path == "package.json")
            .expect("package.json");
        let mut manifest: JsonValue =
            serde_json::from_str(package.content.as_deref().expect("content")).expect("json");
        manifest["peerDependencies"][name] = json!(">=1.0.0");
        package.content = Some(manifest.to_string());
    }

    fn dependency_skills_recipe(agent_skills: &str, extra: &[(&str, &str)]) -> RecipeFiles {
        let package = json!({
            "name": "dependency-skills",
            "dependencies": { "@acme/skills": ">=1.0.0" },
            "peerDependencies": { "typebox": "*" },
            "devDependencies": { "acme-dev": ">=1.0.0" },
            "pi": { "agents": ["agents"] }
        });
        let package = serde_json::to_string_pretty(&package).expect("serialize package");
        let agent =
            format!("name: agent\nmodel:\n  name: test/provider-model\nskills: [{agent_skills}]\n");
        let mut files = vec![
            ("package.json", package.as_str()),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            ("agents/agent.yaml", agent.as_str()),
        ];
        files.extend_from_slice(extra);
        recipe_files(&files)
    }

    const ACME_SKILLS: (&str, &str) = (
        "node_modules/@acme/skills/package.json",
        r#"{"name":"@acme/skills","pi":{"skills":["skills"]}}"#,
    );
    const ACME_REVIEW: (&str, &str) = (
        "node_modules/@acme/skills/skills/review/SKILL.md",
        "---\nname: review\ndescription: Review\n---\n",
    );

    fn codes(report: &Report) -> Vec<(&str, Severity)> {
        report
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.code.as_str(), diagnostic.severity))
            .collect()
    }

    #[test]
    fn offers_skills_a_direct_dependency_declares_in_pi_skills() {
        let report = check_recipe_files(&dependency_skills_recipe(
            "review",
            &[ACME_SKILLS, ACME_REVIEW],
        ));
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    }

    #[test]
    fn names_an_unnamed_root_skill_md_in_a_dependency_skill_as_the_runtime_does() {
        let root_skill = (
            "node_modules/@acme/skills/package.json",
            r#"{"name":"@acme/skills","pi":{"skills":["SKILL.md"]}}"#,
        );
        let unnamed = (
            "node_modules/@acme/skills/SKILL.md",
            "---\ndescription: Root\n---\n",
        );
        let report = check_recipe_files(&dependency_skills_recipe("skill", &[root_skill, unnamed]));
        assert!(report.valid, "{:?}", report.diagnostics);
        let report =
            check_recipe_files(&dependency_skills_recipe("skills", &[root_skill, unnamed]));
        assert_eq!(codes(&report), [("agent.skill_missing", Severity::Error)]);
    }

    #[test]
    fn names_an_unnamed_root_skill_md_in_a_peer_skill_as_the_runtime_does() {
        let mut input = dependency_skills_recipe(
            "skill",
            &[
                (
                    "node_modules/@acme/peer-skill/package.json",
                    r#"{"name":"@acme/peer-skill","pi":{"skills":["SKILL.md"]}}"#,
                ),
                (
                    "node_modules/@acme/peer-skill/SKILL.md",
                    "---\ndescription: Root\n---\n",
                ),
            ],
        );
        add_peer_dependency(&mut input, "@acme/peer-skill");

        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(
            !report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code.starts_with("agent.")),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn offers_skills_a_peer_declares_and_warns_the_platform_must_provide_it() {
        let mut input = dependency_skills_recipe(
            "contracts",
            &[
                (
                    "node_modules/acme-peer/package.json",
                    r#"{"name":"acme-peer","pi":{"skills":["skills"]}}"#,
                ),
                (
                    "node_modules/acme-peer/skills/contracts/SKILL.md",
                    "---\nname: contracts\ndescription: Contracts\n---\n",
                ),
            ],
        );
        add_peer_dependency(&mut input, "acme-peer");

        let report = check_recipe_files(&input);
        assert_eq!(
            codes(&report),
            [("package.peer_not_provided_by_default", Severity::Warning)]
        );
        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn ignores_dependency_skills_without_explicit_pi_skills_and_from_dev_and_transitive_packages() {
        let skill = |name: &'static str| (name, "---\nname: hidden\ndescription: Hidden\n---\n");
        // The Recipe also depends on acme-visible, whose skill is offered.
        let mut input = dependency_skills_recipe(
            "visible, hidden",
            &[
                (
                    "node_modules/acme-visible/package.json",
                    r#"{"name":"acme-visible","pi":{"skills":["skills"]}}"#,
                ),
                (
                    "node_modules/acme-visible/skills/visible/SKILL.md",
                    "---\nname: visible\ndescription: Visible\n---\n",
                ),
                // Installed direct dependency without pi.skills: its skills/ folder is not read.
                (
                    "node_modules/@acme/skills/package.json",
                    r#"{"name":"@acme/skills"}"#,
                ),
                skill("node_modules/@acme/skills/skills/hidden/SKILL.md"),
                (
                    "node_modules/acme-dev/package.json",
                    r#"{"name":"acme-dev","pi":{"skills":["skills"]}}"#,
                ),
                skill("node_modules/acme-dev/skills/hidden/SKILL.md"),
                (
                    "node_modules/acme-transitive/package.json",
                    r#"{"name":"acme-transitive","pi":{"skills":["skills"]}}"#,
                ),
                skill("node_modules/acme-transitive/skills/hidden/SKILL.md"),
            ],
        );
        let package = input
            .files
            .iter_mut()
            .find(|file| file.path == "package.json")
            .expect("package.json");
        let mut manifest: JsonValue =
            serde_json::from_str(package.content.as_deref().expect("content")).expect("json");
        manifest["dependencies"]["acme-visible"] = json!(">=1.0.0");
        package.content = Some(manifest.to_string());

        let report = check_recipe_files(&input);
        assert_eq!(codes(&report), [("agent.skill_missing", Severity::Error)]);
        assert!(
            report.diagnostics[0].message.contains("'hidden'"),
            "{:?}",
            report.diagnostics
        );
    }

    fn dependency_agents_recipe(extra: &[(&str, &str)]) -> RecipeFiles {
        let package = json!({
            "name": "dependency-agents",
            "dependencies": { "@acme/agents": ">=1.0.0" },
            "pi": { "agents": [
                "./agents/*.yaml",
                "./node_modules/@acme/agents/agents/reviewer.yaml",
                "./node_modules/@acme/other/agents/helper.yaml"
            ] }
        });
        let package = serde_json::to_string_pretty(&package).expect("serialize package");
        let mut files = vec![
            ("package.json", package.as_str()),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\nsubagents: [reviewer]\n",
            ),
        ];
        files.extend_from_slice(extra);
        recipe_files(&files)
    }

    const ACME_AGENTS: (&str, &str) = (
        "node_modules/@acme/agents/package.json",
        r#"{"name":"@acme/agents"}"#,
    );

    #[test]
    fn warns_for_agents_in_a_dependency_that_is_not_installed() {
        let report = check_recipe_files(&dependency_agents_recipe(&[]));
        assert_eq!(
            codes(&report),
            [
                ("agent.agent_unverified", Severity::Warning),
                ("package.agents_unmatched", Severity::Error),
                ("agent.reference_unverified", Severity::Warning),
            ],
            "{:?}",
            report.diagnostics
        );
        assert!(report.diagnostics[0].message.contains("'@acme/agents'"));
        assert!(report.diagnostics[1].message.contains("@acme/other"));
    }

    #[test]
    fn a_recipe_whose_agents_are_all_in_an_uninstalled_dependency_still_declares_agents() {
        let package = json!({
            "name": "dependency-agents-only",
            "dependencies": { "@acme/agents": ">=1.0.0" },
            "pi": { "agents": ["./node_modules/@acme/agents/agents/agent.yaml"] }
        });
        let package = serde_json::to_string_pretty(&package).expect("serialize package");
        let files = recipe_files(&[
            ("package.json", package.as_str()),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
        ]);
        let report = check_recipe_files(&files);
        assert!(
            !report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == Severity::Error),
            "{:?}",
            report.diagnostics
        );
        assert!(
            report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "agent.agent_unverified"),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn an_agent_inheriting_from_an_uninstalled_dependency_agent_is_unverified() {
        let package = json!({
            "name": "dependency-base",
            "dependencies": { "@acme/agents": ">=1.0.0" },
            "pi": { "agents": [
                "./agents/*.yaml",
                "./node_modules/@acme/agents/agents/reviewer.yaml"
            ] }
        });
        let package = serde_json::to_string_pretty(&package).expect("serialize package");
        let files = recipe_files(&[
            ("package.json", package.as_str()),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            ("agents/agent.yaml", "name: agent\nfrom: code-reviewer\n"),
        ]);
        let report = check_recipe_files(&files);
        assert!(
            !report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == Severity::Error),
            "{:?}",
            report.diagnostics
        );
        assert!(
            report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "agent.reference_unverified"),
            "{:?}",
            report.diagnostics
        );
    }

    /// A Recipe whose `agents/agent.yaml` is `agent`, with a prompt template,
    /// and whose `pi.agents` points into `@acme/agents` unless `complete`.
    fn agent_reference_recipe(agent: &str, prompt: &str, complete: bool) -> Report {
        let mut patterns = vec!["./agents/*.yaml"];
        if !complete {
            patterns.push("./node_modules/@acme/agents/agents/reviewer.yaml");
        }
        let package = json!({
            "name": "agent-references",
            "dependencies": { "@acme/agents": ">=1.0.0" },
            "pi": {
                "agents": patterns,
                "prompts": ["./prompts/*.md"],
                "mcp": { "servers": [{ "id": "docs", "tools": { "include": ["*"] } }] }
            }
        });
        let package = serde_json::to_string_pretty(&package).expect("serialize package");
        check_recipe_files(&recipe_files(&[
            ("package.json", package.as_str()),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
            ("agents/agent.yaml", agent),
            ("prompts/go.md", prompt),
        ]))
    }

    const MODEL: &str = "model:\n  name: test/provider-model\n";
    const PROMPT: &str = "---\ndescription: Go\n---\nGo.";

    /// Each kind of reference to an agent by name: Unknown when `pi.agents`
    /// points into an uninstalled dependency, the original diagnostic otherwise.
    #[test]
    fn every_agent_reference_is_unverified_only_while_a_dependency_is_uninstalled() {
        let cases: [(&str, String, &str, &str); 5] = [
            (
                "subagent",
                format!("name: agent\n{MODEL}subagents: [reviewer]\n"),
                PROMPT,
                "agent.subagent_missing",
            ),
            ("from", format!("name: agent\n{MODEL}from: reviewer\n"), PROMPT, "agent.from_missing"),
            // model is required; the unknown base may provide it.
            ("inherited required field", "name: agent\nfrom: reviewer\n".to_owned(), PROMPT, "agent.model.name_missing"),
            // tools are inherited; the unknown base may declare `read`.
            (
                "inherited tools",
                "name: agent\nfrom: reviewer\nmcp:\n  servers:\n    docs:\n      include: ['*']\n      behind: [read]\n".to_owned(),
                PROMPT,
                "agent.mcp_behind_tool_undeclared",
            ),
            (
                "prompt suggest",
                format!("name: agent\n{MODEL}"),
                "---\nsuggest: [reviewer]\ndescription: Go\n---\nGo.",
                "prompts.suggest_agent_unknown",
            ),
        ];
        for (kind, agent, prompt, original) in cases {
            let unknown = agent_reference_recipe(&agent, prompt, false);
            assert!(
                !unknown
                    .diagnostics
                    .iter()
                    .any(|d| d.severity.is_error() || d.code == original),
                "{kind}: {:?}",
                unknown.diagnostics
            );
            assert!(
                unknown
                    .diagnostics
                    .iter()
                    .any(|d| d.code == "agent.reference_unverified"
                        && d.message.contains("'reviewer'")
                        && d.message.contains("@acme/agents")),
                "{kind}: {:?}",
                unknown.diagnostics
            );
            let missing = agent_reference_recipe(&agent, prompt, true);
            assert!(
                missing.diagnostics.iter().any(|d| d.code == original),
                "{kind}: {:?}",
                missing.diagnostics
            );
            assert!(
                !missing
                    .diagnostics
                    .iter()
                    .any(|d| d.code == "agent.reference_unverified"),
                "{kind}: {:?}",
                missing.diagnostics
            );
        }
    }

    #[test]
    fn validates_agents_from_an_installed_dependency() {
        let reviewer = (
            "node_modules/@acme/agents/agents/reviewer.yaml",
            "name: reviewer\nmodel:\n  name: test/provider-model\n",
        );
        let report = check_recipe_files(&dependency_agents_recipe(&[ACME_AGENTS, reviewer]));
        assert_eq!(
            codes(&report),
            [("package.agents_unmatched", Severity::Error)],
            "{:?}",
            report.diagnostics
        );

        let broken = (
            "node_modules/@acme/agents/agents/reviewer.yaml",
            "name: reviewer\n",
        );
        let report = check_recipe_files(&dependency_agents_recipe(&[ACME_AGENTS, broken]));
        assert!(
            report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "agent.model.name_missing"
                    && diagnostic.path.starts_with("node_modules/@acme/agents/")),
            "{:?}",
            report.diagnostics
        );

        let report = check_recipe_files(&dependency_agents_recipe(&[ACME_AGENTS]));
        assert!(
            report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "agent.subagent_missing"),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn warns_instead_of_failing_when_a_dependency_is_not_installed() {
        let report = check_recipe_files(&dependency_skills_recipe("review", &[]));
        assert!(report.valid, "{:?}", report.diagnostics);
        assert_eq!(
            codes(&report),
            [("agent.skill_unverified", Severity::Warning)]
        );
        assert!(report.diagnostics[0].message.contains("@acme/skills"));
    }

    #[test]
    fn rejects_a_selected_skill_name_shipped_twice_across_packages() {
        let report = check_recipe_files(&dependency_skills_recipe(
            "review",
            &[
                ACME_SKILLS,
                ACME_REVIEW,
                (
                    "skills/review/SKILL.md",
                    "---\nname: review\ndescription: Own\n---\n",
                ),
            ],
        ));
        assert_eq!(codes(&report), [("agent.skill_ambiguous", Severity::Error)]);
        let message = &report.diagnostics[0].message;
        assert!(message.contains("skills/review/SKILL.md"), "{message}");
        assert!(
            message.contains("node_modules/@acme/skills/skills/review/SKILL.md"),
            "{message}"
        );
    }

    #[test]
    fn rejects_dependency_skill_paths_that_do_not_match_or_leave_the_package() {
        for (skills, code) in [
            (r#"["missing"]"#, "dependency.skills_unmatched"),
            (r#"["../escape"]"#, "dependency.skills_invalid"),
            (r#""skills""#, "dependency.skills_invalid"),
        ] {
            let manifest = format!(r#"{{"name":"@acme/skills","pi":{{"skills":{skills}}}}}"#);
            let report = check_recipe_files(&dependency_skills_recipe(
                "",
                &[
                    ("node_modules/@acme/skills/package.json", &manifest),
                    ACME_REVIEW,
                ],
            ));
            assert_eq!(codes(&report), [(code, Severity::Error)], "{skills}");
            assert!(
                report.diagnostics[0].message.contains("'@acme/skills'"),
                "{skills}"
            );
        }
    }

    #[test]
    fn accepts_resolved_references_and_package_extensions() {
        let package = json!({
            "name": "references",
            "pi": {
                "skills": ["skills"],
                "agents": ["agents"],
                "extensions": ["extensions/tools.ts"]
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\nskills: [public-skill]\nsubagents: [helper]\n",
            ),
            (
                "agents/helper.yaml",
                "name: helper\nmodel:\n  name: test/provider-model\n",
            ),
            (
                "skills/folder/SKILL.md",
                "---\nname: public-skill\ndescription: Real\n---\n",
            ),
            ("extensions/tools.ts", "export default () => {};\n"),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn rejects_unmatched_explicit_resource_patterns() {
        let package = json!({
            "name": "optional-resources",
            "pi": {
                "agents": ["agents/*.yaml"],
                "skills": ["skills/*"],
                "prompts": ["prompts/*.md"]
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid, "{:?}", report.diagnostics);
        for code in ["package.skills_unmatched", "package.prompts_unmatched"] {
            assert!(report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == code));
        }

        let direct_package = json!({
            "name": "missing-direct-resource",
            "pi": {
                "agents": ["agents/*.yaml"],
                "skills": ["skills/missing"]
            }
        });
        let direct_input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&direct_package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ]);
        let direct_report = check_recipe_files(&direct_input);
        assert!(direct_report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "package.skills_unmatched"));
    }

    #[test]
    fn skill_discovery_stops_at_the_first_skill_file() {
        let package = json!({
            "name": "nested-skills",
            "pi": { "agents": ["agents"], "skills": ["skills/root"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\nskills: [nested]\n",
            ),
            ("skills/root/SKILL.md", "---\nname: root\n---\n"),
            ("skills/root/nested/SKILL.md", "---\nname: nested\n---\n"),
        ]);

        let report = check_recipe_files(&input);

        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.skill_missing"));
    }

    #[test]
    fn malformed_skill_frontmatter_uses_the_directory_name() {
        let package = json!({
            "name": "skill-frontmatter",
            "pi": { "agents": ["agents"], "skills": ["skills"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\nskills: [fake]\n",
            ),
            (
                "skills/real/SKILL.md",
                "---\nname: fake\n---garbage\ncontent\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.skill_missing"));
    }

    #[test]
    fn inherited_reference_failures_are_reported_once_at_the_declaration() {
        let package = json!({
            "name": "inherited-reference",
            "pi": { "agents": ["agents"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/base.yaml",
                "name: base\nmodel:\n  name: test/provider-model\nsubagents: [missing]\n",
            ),
            ("agents/agent.yaml", "name: agent\nfrom: base\n"),
        ]);

        let report = check_recipe_files(&input);

        assert_eq!(
            report
                .diagnostics
                .iter()
                .filter(|diagnostic| diagnostic.code == "agent.subagent_missing")
                .count(),
            1
        );
    }

    #[test]
    fn rejects_unknown_recipe_keys_generically() {
        let package = json!({
            "name": "unknown-key",
            "pi": {
                "agents": ["agents/*.yaml"],
                "future_key": {}
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n  thinking_level: low\ntools: []\nsystem_instructions:\n  content: Test\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "pi.unknown_key"));
    }

    #[test]
    fn validates_runtime_requirement_paths_and_shapes() {
        let package = json!({
            "name": "runtime-requirements",
            "pi": {
                "agents": ["agents/*.yaml"],
                "runtime": {
                    "python": {
                        "version": ">=3.12,<3.15",
                        "imports": ["pandas", "openpyxl"]
                    }
                }
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
            ("pyproject.toml", "[project]\nname='controls'\n"),
            ("uv.lock", "version = 1\n"),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    fn python_codes(package: JsonValue, files: &[(&str, &str)]) -> Vec<(String, Severity)> {
        let manifest = serde_json::to_string_pretty(&package).expect("serialize package");
        let mut all = vec![
            ("package.json", manifest.as_str()),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ];
        all.extend_from_slice(files);
        check_recipe_files(&recipe_files(&all))
            .diagnostics
            .into_iter()
            .filter(|d| d.code.starts_with("runtime.") || d.code.starts_with("pi.runtime"))
            .map(|d| (d.code, d.severity))
            .collect()
    }

    #[test]
    fn a_root_pyproject_is_the_recipes_python_project_and_needs_its_lock() {
        let package = json!({ "name": "root-python", "pi": { "agents": ["agents/*.yaml"] } });
        let pyproject = "[project]\nname = 'acme'\ndependencies = []\n";
        assert_eq!(
            python_codes(
                package.clone(),
                &[("pyproject.toml", pyproject), ("uv.lock", "version = 1\n")]
            ),
            vec![]
        );
        assert_eq!(
            python_codes(package, &[("pyproject.toml", pyproject)]),
            vec![("runtime.python_lock_missing".to_owned(), Severity::Error)]
        );
        // Overrides only: no project or lockfile needed.
        let overrides = json!({ "name": "root-python", "pi": { "agents": ["agents/*.yaml"], "runtime": { "python": { "version": ">=3.12", "imports": ["acme"] } } } });
        assert_eq!(
            python_codes(
                overrides,
                &[("pyproject.toml", pyproject), ("uv.lock", "version = 1\n")]
            ),
            vec![]
        );
    }

    #[test]
    fn rejects_pi_runtime_python_without_a_project() {
        let package = json!({ "name": "no-project", "pi": { "agents": ["agents/*.yaml"], "runtime": { "python": { "version": ">=3.12" } } } });
        assert_eq!(
            python_codes(package, &[]),
            vec![("runtime.python_project_missing".to_owned(), Severity::Error)]
        );
    }

    #[test]
    fn rejects_a_recipe_python_project_or_lockfile() {
        let files = [
            ("python/pyproject.toml", "[project]\nname='controls'\n"),
            ("python/uv.lock", "version = 1\n"),
            ("pyproject.toml", "[project]\nname='controls'\n"),
            ("uv.lock", "version = 1\n"),
        ];
        for python in [
            json!({ "project": "python", "lockfile": "python/uv.lock" }),
            json!({ "project": "." }),
            json!({ "lockfile": "uv.lock" }),
        ] {
            let package = json!({ "name": "moved", "pi": { "agents": ["agents/*.yaml"], "runtime": { "python": python } } });
            assert_eq!(
                python_codes(package, &files),
                vec![("runtime.python_project_removed".to_owned(), Severity::Error)]
            );
        }
    }

    #[test]
    fn rejects_runtime_system_as_an_unknown_runtime_field() {
        let package = json!({
            "name": "runtime-system",
            "pi": {
                "agents": ["agents/*.yaml"],
                "runtime": {
                    "system": {
                        "packages": [
                            { "id": "document.pdf-tools", "version": "1" }
                        ]
                    }
                }
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "pi.runtime_invalid"
                && diagnostic.message == "package.json#pi.runtime contains unknown field 'system'"
        }));
    }

    #[test]
    fn rejects_python_imports_that_are_not_dotted_module_names() {
        let package = json!({
            "name": "runtime-imports",
            "pi": {
                "agents": ["agents/*.yaml"],
                "runtime": {
                    "python": {
                        "imports": ["paper_docx.api", "python-docx", "os; import sys"]
                    }
                }
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
            ("pyproject.toml", "[project]\nname='controls'\n"),
            ("uv.lock", "version = 1\n"),
        ]);

        let report = check_recipe_files(&input);

        let messages: Vec<_> = report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "pi.runtime_invalid")
            .map(|diagnostic| diagnostic.message.clone())
            .collect();
        assert_eq!(messages.len(), 2, "{messages:?}");
        assert!(messages[0].contains("'python-docx'"));
        assert!(messages[1].contains("'os; import sys'"));
        assert!(is_python_module_name("_private.mod2"));
        assert!(!is_python_module_name("2fast"));
        assert!(!is_python_module_name("a..b"));
    }

    #[test]
    fn rejects_agent_mcp_access_without_package_server_policy() {
        let mut input = selector_recipe(
            json!({ "include": ["search_profiles"] }),
            "  mode: cli\n  servers:\n    salesforce:\n      include:\n        - search_profiles\n",
            true,
        );
        let package = json!({
            "name": "mcp-policy-missing-test",
            "version": "0.1.0",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        input.files[0] = RecipeFile::new(
            "package.json",
            serde_json::to_string_pretty(&package).expect("serialize package"),
        );

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "agent.mcp_server_undeclared"
                && diagnostic.message.contains("salesforce")
        }));
    }

    #[test]
    fn reports_missing_package_manifest() {
        let report = check_recipe_files(&RecipeFiles::default());

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "package.manifest_missing"));
    }

    #[test]
    fn reports_unread_file_content_as_unreadable() {
        let input = RecipeFiles {
            files: vec![RecipeFile::unread("package.json")],
            directories: Vec::new(),
        };

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "package.manifest_unreadable"));
    }

    #[test]
    fn malformed_package_json_has_span() {
        let input = recipe_files(&[("package.json", "{\n  \"name\": ,\n}\n")]);

        let report = check_recipe_files(&input);

        let diagnostic = report
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.code == "package.manifest_malformed")
            .expect("malformed diagnostic");
        let span = diagnostic.span.expect("span");
        assert_eq!(span.line, 2);
    }

    #[test]
    fn resolves_agents_from_conventional_directory() {
        let package = json!({
            "name": "conventional-agents",
            "description": "Test",
            "pi": { "agents": ["agents"] }
        });
        let agent = concat!(
            "name: helper\n",
            "description: Helper agent\n",
            "model:\n",
            "  name: test/provider-model\n",
            "  thinking_level: low\n",
            "tools: []\n",
            "skills: []\n",
            "subagents: []\n",
            "system_instructions:\n",
            "  content: Test instructions\n",
        );
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/helper.yaml", agent),
            ("agents/notes.md", "not an agent\n"),
            ("agents/nested/inner.yaml", "name: inner\n"),
        ]);

        let report = check_recipe_files(&input);

        assert!(report.valid, "{:?}", report.diagnostics);
    }

    #[test]
    fn malformed_agent_yaml_is_reported() {
        let package = json!({
            "name": "malformed-agent",
            "description": "Test",
            "pi": { "agents": ["agents/*.yaml"] }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("agents/agent.yaml", "name: [unterminated\n"),
        ]);

        let report = check_recipe_files(&input);

        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "agent.yaml_malformed"));
    }

    #[test]
    fn a_missing_lockfile_warns_without_invalidating_the_recipe() {
        let package = json!({
            "name": "dependency-recipe",
            "pi": {},
            "dependencies": { "example": "1.0.0" }
        });
        let mut input = recipe_files(&[(
            "package.json",
            &serde_json::to_string_pretty(&package).expect("serialize package"),
        )]);

        let missing = check_recipe_files(&input);
        let warning = missing
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.code == "package.lockfile_missing")
            .expect("lockfile_missing diagnostic");
        assert_eq!(warning.severity, Severity::Warning);

        input.files.push(RecipeFile::new(
            "pnpm-lock.yaml",
            "lockfileVersion: '9.0'\n",
        ));
        let locked = check_recipe_files(&input);
        assert!(!locked
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "package.lockfile_missing"));
        assert_eq!(missing.valid, locked.valid);
    }

    #[test]
    fn a_foreign_package_manager_is_rejected() {
        // Verified against Corepack 0.34.6: everything false here aborts the
        // documented install rather than merely naming another manager.
        for (declared, valid) in [
            ("pnpm@10.33.0", true),
            ("pnpm@10.33.0+sha512.abc123", true),
            ("pnpm@10.33.0-beta.1", true),
            ("pnpm", false),
            ("pnpm@bogus", false),
            ("pnpm@10.33", false),
            ("npm@10.9.0", false),
            ("yarn@4.0.0", false),
        ] {
            let package = json!({
                "name": "managed-recipe",
                "pi": {},
                "packageManager": declared
            });
            let input = recipe_files(&[(
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            )]);

            let report = check_recipe_files(&input);

            let rejected = report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "package.package_manager_not_pnpm");
            assert_eq!(!rejected, valid, "packageManager {declared}");
        }
    }

    #[test]
    fn an_npm_lockfile_never_satisfies_the_requirement() {
        // It used to: the check accepted four names while the runtime installs
        // with pnpm, so a Recipe validated green and then failed to install.
        let package = json!({
            "name": "npm-locked-recipe",
            "pi": {},
            "dependencies": { "example": "1.0.0" }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("package-lock.json", "{\"lockfileVersion\": 3}"),
        ]);

        let report = check_recipe_files(&input);

        let codes: Vec<&str> = report
            .diagnostics
            .iter()
            .map(|diagnostic| diagnostic.code.as_str())
            .collect();
        assert!(codes.contains(&"package.lockfile_missing"));
        assert!(codes.contains(&"package.lockfile_not_pnpm"));
    }

    #[test]
    fn a_committed_local_binding_is_accepted_only_as_an_evaluation_binding() {
        for (content, accepted) in [
            (r#"{"servers":[]}"#, true),
            (r#"{}"#, true),
            (
                r#"{"servers":[{"id":"attio","transport":"streamable_http","url":"http://localhost:4318/attio/mcp"},{"id":"resend","url":"http://127.0.0.1:4318/resend/mcp","headers":{"X-Fake":"1"}}]}"#,
                true,
            ),
            (
                r#"{"servers":[{"id":"a","url":"https://[::1]:8443/mcp"}]}"#,
                true,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://LOCALHOST/mcp"}]}"#,
                true,
            ),
            (
                r#"{"servers":[{"id":"a","url":"https://contacts.example.com/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"attio","url":"http://fakes:7353/attio/mcp"},{"id":"resend","url":"http://fakes:7353/resend/mcp"}]}"#,
                true,
            ),
            (
                r#"{"servers":[{"id":"google_calendar","url":"http://google-calendar:8000/mcp"}]}"#,
                true,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://fake-attio.internal:4318/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://-fakes:4318/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"undeclared","url":"http://localhost/mcp"}]}"#,
                false,
            ),
            (r#"{"servers":[{"url":"http://localhost/mcp"}]}"#, false),
            (
                r#"{"servers":[{"id":"a","url":"http://localhost/mcp"},{"id":"A","url":"http://fakes/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://10.0.0.1/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"${ATTIO_MCP_URL}"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"ws://localhost:4318/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","transport":"stdio","url":"http://localhost/mcp"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://localhost/mcp","auth":"oauth"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://localhost/mcp","command":"npx"}]}"#,
                false,
            ),
            (
                r#"{"servers":[{"id":"a","url":"http://localhost/mcp","headers":{"X":1}}]}"#,
                false,
            ),
            (r#"{"servers":[{"id":"a"}]}"#, false),
            (r#"{"servers":["a"]}"#, false),
            (r#"{"servers":{}}"#, false),
            (r#"[]"#, false),
            (r#"{"#, false),
        ] {
            let package = json!({
                "name": "local-config-recipe",
                "pi": { "mcp": { "servers": [
                    { "id": "a" },
                    { "id": "attio" },
                    { "id": "resend" },
                    { "id": "google_calendar" },
                ] } },
            });
            let input = recipe_files(&[
                (
                    "package.json",
                    &serde_json::to_string_pretty(&package).expect("serialize package"),
                ),
                (".pi/mcp.local.json", content),
            ]);

            let report = check_recipe_files(&input);
            let rejected = report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "package.local_config_present");
            assert_eq!(!rejected, accepted, "{content}: {:?}", report.diagnostics);
        }
    }

    #[test]
    fn a_committed_api_binding_is_accepted_only_as_an_evaluation_binding() {
        for (content, accepted) in [
            (r#"{"apis":[]}"#, true),
            (
                r#"{"apis":[{"host":"graph.microsoft.com","url":"http://localhost:7353/microsoft","headers":{"X-Fake":"1"}},{"host":"api.attio.com","url":"http://fakes:7353/attio"}]}"#,
                true,
            ),
            (
                r#"{"apis":[{"host":"Api.Example.com","url":"https://[::1]:8443"}]}"#,
                true,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://127.0.0.1:1/x"}]}"#,
                true,
            ),
            (r#"{}"#, false),
            (r#"{"apis":[],"extra":1}"#, false),
            (r#"{"apis":{}}"#, false),
            (r#"{"apis":["a"]}"#, false),
            (r#"[]"#, false),
            (r#"{"#, false),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://localhost","x":1}]}"#,
                false,
            ),
            (r#"{"apis":[{"url":"http://localhost"}]}"#, false),
            (r#"{"apis":[{"host":"","url":"http://localhost"}]}"#, false),
            (
                r#"{"apis":[{"host":"https://api.example.com","url":"http://localhost"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com:443","url":"http://localhost"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com/v1","url":"http://localhost"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://localhost"},{"host":"API.example.com","url":"http://fakes"}]}"#,
                false,
            ),
            (r#"{"apis":[{"host":"api.example.com"}]}"#, false),
            (
                r#"{"apis":[{"host":"api.example.com","url":"https://staging.example.com"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://10.0.0.1"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"${API_URL}"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"ws://localhost"}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://localhost","headers":{"X":1}}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://localhost","headers":{"Authorization":"Bearer ${TOKEN}"}}]}"#,
                false,
            ),
            (
                r#"{"apis":[{"host":"api.example.com","url":"http://localhost","headers":[]}]}"#,
                false,
            ),
        ] {
            let input = recipe_files(&[
                ("package.json", r#"{"name":"api-config-recipe","pi":{}}"#),
                (".pi/api.local.json", content),
            ]);

            let report = check_recipe_files(&input);
            let rejected = report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "package.local_config_present");
            assert_eq!(!rejected, accepted, "{content}: {:?}", report.diagnostics);
        }
    }

    #[test]
    fn a_committed_api_binding_without_content_is_rejected() {
        let input = RecipeFiles {
            files: vec![
                RecipeFile::new("package.json", r#"{"name":"api-config-recipe","pi":{}}"#),
                RecipeFile {
                    path: ".pi/api.local.json".to_owned(),
                    content: None,
                },
            ],
            directories: Vec::new(),
        };

        let report = check_recipe_files(&input);
        assert!(report.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "package.local_config_present"
                && diagnostic
                    .help
                    .as_deref()
                    .is_some_and(|help| help.contains(".pi/api.local.json"))
        }));
    }

    #[test]
    fn a_committed_local_binding_without_content_is_rejected() {
        let package = json!({ "name": "local-config-recipe", "pi": {} });
        let input = RecipeFiles {
            files: vec![
                RecipeFile::new(
                    "package.json",
                    serde_json::to_string_pretty(&package).expect("serialize package"),
                ),
                RecipeFile {
                    path: ".pi/mcp.local.json".to_owned(),
                    content: None,
                },
            ],
            directories: Vec::new(),
        };

        let report = check_recipe_files(&input);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "package.local_config_present"));
    }

    #[test]
    fn validates_the_redacted_local_mcp_example() {
        let package = json!({ "name": "local-example-recipe", "pi": {} });
        let valid = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                ".pi/mcp.local.example.json",
                r#"{"servers":[{"id":"search","url":"https://example.test/mcp","headers":{"Authorization":"Bearer ${TOKEN}"}}]}"#,
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/model\n",
            ),
        ]);
        let valid_report = check_recipe_files(&valid);
        assert!(valid_report.valid, "{:?}", valid_report.diagnostics);

        let invalid = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                ".pi/mcp.local.example.json",
                r#"{"servers":[{"id":"","headers":{"Authorization":42}}]}"#,
            ),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/model\n",
            ),
        ]);
        let report = check_recipe_files(&invalid);
        assert!(!report.valid);
        assert!(report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "mcp.local_example_invalid"));
    }

    #[test]
    fn validates_npm_lockfile_identity_and_json() {
        let package = json!({
            "name": "owned-recipe",
            "version": "0.2.0",
            "pi": {}
        });
        let mismatched_lock = json!({
            "name": "upstream-recipe",
            "version": "0.1.0",
            "lockfileVersion": 3,
            "packages": {
                "": { "name": "upstream-recipe", "version": "0.1.0" }
            }
        });
        let input = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            (
                "package-lock.json",
                &serde_json::to_string_pretty(&mismatched_lock).expect("serialize lockfile"),
            ),
        ]);

        let report = check_recipe_files(&input);
        let codes = report
            .diagnostics
            .iter()
            .map(|diagnostic| diagnostic.code.as_str())
            .collect::<BTreeSet<_>>();
        assert!(codes.contains("package.lockfile_name_mismatch"));
        assert!(codes.contains("package.lockfile_version_mismatch"));

        let malformed = recipe_files(&[
            (
                "package.json",
                &serde_json::to_string_pretty(&package).expect("serialize package"),
            ),
            ("package-lock.json", "{"),
        ]);
        assert!(check_recipe_files(&malformed)
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "package.lockfile_malformed"));
    }

    const HARBOR_TASK_TOML: &str = "version = \"1.0\"\n\n[verifier]\ntimeout_sec = 120\n";
    const APPROVED_CASE: &str = "---\nid: greet\ntitle: Greets the user\ncheck: code\napproved_by: owner@example.com\napproved_at: 2026-11-04\napproved_in: msg_1\n---\n\n## Situation\nThe user says hello.\n";

    /// A Recipe whose `pi` carries `evals` (when given) plus `extra` files.
    fn evals_recipe(evals: Option<JsonValue>, extra: &[(&str, &str)]) -> RecipeFiles {
        let mut pi = json!({ "agents": ["agents/*.yaml"] });
        if let Some(evals) = evals {
            pi["evals"] = evals;
        }
        let package = serde_json::to_string_pretty(&json!({ "name": "evals-test", "pi": pi }))
            .expect("serialize package");
        let mut files = vec![
            ("package.json", package.as_str()),
            (
                "agents/agent.yaml",
                "name: agent\nmodel:\n  name: test/provider-model\n",
            ),
        ];
        files.extend_from_slice(extra);
        recipe_files(&files)
    }

    fn evals_diagnostics(report: &Report) -> Vec<&Diagnostic> {
        report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code.starts_with("pi.evals_"))
            .collect()
    }

    fn assert_single(report: &Report, code: &str, severity: Severity, needle: &str) {
        let found = evals_diagnostics(report);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].code, code, "{found:?}");
        assert_eq!(found[0].severity, severity, "{found:?}");
        assert!(found[0].message.contains(needle), "{found:?}");
    }

    #[test]
    fn evals_full_block_is_valid() {
        let input = evals_recipe(
            Some(json!({
                "suites": [
                    { "type": "harbor", "path": "evals/harbor" },
                    { "type": "vitest", "path": "evals/vitest" },
                    { "type": "vitest", "path": "evals/vitest-slow" }
                ],
                "lib": "evals/lib",
                "sources": "evals/sources",
                "fakes": "evals/fakes"
            })),
            &[
                (".recipeignore", "# authoring only\nevals/\n"),
                ("evals/README.md", "# Evals\n"),
                ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                ("evals/harbor/greet/instruction.md", "Say hello\n"),
                ("evals/vitest/greet.eval.ts", "export {};\n"),
                ("evals/vitest-slow/long.eval.ts", "export {};\n"),
                ("evals/lib/grader.ts", "export {};\n"),
                ("evals/sources/gen.ts", "export {};\n"),
                // Fakes kept under evals/ pass by naming the path.
                ("evals/fakes/hello-mcp/server.ts", "export {};\n"),
                ("evals/cases/greet.md", APPROVED_CASE),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    }

    #[test]
    fn evals_absent_block_discovers_default_suites() {
        let tree = [
            ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
            ("evals/harbor/greet/tests/test.sh", "exit 0\n"),
            ("evals/vitest/greet.eval.ts", "export {};\n"),
            ("evals/lib/judge.ts", "export {};\n"),
        ];
        let mut ignored = tree.to_vec();
        ignored.push((".recipeignore", "evals/\n"));
        let report = check_recipe_files(&evals_recipe(None, &ignored));
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);

        // Without .recipeignore every discovered path that exists warns, and
        // the defaults count as eval paths, so nothing is reported as stray.
        let report = check_recipe_files(&evals_recipe(None, &tree));
        assert!(report.valid, "{:?}", report.diagnostics);
        let mut not_ignored: Vec<&str> = evals_diagnostics(&report)
            .iter()
            .map(|diagnostic| {
                assert_eq!(diagnostic.code, "pi.evals_not_ignored", "{diagnostic:?}");
                assert_eq!(diagnostic.severity, Severity::Warning);
                diagnostic.message.as_str()
            })
            .collect();
        not_ignored.sort_unstable();
        assert_eq!(
            not_ignored,
            [
                "eval path 'evals/harbor' is not excluded by .recipeignore",
                "eval path 'evals/lib' is not excluded by .recipeignore",
                "eval path 'evals/vitest' is not excluded by .recipeignore",
            ]
        );

        // No eval directories at all: nothing to check.
        let report = check_recipe_files(&evals_recipe(None, &[]));
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    }

    #[test]
    fn evals_shape_errors() {
        let cases: Vec<(JsonValue, &str, &str)> = vec![
            (
                json!([]),
                "pi.evals_invalid",
                "package.json#pi.evals must be an object",
            ),
            (
                json!({ "suite": [] }),
                "pi.evals_invalid",
                "unknown key 'suite'",
            ),
            (
                json!({ "suites": {} }),
                "pi.evals_invalid",
                "suites must be an array",
            ),
            (
                json!({ "suites": ["evals/harbor"] }),
                "pi.evals_invalid",
                "suites[0] must be an object",
            ),
            (
                json!({ "suites": [{ "type": "harbor", "path": "evals/harbor", "name": "x" }] }),
                "pi.evals_invalid",
                "suites[0] contains unknown field 'name'",
            ),
            (
                json!({ "suites": [{ "type": "pytest", "path": "evals/harbor" }] }),
                "pi.evals_invalid",
                "suites[0].type must be 'harbor' or 'vitest'",
            ),
            (
                json!({ "suites": [{ "path": "evals/harbor" }] }),
                "pi.evals_invalid",
                "suites[0].type must be 'harbor' or 'vitest'",
            ),
            (
                json!({ "suites": [{ "type": "harbor" }] }),
                "pi.evals_invalid",
                "suites[0].path is required",
            ),
            (
                json!({ "suites": [{ "type": "harbor", "path": 3 }] }),
                "pi.evals_invalid",
                "suites[0].path must be a string path",
            ),
            (
                json!({ "lib": ["evals/lib"] }),
                "pi.evals_invalid",
                "pi.evals.lib must be a string path",
            ),
            (
                json!({ "suites": [
                    { "type": "harbor", "path": "evals/harbor" },
                    { "type": "vitest", "path": "./evals/harbor/" }
                ] }),
                "pi.evals_invalid",
                "duplicate path 'evals/harbor'",
            ),
        ];
        for (evals, code, needle) in cases {
            let input = evals_recipe(
                Some(evals.clone()),
                &[
                    (".recipeignore", "evals/\n"),
                    ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                ],
            );
            let report = check_recipe_files(&input);
            assert!(!report.valid, "{evals}: {:?}", report.diagnostics);
            assert_single(&report, code, Severity::Error, needle);
        }
    }

    #[test]
    fn evals_path_errors() {
        let cases = [
            ("", "must be non-empty"),
            ("evals\\harbor", "must use '/' separators"),
            ("/evals/harbor", "must be relative to the package root"),
            ("C:/evals", "must be relative to the package root"),
            ("../shared/evals", "must stay inside the package"),
            ("evals/../../outside", "must stay inside the package"),
            ("evals/*", "must be a path, not a glob pattern"),
            (".", "must name a directory below the package root"),
            ("evals//harbor", "must be a normalized path"),
            ("evals/./harbor", "must be a normalized path"),
        ];
        for (path, needle) in cases {
            for evals in [
                json!({ "suites": [{ "type": "harbor", "path": path }] }),
                json!({ "suites": [], "fakes": path }),
            ] {
                let report = check_recipe_files(&evals_recipe(Some(evals.clone()), &[]));
                assert!(!report.valid, "{evals}: {:?}", report.diagnostics);
                assert_single(&report, "pi.evals_path_invalid", Severity::Error, needle);
            }
        }
    }

    #[test]
    fn evals_configured_suite_must_exist() {
        let input = evals_recipe(
            Some(json!({ "suites": [{ "type": "vitest", "path": "evals/vitest" }] })),
            &[(".recipeignore", "evals/\n")],
        );
        let report = check_recipe_files(&input);
        assert!(!report.valid, "{:?}", report.diagnostics);
        assert_single(
            &report,
            "pi.evals_suite_missing",
            Severity::Error,
            "suite path 'evals/vitest' does not exist",
        );

        // An empty directory exists.
        let mut input = input;
        input.directories.push("evals/vitest".to_owned());
        let report = check_recipe_files(&input);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);

        // Explicit empty suites opt out of discovery; missing lib/sources/fakes
        // are not errors.
        let input = evals_recipe(
            Some(json!({ "suites": [], "lib": "evals/shared" })),
            &[("evals/harbor/greet/task.toml", HARBOR_TASK_TOML)],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert_single(
            &report,
            "pi.evals_stray_content",
            Severity::Warning,
            "'evals/harbor/greet/task.toml' looks like a Harbor task",
        );
    }

    #[test]
    fn evals_harbor_task_without_task_toml_warns() {
        // An empty block adopts the layout checks with every default path.
        let input = evals_recipe(
            Some(json!({})),
            &[
                (".recipeignore", "evals/\n"),
                ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                ("evals/cases/greet.md", APPROVED_CASE),
                ("evals/harbor/shared/helpers.py", "\n"),
                ("evals/harbor/README.md", "# Tasks\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert_single(
            &report,
            "pi.evals_task_missing",
            Severity::Warning,
            "Harbor task folder 'evals/harbor/shared' has no task.toml",
        );
        assert_eq!(evals_diagnostics(&report)[0].path, "evals/harbor/shared");

        // Vitest suites have no task folders.
        let input = evals_recipe(
            None,
            &[
                (".recipeignore", "evals/\n"),
                ("evals/vitest/fixtures/a.jsonl", "{}\n"),
            ],
        );
        assert!(check_recipe_files(&input).diagnostics.is_empty());
    }

    #[test]
    fn evals_recipeignore_coverage() {
        let tree = [
            ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
            ("fakes/hello-mcp/server.ts", "export {};\n"),
        ];
        let covered = [
            "evals/\nfakes/\n",
            "/evals\n/fakes\n",
            "evals\nfakes\n",
            "evals/*\nfakes/\n",
            "evals/harbor/\nfakes/\n",
            // A negation below an excluded directory cannot re-include it.
            "evals/\nfakes/\n!evals/harbor/greet\n",
            "evals/\nfakes/\n!fakes/hello-mcp/\n",
        ];
        for ignore in covered {
            let mut files = tree.to_vec();
            files.push((".recipeignore", ignore));
            let report = check_recipe_files(&evals_recipe(None, &files));
            assert!(
                report.diagnostics.is_empty(),
                "{ignore:?}: {:?}",
                report.diagnostics
            );
        }

        let partial = [
            ("evals/\n", "'fakes'"),
            ("evals/harbor/*/tests/\nfakes\n", "'evals/harbor'"),
            ("fakes/hello-mcp\nevals/harbor/\n", "'fakes'"),
        ];
        for (ignore, needle) in partial {
            let mut files = tree.to_vec();
            files.push((".recipeignore", ignore));
            let report = check_recipe_files(&evals_recipe(None, &files));
            assert!(report.valid, "{:?}", report.diagnostics);
            assert_single(&report, "pi.evals_not_ignored", Severity::Warning, needle);
        }

        // Unread .recipeignore: report once rather than guess.
        let mut input = evals_recipe(None, &tree);
        input.files.push(RecipeFile::unread(".recipeignore"));
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert_single(
            &report,
            "pi.evals_recipeignore_unreadable",
            Severity::Warning,
            ".recipeignore content was not provided",
        );
    }

    #[test]
    fn evals_layout_checks_need_a_declaration() {
        // Without pi.evals, only eval files reaching the runtime are reported.
        let input = evals_recipe(
            None,
            &[
                ("evals/harbor/greet/README.md", "# no task.toml\n"),
                ("test/greet.eval.ts", "export {};\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert_single(
            &report,
            "pi.evals_not_ignored",
            Severity::Warning,
            "eval path 'evals/harbor' is not excluded by .recipeignore",
        );
    }

    /// A case file with `front` as its front matter.
    fn case_file(front: &str) -> String {
        format!("---\n{front}---\n\n## Situation\nSomething happens.\n")
    }

    fn approved(id: &str) -> String {
        case_file(&format!(
            "id: {id}\ncheck: code\napproved_by: owner@example.com\napproved_at: 2026-11-04\napproved_in: msg_1\n"
        ))
    }

    fn draft(id: &str) -> String {
        case_file(&format!(
            "id: {id}\ncheck: code\napproved_by:\napproved_at:\napproved_in:\n"
        ))
    }

    /// The `pi.evals_case_*` diagnostics as `(code, path, message)`, sorted.
    fn case_diagnostics(report: &Report) -> Vec<(String, String, String)> {
        let mut found: Vec<(String, String, String)> = report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code.starts_with("pi.evals_case_"))
            .map(|diagnostic| {
                // Only an unapproved case warns; a broken link or case file fails.
                let severity = if diagnostic.code == "pi.evals_case_unapproved" {
                    Severity::Warning
                } else {
                    Severity::Error
                };
                assert_eq!(diagnostic.severity, severity, "{diagnostic:?}");
                (
                    diagnostic.code.clone(),
                    diagnostic.path.clone(),
                    diagnostic.message.clone(),
                )
            })
            .collect();
        found.sort();
        found
    }

    fn checked_cases(evals: JsonValue, extra: &[(&str, &str)]) -> Report {
        let mut files = vec![(".recipeignore", "evals/\nfakes/\n")];
        files.extend_from_slice(extra);
        check_recipe_files(&evals_recipe(Some(evals), &files))
    }

    /// A Recipe whose case layout passes the check, warnings allowed.
    fn cases_report(evals: JsonValue, extra: &[(&str, &str)]) -> Report {
        let report = checked_cases(evals, extra);
        assert!(report.valid, "{:?}", report.diagnostics);
        report
    }

    /// A Recipe whose case layout fails the check, on case rules only.
    fn failing_cases_report(evals: JsonValue, extra: &[(&str, &str)]) -> Report {
        let report = checked_cases(evals, extra);
        assert!(!report.valid, "{:?}", report.diagnostics);
        for diagnostic in &report.diagnostics {
            if diagnostic.severity == Severity::Error {
                assert!(
                    diagnostic.code.starts_with("pi.evals_case_")
                        && diagnostic.code != "pi.evals_case_unapproved",
                    "{diagnostic:?}"
                );
            }
        }
        report
    }

    #[test]
    fn evals_case_linked_layout_is_clean() {
        let c1 = approved("C1");
        let c2 = approved("C2");
        let c3 = approved("C3");
        let report = cases_report(
            json!({}),
            &[
                (
                    "evals/vitest/greet.eval.jsonl",
                    "{\"schema_version\":3,\"case\":\"C1\",\"name\":\"greets\"}\n\n{\"schema_version\":3,\"case\":\"C2\"}\n",
                ),
                ("evals/vitest/greet.eval.ts", "export {};\n"),
                // One implementation per case: C3 runs on Harbor only.
                ("evals/harbor/C3/task.toml", HARBOR_TASK_TOML),
                ("evals/cases/C1.md", &c1),
                ("evals/cases/C3.md", &c3),
                ("evals/cases/C2.md", &c2),
                // A synthetic input beside the case files is not a case.
                ("evals/cases/inputs/brief.txt", "brief\n"),
                ("fakes/hello-mcp/server.ts", "export {};\n"),
            ],
        );
        // Case files are no stray eval content, and nothing else fires.
        assert!(
            evals_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn evals_case_unknown_fails() {
        let c1 = approved("C1");
        let report = failing_cases_report(
            json!({}),
            &[
                (
                    "evals/vitest/greet.eval.jsonl",
                    "{\"case\":\"C1\"}\n{\"case\":\"C9\"}\n",
                ),
                ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                (
                    "evals/harbor/renamed/task.toml",
                    "[metadata]\ncase = \"C7\"\ncontract = 1\n\n[verifier]\ntimeout_sec = 1\n",
                ),
                ("evals/cases/C1.md", &c1),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [
                (
                    "pi.evals_case_unknown".into(),
                    "evals/harbor/greet".into(),
                    "Harbor task 'evals/harbor/greet' (by its folder name) names case 'greet', which has no evals/cases/greet.md".into(),
                ),
                (
                    "pi.evals_case_unknown".into(),
                    "evals/harbor/renamed".into(),
                    "Harbor task 'evals/harbor/renamed' ([metadata] case) names case 'C7', which has no evals/cases/C7.md".into(),
                ),
                (
                    "pi.evals_case_unknown".into(),
                    "evals/vitest/greet.eval.jsonl".into(),
                    "row 2 of 'evals/vitest/greet.eval.jsonl' names case 'C9', which has no evals/cases/C9.md".into(),
                ),
            ]
        );
        let row = report
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.path == "evals/vitest/greet.eval.jsonl")
            .unwrap();
        assert_eq!(row.span, Some(Span { line: 2, column: 1 }));
    }

    #[test]
    fn evals_case_harbor_folder_name_fallback() {
        let c3 = approved("C3");
        let greet = approved("greet");
        let report = cases_report(
            json!({}),
            &[
                // No [metadata] case: the folder name is the case id.
                ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                // [metadata] case wins over the folder name, in either form.
                (
                    "evals/harbor/hello-mcp/task.toml",
                    "version = \"1.0\"\n\n[metadata]\n# the owner's case\ncase = 'C3' # literal\n\n[verifier]\ntimeout_sec = 1\n",
                ),
                ("evals/cases/C3.md", &c3),
                ("evals/cases/greet.md", &greet),
            ],
        );
        assert!(
            case_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );
        assert_eq!(
            toml_metadata_case("metadata.case = \"C4\"\n").as_deref(),
            Some("C4")
        );
        assert_eq!(toml_metadata_case("[other]\ncase = \"C4\"\n"), None);
        assert_eq!(
            toml_metadata_case("[metadata]\ncase = \"a\\\"b\"\n").as_deref(),
            Some("a\"b")
        );
    }

    #[test]
    fn evals_case_duplicate_fails() {
        let c1 = approved("C1");
        let report = failing_cases_report(
            json!({ "suites": [
                { "type": "vitest", "path": "evals/vitest" },
                { "type": "vitest", "path": "evals/vitest-slow" },
                { "type": "harbor", "path": "evals/harbor" }
            ] }),
            &[
                ("evals/vitest/a.eval.jsonl", "{\"case\":\"C1\"}\n"),
                ("evals/vitest-slow/b.eval.jsonl", "{\"case\":\"C1\"}\n"),
                ("evals/harbor/C1/task.toml", HARBOR_TASK_TOML),
                (
                    "evals/harbor/c1-again/task.toml",
                    "[metadata]\ncase = \"C1\"\n[verifier]\n",
                ),
                ("evals/cases/C1.md", &c1),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [
                (
                    "pi.evals_case_duplicate".into(),
                    "evals/harbor/C1".into(),
                    "case 'C1' has a second implementation: Harbor task 'evals/harbor/C1' (by its folder name) repeats row 1 of 'evals/vitest/a.eval.jsonl'".into(),
                ),
                (
                    "pi.evals_case_duplicate".into(),
                    "evals/harbor/c1-again".into(),
                    "case 'C1' has a second implementation: Harbor task 'evals/harbor/c1-again' ([metadata] case) repeats row 1 of 'evals/vitest/a.eval.jsonl'".into(),
                ),
                (
                    "pi.evals_case_duplicate".into(),
                    "evals/vitest-slow/b.eval.jsonl".into(),
                    "case 'C1' has a second implementation: row 1 of 'evals/vitest-slow/b.eval.jsonl' repeats row 1 of 'evals/vitest/a.eval.jsonl'".into(),
                ),
            ]
        );
    }

    #[test]
    fn evals_case_on_both_runners_fails() {
        let c1 = approved("C1");
        let report = failing_cases_report(
            json!({}),
            &[
                ("evals/vitest/greet.eval.jsonl", "{\"case\":\"C1\"}\n"),
                ("evals/harbor/C1/task.toml", HARBOR_TASK_TOML),
                ("evals/cases/C1.md", &c1),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [(
                "pi.evals_case_duplicate".into(),
                "evals/harbor/C1".into(),
                "case 'C1' has a second implementation: Harbor task 'evals/harbor/C1' (by its folder name) repeats row 1 of 'evals/vitest/greet.eval.jsonl'".into(),
            )]
        );
        let duplicate = report
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.code == "pi.evals_case_duplicate")
            .unwrap();
        assert!(duplicate
            .help
            .as_deref()
            .is_some_and(|help| help.contains("keep one and delete the other")));
    }

    #[test]
    fn evals_case_nested_suites_read_each_row_once() {
        let c1 = approved("C1");
        let report = failing_cases_report(
            json!({ "suites": [
                { "type": "vitest", "path": "evals/vitest" },
                { "type": "vitest", "path": "evals/vitest/slow" }
            ] }),
            &[
                ("evals/vitest/slow/a.eval.jsonl", "{\"case\":\"C1\"}\n{}\n"),
                ("evals/cases/C1.md", &c1),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [(
                "pi.evals_case_row_missing_id".into(),
                "evals/vitest/slow/a.eval.jsonl".into(),
                "row 2 of 'evals/vitest/slow/a.eval.jsonl' has no case".into(),
            )]
        );
    }

    #[test]
    fn evals_case_unapproved_warns() {
        let c1 = draft("C1");
        let c2 = draft("C2");
        // Partly approved still counts as not approved.
        let c3 = case_file("id: C3\ncheck: code\napproved_by: owner\n");
        let report = cases_report(
            json!({}),
            &[
                (
                    "evals/vitest/a.eval.jsonl",
                    "{\"case\":\"C1\"}\n{\"case\":\"C3\"}\n",
                ),
                ("evals/cases/C1.md", &c1),
                // A draft without an implementation is just a draft.
                ("evals/cases/C2.md", &c2),
                ("evals/cases/C3.md", &c3),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [
                (
                    "pi.evals_case_unapproved".into(),
                    "evals/cases/C1.md".into(),
                    "case 'C1' has an implementation but is not approved: approved_by, approved_at, approved_in empty".into(),
                ),
                (
                    "pi.evals_case_unapproved".into(),
                    "evals/cases/C3.md".into(),
                    "case 'C3' has an implementation but is not approved: approved_at, approved_in empty".into(),
                ),
            ]
        );
    }

    #[test]
    fn evals_case_approved_hash_unapproves_an_edited_case() {
        let body = "\n## Situation\nSomething happens.\n";
        let hash = spec::case_approval_hash(body);
        let with_hash = |id: &str, hash: &str| {
            format!(
                "---\nid: {id}\ncheck: code\napproved_by: owner@example.com\n\
                 approved_at: 2026-11-04\napproved_in: msg_1\napproved_hash: {hash}\n---\n"
            )
        };
        // The body as approved, with CRLF and trailing whitespace, and a
        // front matter edited after approval: still approved.
        let matching = format!(
            "{}\r\n## Situation   \r\nSomething happens.\r\n\r\n",
            with_hash("C1", &hash)
                .replace("check: code\n", "check: code\ntitle: Edited later\n")
                .replace('\n', "\r\n")
        );
        // The body changed after approval.
        let edited = format!(
            "{}\n## Situation\nSomething else happens.\n",
            with_hash("C2", &hash)
        );
        // Approved before approved_hash existed.
        let no_hash = approved("C3");
        let malformed = format!("{}{body}", with_hash("C4", "sha256:abc"));
        let report = failing_cases_report(
            json!({}),
            &[
                (
                    "evals/vitest/a.eval.jsonl",
                    "{\"case\":\"C1\"}\n{\"case\":\"C2\"}\n{\"case\":\"C3\"}\n{\"case\":\"C4\"}\n",
                ),
                ("evals/cases/C1.md", &matching),
                ("evals/cases/C2.md", &edited),
                ("evals/cases/C3.md", &no_hash),
                ("evals/cases/C4.md", &malformed),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [
                (
                    "pi.evals_case_invalid".into(),
                    "evals/cases/C4.md".into(),
                    "case file 'evals/cases/C4.md' has approved_hash 'sha256:abc', which is not sha256:<64 hex digits>".into(),
                ),
                (
                    "pi.evals_case_unapproved".into(),
                    "evals/cases/C2.md".into(),
                    "case 'C2' has an implementation but changed since it was approved: its body no longer matches approved_hash".into(),
                ),
                (
                    "pi.evals_case_unapproved".into(),
                    "evals/cases/C4.md".into(),
                    "case 'C4' has an implementation but changed since it was approved: its body no longer matches approved_hash".into(),
                ),
            ]
        );
        let help = report
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.path == "evals/cases/C2.md")
            .and_then(|diagnostic| diagnostic.help.as_deref());
        assert_eq!(
            help,
            Some("have the owner review the case and approve it again: introspection eval approve C2")
        );
    }

    #[test]
    fn evals_case_row_missing_id_fails() {
        let c1 = approved("C1");
        let report = failing_cases_report(
            json!({}),
            &[
                (
                    "evals/vitest/a.eval.jsonl",
                    // Blank lines and non-object lines are left to the runner.
                    "{\"case\":\"C1\"}\n{\"schema_version\":2,\"name\":\"old row\"}\n\nnot json\n{\"case\":\"\"}\n",
                ),
                // Only .eval.jsonl files hold rows.
                ("evals/vitest/fixtures/data.jsonl", "{\"input\":\"hi\"}\n"),
                ("evals/cases/C1.md", &c1),
            ],
        );
        assert_eq!(
            case_diagnostics(&report),
            [
                (
                    "pi.evals_case_row_missing_id".into(),
                    "evals/vitest/a.eval.jsonl".into(),
                    "row 2 of 'evals/vitest/a.eval.jsonl' has no case".into(),
                ),
                (
                    "pi.evals_case_row_missing_id".into(),
                    "evals/vitest/a.eval.jsonl".into(),
                    "row 5 of 'evals/vitest/a.eval.jsonl' has no case".into(),
                ),
            ]
        );
        let lines: Vec<usize> = report
            .diagnostics
            .iter()
            .filter_map(|diagnostic| diagnostic.span.map(|span| span.line))
            .collect();
        assert_eq!(lines, [2, 5]);
    }

    const ONLINE_JUDGE: &str =
        "name: helpful\ninstructions: Did the assistant answer correctly?\nai:\n  model: openai/gpt-5\n";
    const MISSION_JUDGE: &str = "name: booking\ntype: mission\nquestions:\n  requested:\n    instructions: Did the traveller ask for this?\n";

    fn judge_diagnostics(report: &Report) -> Vec<(String, Option<Span>, String)> {
        let mut found: Vec<(String, Option<Span>, String)> = report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "pi.evals_judge_unknown")
            .map(|diagnostic| {
                assert_eq!(diagnostic.severity, Severity::Warning, "{diagnostic:?}");
                (
                    diagnostic.path.clone(),
                    diagnostic.span,
                    diagnostic.message.clone(),
                )
            })
            .collect();
        found.sort_by(|a, b| (&a.0, a.1.map(|s| s.line)).cmp(&(&b.0, b.1.map(|s| s.line))));
        found
    }

    #[test]
    fn evals_judge_unknown_warns() {
        let report = cases_report(
            json!({}),
            &[
                ("judges/helpful.yaml", ONLINE_JUDGE),
                ("judges/booking.yaml", MISSION_JUDGE),
                (
                    "evals/vitest/judges/tone.yaml",
                    ONLINE_JUDGE.replace("helpful", "tone").as_str(),
                ),
                (
                    "evals/vitest/greet.eval.ts",
                    concat!(
                        "import { recipeJudge } from '@introspection-ai/vitest-evals';\n",
                        "const ok = recipeJudge(\"helpful\");\n",
                        "const typo = recipeJudge('helpfull');\n",
                        "const mission = recipeJudge(`booking`);\n",
                        "const file = recipeJudge(\"./evals/vitest/judges/tone.yaml\");\n",
                        "const gone = recipeJudge(\n  \"evals/vitest/judges/missing.yaml\",\n);\n",
                        "// recipeJudge(\"commented\")\n",
                        "const built = recipeJudge(`${prefix}-judge`);\n",
                        "const variable = recipeJudge(name);\n",
                        "const joined = recipeJudge(\"help\" + \"ful\");\n",
                        "const prefixed = recipeJudge('evals/vitest/judges/' + file);\n",
                        "const subject = recipeJudge(\"helpfull\", (run) => run);\n",
                    ),
                ),
                (
                    "evals/lib/judges.ts",
                    "export const j = () => evals.recipeJudge(\"lib-typo\");\n",
                ),
                ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                (
                    "evals/harbor/greet/tests/test.py",
                    concat!(
                        "from introspection_harbor.verifier import judge_reward\n",
                        "ok = judge_reward(\"helpful\")\n",
                        "typo = judge_reward(name='helpfull')\n",
                        "# judge_reward(\"commented\")\n",
                        "built = judge_reward(f\"{prefix}\")\n",
                        "joined = judge_reward(\"help\" + suffix)\n",
                    ),
                ),
                // A Vitest call in a Harbor task is not a Harbor reference.
                (
                    "evals/harbor/greet/tests/helper.ts",
                    "recipeJudge(\"nope\");\n",
                ),
                ("evals/cases/greet.md", &approved("greet")),
            ],
        );
        let line = |line| Some(Span { line, column: 1 });
        assert_eq!(
            judge_diagnostics(&report),
            [
                (
                    "evals/harbor/greet/tests/test.py".into(),
                    line(3),
                    "'evals/harbor/greet/tests/test.py' calls judge_reward(\"helpfull\"), but judges/ has no online judge named 'helpfull'".into(),
                ),
                (
                    "evals/lib/judges.ts".into(),
                    line(1),
                    "'evals/lib/judges.ts' calls recipeJudge(\"lib-typo\"), but judges/ has no online judge named 'lib-typo'".into(),
                ),
                (
                    "evals/vitest/greet.eval.ts".into(),
                    line(3),
                    "'evals/vitest/greet.eval.ts' calls recipeJudge(\"helpfull\"), but judges/ has no online judge named 'helpfull'".into(),
                ),
                (
                    "evals/vitest/greet.eval.ts".into(),
                    line(4),
                    "'evals/vitest/greet.eval.ts' calls recipeJudge(\"booking\"), but judges/ has no online judge named 'booking'".into(),
                ),
                (
                    "evals/vitest/greet.eval.ts".into(),
                    line(6),
                    "'evals/vitest/greet.eval.ts' calls recipeJudge(\"evals/vitest/judges/missing.yaml\"), but 'evals/vitest/judges/missing.yaml' does not exist".into(),
                ),
                (
                    "evals/vitest/greet.eval.ts".into(),
                    line(14),
                    "'evals/vitest/greet.eval.ts' calls recipeJudge(\"helpfull\"), but judges/ has no online judge named 'helpfull'".into(),
                ),
            ]
        );
    }

    #[test]
    fn evals_judge_unknown_skips_unreadable_judges_and_needs_a_declaration() {
        // A judge file that does not parse could hold the name: no name warning.
        let input = evals_recipe(
            Some(json!({})),
            &[
                (".recipeignore", "evals/\nfakes/\n"),
                ("judges/broken.yaml", "name: [\n"),
                ("evals/vitest/a.eval.ts", "recipeJudge(\"helpful\");\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(!report.valid);
        assert!(
            judge_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );
        // No pi.evals: the rule does not run.
        let input = evals_recipe(
            None,
            &[
                (".recipeignore", "evals/\nfakes/\n"),
                ("evals/vitest/a.eval.ts", "recipeJudge(\"helpful\");\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(
            judge_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn evals_case_rules_need_a_declaration() {
        // Every case rule would fire here, but no pi.evals means no layout checks.
        let c1 = draft("C1");
        let input = evals_recipe(
            None,
            &[
                (".recipeignore", "evals/\nfakes/\n"),
                (
                    "evals/vitest/a.eval.jsonl",
                    "{\"case\":\"C1\"}\n{\"case\":\"C1\"}\n{}\n",
                ),
                ("evals/harbor/greet/task.toml", HARBOR_TASK_TOML),
                ("evals/cases/C1.md", &c1),
                ("evals/cases/bad.md", "no front matter\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    }

    #[test]
    fn evals_case_file_fields() {
        let valid_issue = case_file(
            "id: C1\ncheck: code\nissue: 0b6f2c1e-5a4d-4c3b-9a8e-7f6d5c4b3a21\nconversation: { id: conv_1, task_id: task_1, turn: 2 }\n",
        );
        let bad_issue = case_file("id: C2\nissue: ISSUE-12\n");
        let wrong_id = case_file("id: C4\n");
        let bad_check = case_file("id: C5\ncheck: maybe\n");
        let report = failing_cases_report(
            json!({}),
            &[
                ("evals/cases/C1.md", &valid_issue),
                ("evals/cases/C2.md", &bad_issue),
                ("evals/cases/C3.md", &wrong_id),
                ("evals/cases/C5.md", &bad_check),
                ("evals/cases/C6.md", "# no front matter\n"),
                // A Harbor task naming the malformed case finds it by file name.
                ("evals/harbor/C6/task.toml", HARBOR_TASK_TOML),
            ],
        );
        let found = case_diagnostics(&report);
        let summary: Vec<(&str, &str)> = found
            .iter()
            .map(|(code, path, _)| (code.as_str(), path.as_str()))
            .collect();
        assert_eq!(
            summary,
            [
                ("pi.evals_case_invalid", "evals/cases/C2.md"),
                ("pi.evals_case_invalid", "evals/cases/C3.md"),
                ("pi.evals_case_invalid", "evals/cases/C5.md"),
                ("pi.evals_case_invalid", "evals/cases/C6.md"),
            ]
        );
        assert!(
            found[0].2.contains("issue 'ISSUE-12', which is not a UUID"),
            "{found:?}"
        );
        assert!(
            found[1]
                .2
                .contains("has id 'C4', but a case's id is its file name, 'C3'"),
            "{found:?}"
        );
        assert!(
            found[2].2.contains("front matter is not a valid case"),
            "{found:?}"
        );
        assert!(found[3].2.contains("has no YAML front matter"), "{found:?}");
        assert!(is_uuid("0B6F2C1E-5A4D-4C3B-9A8E-7F6D5C4B3A21"));
        assert!(!is_uuid("0b6f2c1e5a4d4c3b9a8e7f6d5c4b3a21"));
    }

    #[test]
    fn evals_cases_path_is_configurable() {
        let c1 = approved("C1");
        let report = cases_report(
            json!({ "cases": "evals/owner-cases" }),
            &[
                ("evals/vitest/a.eval.jsonl", "{\"case\":\"C1\"}\n"),
                ("evals/owner-cases/C1.md", &c1),
                // The default folder is not read once the path is named.
                ("evals/cases/C2.md", "not a case\n"),
            ],
        );
        assert!(
            case_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );

        let report = failing_cases_report(
            json!({ "cases": "evals/owner-cases" }),
            &[("evals/vitest/a.eval.jsonl", "{\"case\":\"C9\"}\n")],
        );
        assert!(
            case_diagnostics(&report)[0]
                .2
                .contains("which has no evals/owner-cases/C9.md"),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn evals_fakes_default_is_the_recipe_root() {
        // Root fakes/ is an eval path for every Recipe, so .recipeignore must
        // exclude it.
        let input = evals_recipe(
            None,
            &[
                (".recipeignore", "evals/\n"),
                ("fakes/hello-mcp/server.ts", "export {};\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert_single(
            &report,
            "pi.evals_not_ignored",
            Severity::Warning,
            "eval path 'fakes' is not excluded by .recipeignore",
        );
        assert_eq!(
            evals_diagnostics(&report)[0].help.as_deref(),
            Some("add a 'fakes/' line to .recipeignore so eval-only files never reach a deployed runtime")
        );

        // Fakes still under evals/ need no override: evals/ covers them, and
        // they are not eval-looking content.
        let input = evals_recipe(
            Some(json!({})),
            &[
                (".recipeignore", "evals/\n"),
                ("evals/fakes/hello-mcp/server.ts", "export {};\n"),
                ("evals/fakes/hello-mcp/scenarios/a.json", "{}\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    }

    /// A redlining Recipe's layout: a draft case file per
    /// Harbor task, named by the task's folder, and no `pi.evals`.
    fn redlining_layout(case: fn(&str) -> String) -> Vec<(String, String)> {
        let task = "schema_version = \"1.4\"\n\n[task]\nname = \"introspection-recipes/redlining-ID\"\n\n[verifier]\ntimeout_sec = 1800.0\n\n[verifier.env]\nOPENAI_API_KEY = \"${OPENAI_API_KEY}\"\n";
        let mut files = vec![(
            ".recipeignore".to_owned(),
            "evals/\neval-runs/\neval-artifacts/\ntests/\n".to_owned(),
        )];
        for id in [
            "s1-t1-g01",
            "s1-t3-g01",
            "s2-t2-g01",
            "s3-t1-g01",
            "s3-t3-g05",
        ] {
            files.push((format!("evals/cases/{id}.md"), case(id)));
            files.push((
                format!("evals/harbor/{id}/task.toml"),
                task.replace("ID", id),
            ));
            files.push((
                format!("evals/harbor/{id}/instruction.md"),
                "Redline it.\n".into(),
            ));
            files.push((
                format!("evals/harbor/{id}/tests/test.sh"),
                "exit 0\n".into(),
            ));
            files.push((
                format!("evals/harbor/{id}/environment/Dockerfile"),
                "FROM scratch\n".into(),
            ));
        }
        files.push((
            "evals/lib/grader/redlining_grader/grading.py".into(),
            "\n".into(),
        ));
        files
    }

    #[test]
    fn evals_case_redlining_layout() {
        let check = |evals: Option<JsonValue>, case: fn(&str) -> String| {
            let files = redlining_layout(case);
            let files: Vec<(&str, &str)> = files
                .iter()
                .map(|(path, content)| (path.as_str(), content.as_str()))
                .collect();
            let report = check_recipe_files(&evals_recipe(evals, &files));
            assert!(report.valid, "{:?}", report.diagnostics);
            report
        };
        // As it is on main: no pi.evals, so nothing to report.
        let report = check(None, draft);
        assert!(
            evals_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );

        // Declaring pi.evals links every task to its case; the drafts warn.
        let report = check(Some(json!({})), draft);
        let found = case_diagnostics(&report);
        assert_eq!(found.len(), 5, "{found:?}");
        assert!(found
            .iter()
            .all(|(code, _, _)| code == "pi.evals_case_unapproved"));
        assert_eq!(evals_diagnostics(&report).len(), 5);

        // Approved, it is clean.
        let report = check(Some(json!({})), approved);
        assert!(
            evals_diagnostics(&report).is_empty(),
            "{:?}",
            report.diagnostics
        );
    }

    #[test]
    fn evals_stray_content_warns() {
        let input = evals_recipe(
            Some(json!({})),
            &[
                (".recipeignore", "evals/\n"),
                ("test/greet.eval.ts", "export {};\n"),
                ("tasks/greet/task.toml", HARBOR_TASK_TOML),
                // Not eval-looking: no [verifier] table, or not a suite file.
                ("tools/task.toml", "name = \"tool\"\n"),
                ("src/greet.eval.tsx", "export {};\n"),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        let mut stray: Vec<(&str, &str)> = evals_diagnostics(&report)
            .iter()
            .map(|diagnostic| {
                assert_eq!(diagnostic.code, "pi.evals_stray_content");
                assert_eq!(diagnostic.severity, Severity::Warning);
                (diagnostic.path.as_str(), diagnostic.message.as_str())
            })
            .collect();
        stray.sort_unstable();
        assert_eq!(
            stray,
            [
                (
                    "tasks/greet/task.toml",
                    "'tasks/greet/task.toml' looks like a Harbor task but is outside every eval path"
                ),
                (
                    "test/greet.eval.ts",
                    "'test/greet.eval.ts' looks like a vitest-evals suite but is outside every eval path"
                ),
            ]
        );

        // Declaring the location makes it an eval path.
        let input = evals_recipe(
            Some(json!({ "suites": [
                { "type": "vitest", "path": "test" },
                { "type": "harbor", "path": "tasks" }
            ] })),
            &[
                (".recipeignore", "test/\ntasks/\nevals/\n"),
                ("test/greet.eval.ts", "export {};\n"),
                ("tasks/greet/task.toml", HARBOR_TASK_TOML),
                ("evals/cases/greet.md", APPROVED_CASE),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
    }

    #[test]
    fn evals_redlining_layout_has_no_errors() {
        let input = evals_recipe(
            None,
            &[
                (".recipeignore", "evals/\nnode_modules/\n"),
                ("evals/README.md", "# Redlining evals\n"),
                ("evals/harbor/nda-mutual/task.toml", HARBOR_TASK_TOML),
                (
                    "evals/harbor/nda-mutual/instruction.md",
                    "Redline the NDA\n",
                ),
                (
                    "evals/harbor/nda-mutual/environment/Dockerfile",
                    "FROM node:22\n",
                ),
                ("evals/harbor/nda-mutual/tests/test.sh", "exit 0\n"),
                ("evals/harbor/msa-vendor/task.toml", HARBOR_TASK_TOML),
                ("evals/harbor/msa-vendor/tests/rubric.json", "{}\n"),
                (
                    "evals/eval-artifacts/2026-10-01/results.json",
                    "{\"score\": 1}\n",
                ),
                ("evals/eval-artifacts/latest/task.toml", HARBOR_TASK_TOML),
            ],
        );
        let report = check_recipe_files(&input);
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(
            report
                .diagnostics
                .iter()
                .all(|diagnostic| !diagnostic.severity.is_error()),
            "{:?}",
            report.diagnostics
        );
    }
}
