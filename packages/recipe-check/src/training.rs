//! Portable validation for a Recipe's training specs: direct-child
//! `training/*.yaml` files whose mapping holds a `train` key.
//!
//! `training/` may also hold a Python project, so any other YAML there is not
//! a spec and is skipped. Only the known fields are checked; an unknown key is
//! never a diagnostic, so a trainer can grow its spec ahead of this checker.

use serde_json::{Map, Value};

use crate::{
    is_yaml_path, parse_recipe_ignore, recipe_ignore_excludes_dir, recipe_ignore_matches,
    span_from_message, AgentLookup, AgentSet, CheckContext, RECIPE_IGNORE,
};

const TRAINING_DIR: &str = "training";
const PROVIDERS: &[&str] = &["fireworks", "tinker", "baseten"];
const METHODS: &[&str] = &["sft", "dpo"];
/// Methods a spec may name that no trainer runs yet.
const RESERVED_METHODS: &[&str] = &["rl", "distill"];
/// A method's own settings block under `train`, allowed only under that method.
const METHOD_BLOCKS: &[&str] = &["dpo", "rl", "distill"];
const DPO_LOSSES: &[&str] = &["sigmoid"];
const RESERVED_DPO_LOSSES: &[&str] = &["ipo", "simpo", "orpo"];
const POSITIVE_INTEGER_FIELDS: &[&str] = &[
    "lora_rank",
    "epochs",
    "batch_size",
    "max_seq_len",
    "max_steps",
    "eval_every",
];

const YAML_MALFORMED: &str = "training.yaml_malformed";
const TRAIN_INVALID: &str = "training.train_invalid";
const PROVIDER_UNKNOWN: &str = "training.provider_unknown";
const METHOD_UNKNOWN: &str = "training.method_unknown";
const METHOD_RESERVED: &str = "training.method_reserved";
const METHOD_MISMATCH: &str = "training.method_mismatch";
const AGENT_UNKNOWN: &str = "training.agent_unknown";
const PATH_MISSING: &str = "training.path_missing";
const PATH_IGNORED: &str = "training.path_ignored";
const FIELD_INVALID: &str = "training.field_invalid";

/// Discover and validate the training specs, returning how many there are.
/// `agents` is `None` when the package could not be read, and then `agent`
/// is not looked up.
pub(super) fn validate_training_specs(
    agents: Option<&AgentSet<()>>,
    ctx: &mut CheckContext,
) -> usize {
    let paths = ctx
        .child_files(TRAINING_DIR)
        .into_iter()
        .filter(|path| is_yaml_path(path))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut count = 0;
    for path in &paths {
        // Unread content cannot be told apart from a non-spec YAML file.
        let Some(content) = ctx.content(path).map(str::to_owned) else {
            continue;
        };
        let parsed: Value = match serde_saphyr::from_str(&content) {
            Ok(value) => value,
            Err(err) => {
                let message = err.to_string();
                ctx.error_at(
                    YAML_MALFORMED,
                    path.as_str(),
                    span_from_message(&message),
                    format!("Training file is not valid YAML: {message}"),
                    Some("fix the YAML syntax"),
                );
                continue;
            }
        };
        let Some(spec) = parsed.as_object().filter(|map| map.contains_key("train")) else {
            continue;
        };
        count += 1;
        validate_spec(spec, path, agents, ctx);
    }
    count
}

fn validate_spec(
    spec: &Map<String, Value>,
    path: &str,
    agents: Option<&AgentSet<()>>,
    ctx: &mut CheckContext,
) {
    validate_agent(spec.get("agent"), path, agents, ctx);
    if let Some(select) = section(spec, "select", path, ctx) {
        for key in ["include", "exclude"] {
            validate_names(select.get(key), &format!("select.{key}"), path, ctx);
        }
        validate_path(select.get("holdout"), "select.holdout", path, ctx);
    }
    if let Some(target) = section(spec, "target", path, ctx) {
        validate_path(target.get("script"), "target.script", path, ctx);
    }
    match spec.get("train") {
        Some(Value::Object(train)) => validate_train(train, path, ctx),
        _ => ctx.error(
            TRAIN_INVALID,
            path,
            "Training spec `train` must be a mapping",
            Some(
                "declare the run under `train:`, for example `provider`, `method` and `base_model`",
            ),
        ),
    }
    if let Some(evaluate) = section(spec, "evaluate", path, ctx) {
        check_number(
            evaluate.get("max_tokens"),
            "evaluate.max_tokens",
            path,
            ctx,
            positive_integer,
            "a positive integer",
        );
        check_number(
            evaluate.get("temperature"),
            "evaluate.temperature",
            path,
            ctx,
            |value| value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0),
            "a number of at least 0",
        );
    }
}

fn validate_train(train: &Map<String, Value>, path: &str, ctx: &mut CheckContext) {
    match train.get("provider") {
        None => {}
        Some(Value::String(provider)) if PROVIDERS.contains(&provider.as_str()) => {}
        Some(provider) => ctx.error(
            PROVIDER_UNKNOWN,
            path,
            format!("Training provider {} is not supported", display(provider)),
            Some("set `train.provider` to `fireworks`, `tinker` or `baseten`"),
        ),
    }
    let method = match train.get("method") {
        None => Some("sft"),
        Some(Value::String(method)) if METHODS.contains(&method.as_str()) => Some(method.as_str()),
        Some(Value::String(method)) if RESERVED_METHODS.contains(&method.as_str()) => {
            ctx.error(
                METHOD_RESERVED,
                path,
                format!("Training method '{method}' is reserved and does not run yet"),
                Some("set `train.method` to `sft` or `dpo`"),
            );
            None
        }
        Some(method) => {
            ctx.warning(
                METHOD_UNKNOWN,
                path,
                format!(
                    "Training method {} is not one of sft or dpo",
                    display(method)
                ),
                Some("set `train.method` to `sft` or `dpo`"),
            );
            None
        }
    };
    for block in METHOD_BLOCKS {
        if train.contains_key(*block) && method.is_some_and(|method| method != *block) {
            ctx.error(
                METHOD_MISMATCH,
                path,
                format!(
                    "Training spec `train.{block}` applies only to `method: {block}`, and this run is `{}`",
                    method.unwrap_or_default()
                ),
                Some("remove the block, or set `train.method` to match it"),
            );
        }
    }
    if method == Some("dpo") {
        match train.get("dpo") {
            None => {}
            Some(Value::Object(dpo)) => validate_dpo(dpo, path, ctx),
            Some(_) => invalid(ctx, path, "train.dpo", "a mapping"),
        }
    }
    match train.get("base_model") {
        None => {}
        Some(Value::String(model)) if !model.trim().is_empty() => {}
        Some(_) => invalid(ctx, path, "train.base_model", "a non-empty string"),
    }
    for key in POSITIVE_INTEGER_FIELDS {
        check_number(
            train.get(*key),
            &format!("train.{key}"),
            path,
            ctx,
            positive_integer,
            "a positive integer",
        );
    }
    check_number(
        train.get("learning_rate"),
        "train.learning_rate",
        path,
        ctx,
        |value| value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0),
        "a positive number",
    );
    check_number(
        train.get("validation_fraction"),
        "train.validation_fraction",
        path,
        ctx,
        |value| value.as_f64().is_some_and(|n| (0.0..1.0).contains(&n)),
        "a number of at least 0 and below 1",
    );
    check_number(
        train.get("seed"),
        "train.seed",
        path,
        ctx,
        Value::is_u64,
        "an integer of at least 0",
    );
}

fn validate_dpo(dpo: &Map<String, Value>, path: &str, ctx: &mut CheckContext) {
    check_number(
        dpo.get("beta"),
        "train.dpo.beta",
        path,
        ctx,
        |value| value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0),
        "a positive number",
    );
    match dpo.get("loss") {
        None => {}
        Some(Value::String(loss)) if DPO_LOSSES.contains(&loss.as_str()) => {}
        Some(Value::String(loss)) if RESERVED_DPO_LOSSES.contains(&loss.as_str()) => ctx.error(
            FIELD_INVALID,
            path,
            format!("Training spec `train.dpo.loss` '{loss}' is reserved and does not run yet"),
            Some("set `train.dpo.loss` to `sigmoid`, or leave it out"),
        ),
        Some(_) => invalid(ctx, path, "train.dpo.loss", "`sigmoid`"),
    }
    if dpo.contains_key("label_smoothing") {
        ctx.error(
            FIELD_INVALID,
            path,
            "Training spec `train.dpo.label_smoothing` is reserved and does not run yet",
            Some("remove `train.dpo.label_smoothing`"),
        );
    }
}

fn validate_agent(
    value: Option<&Value>,
    path: &str,
    agents: Option<&AgentSet<()>>,
    ctx: &mut CheckContext,
) {
    let name = match value {
        None => return,
        Some(Value::String(name)) if !name.trim().is_empty() => name,
        Some(_) => return invalid(ctx, path, "agent", "a non-empty agent name"),
    };
    let Some(agents) = agents else {
        return;
    };
    match agents.lookup(name) {
        AgentLookup::Found(()) => {}
        AgentLookup::Unknown => agents.warn_unknown(path, "Training spec names agent", name, ctx),
        AgentLookup::Missing => ctx.error(
            AGENT_UNKNOWN,
            path,
            format!("Training spec names agent '{name}', which the Recipe does not define"),
            Some("set `agent` to the `name` of one of the Recipe's agents"),
        ),
    }
}

/// An optional mapping under `key`; anything else is reported and skipped.
fn section<'a>(
    spec: &'a Map<String, Value>,
    key: &str,
    path: &str,
    ctx: &mut CheckContext,
) -> Option<&'a Map<String, Value>> {
    match spec.get(key)? {
        Value::Object(map) => Some(map),
        _ => {
            invalid(ctx, path, key, "a mapping");
            None
        }
    }
}

fn validate_names(value: Option<&Value>, field: &str, path: &str, ctx: &mut CheckContext) {
    let Some(value) = value else {
        return;
    };
    let valid = value.as_array().is_some_and(|items| {
        items
            .iter()
            .all(|item| item.as_str().is_some_and(|name| !name.trim().is_empty()))
    });
    if !valid {
        invalid(ctx, path, field, "a list of non-empty strings");
    }
}

/// A Recipe-relative path that must exist. One under a path `.recipeignore`
/// excludes only warns when absent, since a host may snapshot the Recipe
/// without its ignored files.
fn validate_path(value: Option<&Value>, field: &str, path: &str, ctx: &mut CheckContext) {
    let authored = match value {
        None => return,
        Some(Value::String(target)) => target,
        Some(_) => return invalid(ctx, path, field, "a path relative to the Recipe root"),
    };
    // Checked as written: normalizing strips a leading slash, which would let an absolute path pass.
    if authored.starts_with('/') || authored.starts_with('\\') {
        return invalid(ctx, path, field, "a path relative to the Recipe root");
    }
    let target = crate::normalize_relative(authored);
    if target.is_empty() || target.split('/').any(|segment| segment == "..") {
        return invalid(ctx, path, field, "a path relative to the Recipe root");
    }
    if ctx.has_file(&target) {
        return;
    }
    if ctx.has_dir(&target) {
        return ctx.error(
            PATH_MISSING,
            path,
            format!("Training spec `{field}` names '{target}', which is a directory, not a file"),
            Some("point it at a file in the Recipe, relative to the Recipe root"),
        );
    }
    if is_ignored(&target, ctx) {
        ctx.warning(
            PATH_IGNORED,
            path,
            format!("Training spec `{field}` names '{target}', which .recipeignore excludes and the snapshot does not hold, so it was not checked"),
            Some("check with the Recipe's ignored files included to verify the path"),
        );
    } else {
        ctx.error(
            PATH_MISSING,
            path,
            format!("Training spec `{field}` names '{target}', which does not exist"),
            Some("point it at a file in the Recipe, relative to the Recipe root"),
        );
    }
}

fn is_ignored(target: &str, ctx: &CheckContext) -> bool {
    let Some(content) = ctx.content(RECIPE_IGNORE) else {
        return false;
    };
    let patterns = parse_recipe_ignore(content);
    let parent = target.rsplit_once('/').map(|(parent, _)| parent);
    parent.is_some_and(|parent| recipe_ignore_excludes_dir(parent, &patterns))
        || recipe_ignore_matches(target, false, &patterns)
}

fn check_number(
    value: Option<&Value>,
    field: &str,
    path: &str,
    ctx: &mut CheckContext,
    valid: impl Fn(&Value) -> bool,
    expected: &str,
) {
    if value.is_some_and(|value| !valid(value)) {
        invalid(ctx, path, field, expected);
    }
}

fn positive_integer(value: &Value) -> bool {
    value.as_u64().is_some_and(|n| n > 0)
}

fn invalid(ctx: &mut CheckContext, path: &str, field: &str, expected: &str) {
    ctx.error(
        FIELD_INVALID,
        path,
        format!("Training spec `{field}` must be {expected}"),
        None::<&str>,
    );
}

fn display(value: &Value) -> String {
    match value {
        Value::String(value) => format!("'{value}'"),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use crate::{check_recipe_files, Diagnostic, RecipeFile, RecipeFiles, Severity};

    const PACKAGE: &str = r#"{
      "name": "training-test",
      "description": "Training spec validation test",
      "pi": { "agents": ["agents/*.yaml"] }
    }"#;
    const AGENT: &str = r#"name: agent
description: Test agent
model:
  name: test/provider-model
  thinking_level: low
tools: []
skills: []
subagents: []
system_instructions:
  content: Test instructions
"#;
    /// The example Recipes' `.recipeignore`.
    const RECIPE_IGNORE: &str = "evals/\nfakes/\neval-runs/\ntraining/collect/\ntraining/train.py\ntraining/pyproject.toml\ntraining/uv.lock\ntraining/out/\ntraining/.venv/\n";
    const TINKER_SPEC: &str = r#"agent: agent                    # the agent it trains

select:
  include: [router-correct, router-wrong, router-corrected]
  exclude: [router-needs-review]
  holdout: evals/vitest/route-held-out.eval.jsonl

target:
  script: training/router_target.py

train:
  method: sft
  provider: tinker
  base_model: thinkingmachines/Inkling-2-Mini:peft:65536:free
  lora_rank: 8
  epochs: 1
  batch_size: 16
  learning_rate: 1.0e-4
  max_seq_len: 2048
  seed: 0
  validation_fraction: 0.1
  eval_every: 5

evaluate:
  max_tokens: 256
  temperature: 0
"#;
    const MINIMAL: &str = "train:\n  provider: fireworks\n";

    fn fireworks_spec() -> String {
        TINKER_SPEC
            .replace("provider: tinker", "provider: fireworks")
            .replace(
                "thinkingmachines/Inkling-2-Mini:peft:65536:free",
                "accounts/fireworks/models/muse-glimmer-30b",
            )
    }

    /// The example Recipes' tree under `training/` and `evals/`, with `spec`
    /// as `training/prompt-router.yaml`.
    fn example(spec: &str) -> Vec<(String, Option<String>)> {
        let mut files: Vec<(String, Option<String>)> = vec![
            (".recipeignore".into(), Some(RECIPE_IGNORE.into())),
            ("training/prompt-router.yaml".into(), Some(spec.into())),
        ];
        for path in [
            "evals/vitest/route-held-out.eval.jsonl",
            "training/collect/__init__.py",
            "training/collect/common.py",
            "training/collect/label.py",
            "training/collect/send.py",
            "training/pyproject.toml",
            "training/router_target.py",
            "training/train.py",
            "training/uv.lock",
        ] {
            files.push((path.into(), None));
        }
        files
    }

    fn snapshot(extra: &[(String, Option<String>)]) -> RecipeFiles {
        let mut files = vec![
            RecipeFile::new("package.json", PACKAGE),
            RecipeFile::new("agents/agent.yaml", AGENT),
        ];
        files.extend(extra.iter().map(|(path, content)| match content {
            Some(content) => RecipeFile::new(path.as_str(), content.as_str()),
            None => RecipeFile::unread(path.as_str()),
        }));
        RecipeFiles {
            files,
            directories: Vec::new(),
        }
    }

    fn spec(content: &str) -> Vec<(String, Option<String>)> {
        vec![("training/spec.yaml".into(), Some(content.into()))]
    }

    fn training_diagnostics(extra: &[(String, Option<String>)]) -> Vec<Diagnostic> {
        check_recipe_files(&snapshot(extra))
            .diagnostics
            .into_iter()
            .filter(|diagnostic| diagnostic.code.starts_with("training."))
            .collect()
    }

    fn codes(extra: &[(String, Option<String>)]) -> Vec<String> {
        training_diagnostics(extra)
            .into_iter()
            .map(|diagnostic| diagnostic.code)
            .collect()
    }

    #[test]
    fn the_example_specs_check_clean() {
        for spec in [TINKER_SPEC.to_owned(), fireworks_spec()] {
            let report = check_recipe_files(&snapshot(&example(&spec)));
            assert!(report.valid, "{:?}", report.diagnostics);
            assert!(
                report
                    .diagnostics
                    .iter()
                    .all(|diagnostic| !diagnostic.code.starts_with("training.")),
                "{:?}",
                report.diagnostics
            );
            assert_eq!(report.resources.get("training"), Some(&1));
        }
    }

    #[test]
    fn a_missing_path_under_recipeignore_only_warns() {
        let files: Vec<_> = example(TINKER_SPEC)
            .into_iter()
            .filter(|(path, _)| !path.starts_with("evals/"))
            .collect();
        let report = check_recipe_files(&snapshot(&files));
        assert!(report.valid, "{:?}", report.diagnostics);
        let diagnostics = training_diagnostics(&files);
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.path_ignored");
        assert_eq!(diagnostics[0].severity, Severity::Warning);
        assert_eq!(diagnostics[0].path, "training/prompt-router.yaml");
    }

    #[test]
    fn a_bad_provider_is_an_error() {
        let diagnostics = training_diagnostics(&spec("train:\n  provider: openai\n"));
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.provider_unknown");
        assert_eq!(diagnostics[0].severity, Severity::Error);
        assert_eq!(diagnostics[0].path, "training/spec.yaml");
    }

    #[test]
    fn an_unknown_method_is_a_warning() {
        let diagnostics = training_diagnostics(&spec("train:\n  method: ppo\n"));
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.method_unknown");
        assert_eq!(diagnostics[0].severity, Severity::Warning);
    }

    #[test]
    fn a_reserved_method_is_an_error() {
        for method in ["rl", "distill"] {
            let diagnostics = training_diagnostics(&spec(&format!("train:\n  method: {method}\n")));
            assert_eq!(diagnostics.len(), 1, "{method}: {diagnostics:?}");
            assert_eq!(diagnostics[0].code, "training.method_reserved");
            assert_eq!(diagnostics[0].severity, Severity::Error);
        }
    }

    #[test]
    fn baseten_is_a_provider() {
        assert!(codes(&spec(
            "train:\n  provider: baseten\n  base_model: org/model\n"
        ))
        .is_empty());
    }

    #[test]
    fn a_dpo_spec_checks_clean() {
        let dpo = fireworks_spec()
            .replace(
                "method: sft",
                "method: dpo\n  dpo:\n    beta: 0.1\n    loss: sigmoid",
            )
            .replace("learning_rate: 1.0e-4", "learning_rate: 1.0e-5");
        let mut files = example(&fireworks_spec());
        files.push(("training/prompt-router-dpo.yaml".into(), Some(dpo)));
        let report = check_recipe_files(&snapshot(&files));
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(training_diagnostics(&files).is_empty());
        assert_eq!(report.resources.get("training"), Some(&2));
    }

    #[test]
    fn each_spec_is_checked_on_its_own() {
        let files = vec![
            (
                "training/router-sft.yaml".to_owned(),
                Some("train:\n  provider: tinker\n".to_owned()),
            ),
            (
                "training/router-dpo.yaml".to_owned(),
                Some("train:\n  method: dpo\n  dpo:\n    beta: 0\n".to_owned()),
            ),
        ];
        let diagnostics = training_diagnostics(&files);
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].path, "training/router-dpo.yaml");
        assert!(diagnostics[0].message.contains("`train.dpo.beta`"));
    }

    #[test]
    fn a_method_block_needs_its_method() {
        for yaml in [
            "train:\n  dpo:\n    beta: 0.1\n",
            "train:\n  method: sft\n  dpo:\n    beta: 0.1\n",
            "train:\n  method: dpo\n  rl:\n    group_size: 8\n",
        ] {
            assert_eq!(codes(&spec(yaml)), ["training.method_mismatch"], "{yaml}");
        }
    }

    #[test]
    fn dpo_settings_are_checked() {
        for (yaml, needle) in [
            ("beta: -1", "`train.dpo.beta`"),
            ("beta: '0.1'", "`train.dpo.beta`"),
            ("loss: hinge", "`train.dpo.loss`"),
            ("loss: ipo", "reserved"),
            ("label_smoothing: 0.1", "reserved"),
        ] {
            let diagnostics = training_diagnostics(&spec(&format!(
                "train:\n  method: dpo\n  dpo:\n    {yaml}\n"
            )));
            assert_eq!(diagnostics.len(), 1, "{yaml}: {diagnostics:?}");
            assert_eq!(diagnostics[0].code, "training.field_invalid", "{yaml}");
            assert!(
                diagnostics[0].message.contains(needle),
                "{yaml}: {}",
                diagnostics[0].message
            );
        }
        assert_eq!(
            codes(&spec("train:\n  method: dpo\n  dpo: 0.1\n")),
            ["training.field_invalid"]
        );
    }

    #[test]
    fn train_must_be_a_mapping() {
        for train in ["train: sft\n", "train: [sft]\n", "train:\n"] {
            assert_eq!(codes(&spec(train)), ["training.train_invalid"], "{train}");
        }
    }

    #[test]
    fn the_agent_must_be_defined() {
        let diagnostics = training_diagnostics(&spec(&format!("agent: router\n{MINIMAL}")));
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.agent_unknown");
        assert!(diagnostics[0].message.contains("'router'"));
        assert!(codes(&spec(&format!("agent: agent\n{MINIMAL}"))).is_empty());
    }

    #[test]
    fn a_missing_target_script_is_an_error() {
        let diagnostics = training_diagnostics(&spec(&format!(
            "target:\n  script: training/router_target.py\n{MINIMAL}"
        )));
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.path_missing");
        assert_eq!(diagnostics[0].severity, Severity::Error);
        assert!(diagnostics[0].message.contains("target.script"));
    }

    #[test]
    fn an_absolute_path_is_refused_even_when_the_relative_file_exists() {
        let mut files = spec(&format!(
            "target:\n  script: /training/router_target.py\n{MINIMAL}"
        ));
        files.push(("training/router_target.py".into(), Some(String::new())));
        let diagnostics = training_diagnostics(&files);
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.field_invalid");
        assert!(diagnostics[0].message.contains("target.script"));
    }

    #[test]
    fn a_directory_is_not_a_training_input() {
        let diagnostics =
            training_diagnostics(&spec(&format!("target:\n  script: training\n{MINIMAL}")));
        assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
        assert_eq!(diagnostics[0].code, "training.path_missing");
        assert!(diagnostics[0].message.contains("a directory"));
    }

    #[test]
    fn unknown_keys_pass() {
        assert!(codes(&spec(
            "notes: anything\nselect:\n  sample: 10\ntrain:\n  provider: tinker\n  warmup_steps: 3\n  schedule: { kind: cosine }\nevaluate:\n  top_p: 0.9\n"
        ))
        .is_empty());
    }

    #[test]
    fn yaml_without_train_is_not_a_spec() {
        let files = vec![
            (
                "training/config.yaml".to_owned(),
                Some("provider: nobody\nagent: missing\n".to_owned()),
            ),
            (
                "training/list.yml".to_owned(),
                Some("- a\n- b\n".to_owned()),
            ),
            (
                "training/nested/spec.yaml".to_owned(),
                Some("train: sft\n".to_owned()),
            ),
        ];
        let report = check_recipe_files(&snapshot(&files));
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
        assert_eq!(report.resources.get("training"), None);
    }

    #[test]
    fn known_fields_are_typed() {
        for (field, yaml) in [
            ("select", "select: [a]\n"),
            ("select.include", "select:\n  include: [a, '']\n"),
            ("select.exclude", "select:\n  exclude: a\n"),
            ("select.holdout", "select:\n  holdout: ../outside.jsonl\n"),
            ("target.script", "target:\n  script: 3\n"),
            ("train.base_model", "train:\n  base_model: ''\n"),
            ("train.lora_rank", "train:\n  lora_rank: 0\n"),
            ("train.epochs", "train:\n  epochs: 1.5\n"),
            ("train.batch_size", "train:\n  batch_size: -1\n"),
            ("train.max_seq_len", "train:\n  max_seq_len: '2048'\n"),
            ("train.max_steps", "train:\n  max_steps: 0\n"),
            ("train.eval_every", "train:\n  eval_every: 0\n"),
            ("train.learning_rate", "train:\n  learning_rate: 0\n"),
            (
                "train.validation_fraction",
                "train:\n  validation_fraction: 1\n",
            ),
            ("train.seed", "train:\n  seed: -1\n"),
            (
                "evaluate.max_tokens",
                "train: {}\nevaluate:\n  max_tokens: 0\n",
            ),
            (
                "evaluate.temperature",
                "train: {}\nevaluate:\n  temperature: -0.5\n",
            ),
        ] {
            let content = if yaml.contains("train") {
                yaml.to_owned()
            } else {
                format!("{yaml}train: {{}}\n")
            };
            let diagnostics = training_diagnostics(&spec(&content));
            assert_eq!(diagnostics.len(), 1, "{field}: {diagnostics:?}");
            assert_eq!(diagnostics[0].code, "training.field_invalid", "{field}");
            assert!(
                diagnostics[0].message.contains(&format!("`{field}`")),
                "{field}: {}",
                diagnostics[0].message
            );
        }
    }

    #[test]
    fn malformed_yaml_is_an_error() {
        assert_eq!(codes(&spec("train: [\n")), ["training.yaml_malformed"]);
    }
}
