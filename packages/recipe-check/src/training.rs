//! Validation for Recipe training specs, direct-child `training/*.yaml`.
//!
//! A spec says how a Recipe's annotated conversations become training data
//! for one of its agents, and how that model is trained. The checker owns the
//! authored shape only; reading datasets, building rows and calling a training
//! provider belong to the platform. Anything provider-specific sits under
//! `train.options.<provider>`, which the provider adapter validates at run
//! time, so the checker reads no further than its key.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::judges::{is_portable_name, reject_unknown_fields};
use crate::{
    online_judge_names, package_path_problem, parse_recipe_ignore, recipe_ignore_excludes_file,
    AgentLookup, AgentSet, CheckContext, RECIPE_IGNORE,
};

const TRAINING_DIR: &str = "training";
const DEFAULT_AGENT: &str = "agent";
const DEFAULT_TARGET: &str = "reply";

const TOP_LEVEL_FIELDS: &[&str] = &["agent", "evaluate", "select", "target", "train"];
const SELECT_FIELDS: &[&str] = &["exclude", "holdout", "include"];
const TARGET_FIELDS: &[&str] = &["script"];
const TRAIN_FIELDS: &[&str] = &[
    "base_model",
    "batch_size",
    "checkpoint_every",
    "dpo",
    "epochs",
    "learning_rate",
    "lora_rank",
    "max_seq_len",
    "max_steps",
    "method",
    "options",
    "provider",
    "rl",
    "seed",
    "validation_fraction",
];
const DPO_FIELDS: &[&str] = &["beta"];
const RL_FIELDS: &[&str] = &["group_size", "max_completion_tokens", "reward"];
const REWARD_FIELDS: &[&str] = &["judge", "script"];
const EVALUATE_FIELDS: &[&str] = &["max_tokens", "temperature"];
const METHODS: &[&str] = &["sft", "dpo", "rl"];
const PROVIDERS: &[&str] = &["fireworks", "tinker"];

const INVALID: &str = "training.invalid";
const UNKNOWN_FIELD: &str = "training.unknown_field";
const NAME_INVALID: &str = "training.name_invalid";
const NAME_DUPLICATE: &str = "training.name_duplicate";
const AGENT_UNKNOWN: &str = "training.agent_unknown";
const PATH_INVALID: &str = "training.path_invalid";
const PATH_MISSING: &str = "training.path_missing";
const JUDGE_UNKNOWN: &str = "training.judge_unknown";
const IGNORED: &str = "training.ignored";
const IGNORE_UNREADABLE: &str = "training.recipeignore_unreadable";

const LABELS_HELP: &str = "list dataset labels, such as include: [good-reply]";

/// Discover and validate direct-child `training/*.yaml` and `training/*.yml`.
///
/// `agents` is `None` when the package could not be read, and then the agent a
/// spec names is not checked. Returns the number of discovered specs.
pub(super) fn validate_training(agents: Option<&AgentSet<()>>, ctx: &mut CheckContext) -> usize {
    let paths = ctx
        .child_files(TRAINING_DIR)
        .into_iter()
        .filter(|path| crate::is_yaml_path(path))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if paths.is_empty() {
        return 0;
    }
    let judges = online_judge_names(ctx);
    let mut first_by_name = BTreeMap::<String, String>::new();
    for path in &paths {
        let name = spec_name(path);
        if !is_portable_name(name) {
            ctx.error(
                NAME_INVALID,
                path.clone(),
                format!(
                    "Training spec name '{name}', its file name, must use lowercase kebab-case"
                ),
                Some("rename the file with lowercase ASCII letters, digits and single hyphens"),
            );
        } else if let Some(first) = first_by_name.get(name) {
            ctx.error(
                NAME_DUPLICATE,
                path.clone(),
                format!("Training spec '{name}' is already declared in {first}"),
                Some("keep one of the .yaml and .yml files"),
            );
        } else {
            first_by_name.insert(name.to_owned(), path.clone());
        }
        if let Some((_, map)) = crate::read_yaml_mapping(path, "training", "Training spec", ctx) {
            SpecCheck {
                path,
                agents,
                judges: judges.as_ref(),
                ctx,
            }
            .spec(&map);
        }
    }
    validate_shipped(&paths, ctx);
    paths.len()
}

/// The spec's name: its file name without the extension.
fn spec_name(path: &str) -> &str {
    let file = path.rsplit('/').next().unwrap_or(path);
    file.rsplit_once('.').map_or(file, |(stem, _)| stem)
}

/// A spec ships with the Recipe, so `.recipeignore` must not leave it out.
/// The scripts and holdout it names may be left out: training reads the
/// repository at the Recipe's commit, not the materialized runtime.
fn validate_shipped(paths: &[String], ctx: &mut CheckContext) {
    if !ctx.has_file(RECIPE_IGNORE) {
        return;
    }
    let Some(content) = ctx.content(RECIPE_IGNORE) else {
        ctx.warning(
            IGNORE_UNREADABLE,
            RECIPE_IGNORE,
            ".recipeignore content was not provided, so training spec exclusion was not checked",
            Some("supply .recipeignore content to the validator"),
        );
        return;
    };
    let patterns = parse_recipe_ignore(content);
    for path in paths {
        if recipe_ignore_excludes_file(path, &patterns) {
            ctx.warning(
                IGNORED,
                path.clone(),
                format!("Training spec '{path}' is excluded by .recipeignore, so it does not ship with the Recipe"),
                Some("exclude only the tooling beside the spec, such as training/out/, never training/ or *.yaml"),
            );
        }
    }
}

/// A number rule for one field.
#[derive(Clone, Copy)]
enum Number {
    PositiveInteger,
    NonNegativeInteger,
    Positive,
    NonNegative,
    Fraction,
}

impl Number {
    fn accepts(self, value: &Value) -> bool {
        match self {
            Self::PositiveInteger => value.as_u64().is_some_and(|n| n > 0),
            Self::NonNegativeInteger => value.as_u64().is_some(),
            Self::Positive => finite(value).is_some_and(|n| n > 0.0),
            Self::NonNegative => finite(value).is_some_and(|n| n >= 0.0),
            Self::Fraction => finite(value).is_some_and(|n| (0.0..1.0).contains(&n)),
        }
    }

    const fn describe(self) -> &'static str {
        match self {
            Self::PositiveInteger => "a positive integer",
            Self::NonNegativeInteger => "a non-negative integer",
            Self::Positive => "a positive number",
            Self::NonNegative => "a number of 0 or more",
            Self::Fraction => "a number from 0 up to, but not including, 1",
        }
    }
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite())
}

/// An absent key and an explicit `null` both mean "use the default".
fn present<'v>(map: &'v Map<String, Value>, key: &str) -> Option<&'v Value> {
    map.get(key).filter(|value| !value.is_null())
}

struct SpecCheck<'a> {
    path: &'a str,
    agents: Option<&'a AgentSet<()>>,
    judges: Option<&'a BTreeSet<String>>,
    ctx: &'a mut CheckContext,
}

impl SpecCheck<'_> {
    fn spec(&mut self, map: &Map<String, Value>) {
        self.fields(map, TOP_LEVEL_FIELDS, "Training spec");
        self.agent(present(map, "agent"));
        match present(map, "select") {
            None => self.invalid(
                "Training spec must declare `select` with an `include` list",
                Some(LABELS_HELP),
            ),
            Some(select) => self.select(select),
        }
        if let Some(target) = present(map, "target") {
            self.target(target);
        }
        if let Some(train) = present(map, "train") {
            self.train(train);
        }
        if let Some(evaluate) = present(map, "evaluate") {
            if let Some(evaluate) = self.mapping(evaluate, "evaluate") {
                self.fields(evaluate, EVALUATE_FIELDS, "Training spec `evaluate`");
                self.number(evaluate, "evaluate", "max_tokens", Number::PositiveInteger);
                self.number(evaluate, "evaluate", "temperature", Number::NonNegative);
            }
        }
    }

    fn invalid(&mut self, message: impl Into<String>, help: Option<&str>) {
        self.ctx.error(INVALID, self.path, message, help);
    }

    fn fields(&mut self, map: &Map<String, Value>, known: &[&str], label: &str) {
        reject_unknown_fields(map, known, UNKNOWN_FIELD, label, self.path, self.ctx);
    }

    fn mapping<'v>(&mut self, value: &'v Value, field: &str) -> Option<&'v Map<String, Value>> {
        let map = value.as_object();
        if map.is_none() {
            self.invalid(format!("Training spec `{field}` must be a mapping"), None);
        }
        map
    }

    fn string<'v>(&mut self, value: &'v Value, field: &str) -> Option<&'v str> {
        let text = value.as_str().filter(|text| !text.trim().is_empty());
        if text.is_none() {
            self.invalid(
                format!("Training spec `{field}` must be a non-empty string"),
                None,
            );
        }
        text
    }

    fn number(&mut self, map: &Map<String, Value>, parent: &str, key: &str, rule: Number) {
        if let Some(value) = present(map, key).filter(|value| !rule.accepts(value)) {
            self.invalid(
                format!(
                    "Training spec `{parent}.{key}` must be {}, not {value}",
                    rule.describe()
                ),
                None,
            );
        }
    }

    fn one_of(&mut self, value: &Value, field: &str, allowed: &[&str]) -> Option<String> {
        let chosen = value.as_str().filter(|text| allowed.contains(text));
        if chosen.is_none() {
            self.invalid(
                format!(
                    "Training spec `{field}` must be one of {}, not {value}",
                    allowed.join(", ")
                ),
                None,
            );
        }
        chosen.map(str::to_owned)
    }

    fn agent(&mut self, value: Option<&Value>) {
        let name = match value {
            None => DEFAULT_AGENT,
            Some(value) => match self.string(value, "agent") {
                Some(name) => name,
                None => return,
            },
        };
        let Some(agents) = self.agents else { return };
        match agents.lookup(name) {
            AgentLookup::Found(_) => {}
            AgentLookup::Unknown => agents.warn_unknown(
                self.path,
                &format!("Training spec '{}' trains agent", self.path),
                name,
                self.ctx,
            ),
            AgentLookup::Missing => self.ctx.error(
                AGENT_UNKNOWN,
                self.path,
                format!("Training spec trains agent '{name}', which the Recipe does not declare"),
                Some("name an agent from agents/ by its `name`; `agent` defaults to \"agent\""),
            ),
        }
    }

    fn select(&mut self, value: &Value) {
        let Some(select) = self.mapping(value, "select") else {
            return;
        };
        self.fields(select, SELECT_FIELDS, "Training spec `select`");
        let include = match present(select, "include") {
            None => {
                self.invalid(
                    "Training spec `select.include` is required",
                    Some(LABELS_HELP),
                );
                BTreeSet::new()
            }
            Some(include) => self.labels(include, "select.include", true),
        };
        let exclude = present(select, "exclude")
            .map(|exclude| self.labels(exclude, "select.exclude", false))
            .unwrap_or_default();
        for label in include.intersection(&exclude) {
            self.invalid(
                format!("Training spec label '{label}' is in both `select.include` and `select.exclude`"),
                Some("keep the label in one list"),
            );
        }
        if let Some(holdout) = present(select, "holdout") {
            self.file(holdout, "select.holdout", None);
        }
    }

    fn labels(&mut self, value: &Value, field: &str, required: bool) -> BTreeSet<String> {
        let labels = value.as_array().and_then(|items| {
            items
                .iter()
                .map(|item| item.as_str().filter(|label| !label.trim().is_empty()))
                .collect::<Option<BTreeSet<_>>>()
        });
        match labels {
            Some(labels) if !(required && labels.is_empty()) => {
                labels.into_iter().map(str::to_owned).collect()
            }
            _ => {
                let what = if required {
                    "a non-empty list"
                } else {
                    "a list"
                };
                self.invalid(
                    format!("Training spec `{field}` must be {what} of non-empty label strings"),
                    Some(LABELS_HELP),
                );
                BTreeSet::new()
            }
        }
    }

    fn target(&mut self, value: &Value) {
        if let Some(target) = value.as_str() {
            if target != DEFAULT_TARGET {
                self.invalid(
                    format!("Training spec `target` must be \"reply\" or {{script: <path>}}, not '{target}'"),
                    Some("omit `target` to train on the agent's reply, or name a Python script that builds each row"),
                );
            }
            return;
        }
        let Some(target) = self.mapping(value, "target") else {
            return;
        };
        self.fields(target, TARGET_FIELDS, "Training spec `target`");
        match present(target, "script") {
            Some(script) => self.file(script, "target.script", Some(".py")),
            None => self.invalid(
                "Training spec `target` mapping must name a `script`",
                Some("for example: target: {script: training/rows.py}"),
            ),
        }
    }

    /// A Recipe-relative file that must exist in the snapshot, with
    /// `extension` when one is required.
    fn file(&mut self, value: &Value, field: &str, extension: Option<&str>) {
        let Some(raw) = self.string(value, field) else {
            return;
        };
        let reason = package_path_problem(raw).or_else(|| {
            extension
                .filter(|extension| !raw.ends_with(extension))
                .map(|_| "must name a Python (.py) file")
        });
        if let Some(reason) = reason {
            self.ctx.error(
                PATH_INVALID,
                self.path,
                format!("Training spec `{field}` {reason}: '{raw}'"),
                Some("use a path relative to the Recipe root, with / separators and no '..'"),
            );
            return;
        }
        let relative = crate::normalize_relative(raw);
        if !self.ctx.has_file(&relative) {
            self.ctx.error(
                PATH_MISSING,
                self.path,
                format!("Training spec `{field}` names '{relative}', which does not exist"),
                Some("commit the file, or fix the path; it is read from the Recipe root"),
            );
        }
    }

    fn train(&mut self, value: &Value) {
        let Some(train) = self.mapping(value, "train") else {
            return;
        };
        self.fields(train, TRAIN_FIELDS, "Training spec `train`");
        let method = match present(train, "method") {
            None => Some("sft".to_owned()),
            Some(method) => self.one_of(method, "train.method", METHODS),
        };
        let provider = present(train, "provider")
            .and_then(|value| self.one_of(value, "train.provider", PROVIDERS));
        let base_model = present(train, "base_model");
        if let Some(base_model) = base_model {
            self.string(base_model, "train.base_model");
        }
        if provider.as_deref() == Some("tinker") && base_model.is_none() {
            self.invalid(
                "Training spec with `train.provider: tinker` must set `train.base_model`",
                Some("Tinker has no chat API, so the agent's ai.model cannot name the base; set one such as Qwen/Qwen3-8B"),
            );
        }
        for (key, rule) in [
            ("lora_rank", Number::PositiveInteger),
            ("epochs", Number::PositiveInteger),
            ("batch_size", Number::PositiveInteger),
            ("max_steps", Number::PositiveInteger),
            ("max_seq_len", Number::PositiveInteger),
            ("checkpoint_every", Number::PositiveInteger),
            ("seed", Number::NonNegativeInteger),
            ("learning_rate", Number::Positive),
            ("validation_fraction", Number::Fraction),
        ] {
            self.number(train, "train", key, rule);
        }
        self.method_blocks(train, method.as_deref());
        if let Some(options) = present(train, "options") {
            self.options(options);
        }
    }

    /// `train.dpo` and `train.rl` tune one method each; `rl` needs a reward.
    /// An invalid `method` was already reported, so it checks neither.
    fn method_blocks(&mut self, train: &Map<String, Value>, method: Option<&str>) {
        let Some(method) = method else { return };
        if let Some(dpo) = present(train, "dpo") {
            if method != "dpo" {
                self.wrong_method("dpo", method);
            } else if let Some(dpo) = self.mapping(dpo, "train.dpo") {
                self.fields(dpo, DPO_FIELDS, "Training spec `train.dpo`");
                self.number(dpo, "train.dpo", "beta", Number::Positive);
            }
        }
        let rl = present(train, "rl");
        if method != "rl" {
            if rl.is_some() {
                self.wrong_method("rl", method);
            }
            return;
        }
        let Some(rl) = rl else {
            self.reward(None);
            return;
        };
        let Some(rl) = self.mapping(rl, "train.rl") else {
            return;
        };
        self.fields(rl, RL_FIELDS, "Training spec `train.rl`");
        self.number(rl, "train.rl", "group_size", Number::PositiveInteger);
        self.number(
            rl,
            "train.rl",
            "max_completion_tokens",
            Number::PositiveInteger,
        );
        self.reward(present(rl, "reward"));
    }

    fn wrong_method(&mut self, block: &str, method: &str) {
        self.invalid(
            format!("Training spec `train.{block}` applies only when `train.method` is {block}, not {method}"),
            Some("remove the block, or change train.method"),
        );
    }

    fn reward(&mut self, value: Option<&Value>) {
        const HELP: &str =
            "set exactly one of train.rl.reward.judge (an online judge) and train.rl.reward.script";
        let Some(reward) = value.and_then(|value| self.mapping(value, "train.rl.reward")) else {
            if value.is_none() {
                self.invalid(
                    "Training spec with `train.method: rl` must set `train.rl.reward`",
                    Some(HELP),
                );
            }
            return;
        };
        self.fields(reward, REWARD_FIELDS, "Training spec `train.rl.reward`");
        match (present(reward, "judge"), present(reward, "script")) {
            (Some(judge), None) => self.judge(judge),
            (None, Some(script)) => self.file(script, "train.rl.reward.script", Some(".py")),
            _ => self.invalid(
                "Training spec `train.rl.reward` must set exactly one of `judge` and `script`",
                Some(HELP),
            ),
        }
    }

    fn judge(&mut self, value: &Value) {
        let Some(name) = self.string(value, "train.rl.reward.judge") else {
            return;
        };
        // An unreadable judge could hold the name; judges/ reports it.
        let Some(judges) = self.judges else { return };
        if !judges.contains(name) {
            self.ctx.error(
                JUDGE_UNKNOWN,
                self.path,
                format!("Training spec rewards with judge '{name}', but judges/ has no online judge of that name"),
                Some("name an online judge defined in judges/"),
            );
        }
    }

    /// Provider passthrough: each key is a provider and each value a mapping;
    /// its contents belong to the provider adapter.
    fn options(&mut self, value: &Value) {
        let Some(options) = self.mapping(value, "train.options") else {
            return;
        };
        self.fields(options, PROVIDERS, "Training spec `train.options`");
        for (provider, value) in options {
            if PROVIDERS.contains(&provider.as_str()) && !value.is_object() {
                self.invalid(
                    format!("Training spec `train.options.{provider}` must be a mapping"),
                    None,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{check_recipe_files, Diagnostic, RecipeFile, RecipeFiles, Severity};

    const PACKAGE: &str = r#"{
      "name": "training-test",
      "description": "Training validation test",
      "pi": { "agents": ["agents/*.yaml"] }
    }"#;
    const AGENT: &str = "name: agent\nmodel:\n  name: test/provider-model\n";
    const ROUTER: &str = "name: router\nmodel:\n  name: test/provider-model\n";
    const JUDGE: &str =
        "name: helpful\ninstructions: Grade the reply.\nai:\n  model: openai/gpt-5\n";
    const MINIMAL: &str = "select:\n  include: [good-reply]\n";
    const FULL: &str = r#"agent: router
select:
  include: [router-correct, router-corrected]
  exclude: [router-needs-review]
  holdout: evals/vitest/held-out.eval.jsonl
target:
  script: training/rows.py
train:
  method: dpo
  provider: tinker
  base_model: Qwen/Qwen3-8B
  lora_rank: 8
  epochs: 1
  batch_size: 16
  max_steps: null
  learning_rate: 1.0e-4
  max_seq_len: 4096
  seed: 0
  validation_fraction: 0.1
  checkpoint_every: 50
  dpo:
    beta: 0.1
  options:
    tinker:
      renderer: null
      nested: {any: [1, two, {three: true}]}
    fireworks: {}
evaluate:
  max_tokens: 256
  temperature: 0
"#;

    fn snapshot(extra: &[(&str, &str)]) -> RecipeFiles {
        let mut files = vec![
            RecipeFile::new("package.json", PACKAGE),
            RecipeFile::new("agents/agent.yaml", AGENT),
            RecipeFile::new("agents/router.yaml", ROUTER),
            RecipeFile::new("judges/helpful.yaml", JUDGE),
            RecipeFile::new("training/rows.py", "def build(row): ...\n"),
            RecipeFile::new("training/reward.py", "def reward(row): ...\n"),
            RecipeFile::new("evals/vitest/held-out.eval.jsonl", "{}\n"),
            RecipeFile::new(".recipeignore", "evals/\nfakes/\n"),
        ];
        files.extend(
            extra
                .iter()
                .map(|(path, content)| RecipeFile::new(*path, *content)),
        );
        RecipeFiles {
            files,
            directories: Vec::new(),
        }
    }

    fn diagnostics(files: &[(&str, &str)]) -> Vec<Diagnostic> {
        check_recipe_files(&snapshot(files))
            .diagnostics
            .into_iter()
            .filter(|diagnostic| diagnostic.code.starts_with("training."))
            .collect()
    }

    fn codes(spec: &str) -> Vec<String> {
        diagnostics(&[("training/spec.yaml", spec)])
            .into_iter()
            .map(|diagnostic| diagnostic.code)
            .collect()
    }

    fn messages(spec: &str) -> Vec<String> {
        diagnostics(&[("training/spec.yaml", spec)])
            .into_iter()
            .map(|diagnostic| diagnostic.message)
            .collect()
    }

    #[test]
    fn accepts_a_minimal_and_a_full_spec() {
        let none = check_recipe_files(&snapshot(&[]));
        assert!(none.valid, "{:?}", none.diagnostics);
        assert!(!none.resources.contains_key("training"));

        let report = check_recipe_files(&snapshot(&[
            ("training/good-replies.yaml", MINIMAL),
            ("training/prompt-router.yml", FULL),
        ]));
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
        assert_eq!(report.resources.get("training"), Some(&2));
    }

    #[test]
    fn accepts_rl_with_a_judge_or_a_script_reward() {
        for reward in ["judge: helpful", "script: training/reward.py"] {
            let spec = format!(
                "{MINIMAL}train:\n  method: rl\n  rl:\n    group_size: 8\n    max_completion_tokens: 1024\n    reward: {{{reward}}}\n"
            );
            assert!(codes(&spec).is_empty(), "{reward}: {:?}", codes(&spec));
        }
    }

    #[test]
    fn ignores_nested_files_and_other_extensions() {
        let report = check_recipe_files(&snapshot(&[
            ("training/out/train.yaml", "not: a spec\n"),
            ("training/pyproject.toml", "[project]\n"),
        ]));
        assert!(report.valid, "{:?}", report.diagnostics);
        assert!(!report.resources.contains_key("training"));
    }

    #[test]
    fn reports_malformed_and_non_mapping_specs() {
        let found = diagnostics(&[
            ("training/a.yaml", "select: [unterminated\n"),
            ("training/b.yaml", "- a\n- list\n"),
        ]);
        let found: Vec<&str> = found.iter().map(|item| item.code.as_str()).collect();
        assert_eq!(found, ["training.yaml_malformed", "training.invalid"]);
    }

    #[test]
    fn rejects_unknown_fields_at_every_level() {
        let spec = "name: x\nselect:\n  include: [a]\n  target_from: [b]\ntarget: {script: training/rows.py, extra: 1}\ntrain:\n  file: out.jsonl\n  method: dpo\n  dpo: {beta: 0.1, gamma: 2}\nevaluate: {top_p: 1}\n";
        assert_eq!(
            messages(spec),
            [
                "Training spec contains unknown field 'name'",
                "Training spec `select` contains unknown field 'target_from'",
                "Training spec `target` contains unknown field 'extra'",
                "Training spec `train` contains unknown field 'file'",
                "Training spec `train.dpo` contains unknown field 'gamma'",
                "Training spec `evaluate` contains unknown field 'top_p'",
            ]
        );
    }

    #[test]
    fn requires_include_labels_and_keeps_them_out_of_exclude() {
        assert_eq!(codes("agent: agent\n"), ["training.invalid"]);
        for select in [
            "select: {}\n",
            "select: {include: []}\n",
            "select: {include: [\"\"]}\n",
            "select: {include: good}\n",
            "select: {include: [a], exclude: [1]}\n",
            "select: [a]\n",
        ] {
            assert_eq!(codes(select), ["training.invalid"], "{select}");
        }
        assert_eq!(
            messages("select: {include: [a, b], exclude: [b]}\n"),
            ["Training spec label 'b' is in both `select.include` and `select.exclude`"]
        );
    }

    #[test]
    fn the_agent_must_be_declared() {
        assert!(codes("agent: router\nselect: {include: [a]}\n").is_empty());
        assert_eq!(
            codes("agent: missing\nselect: {include: [a]}\n"),
            ["training.agent_unknown"]
        );
        assert_eq!(
            codes("agent: 3\nselect: {include: [a]}\n"),
            ["training.invalid"]
        );

        // `agent` defaults to "agent", which must exist too.
        let report = check_recipe_files(&RecipeFiles {
            files: vec![
                RecipeFile::new("package.json", PACKAGE),
                RecipeFile::new("agents/router.yaml", ROUTER),
                RecipeFile::new("training/spec.yaml", MINIMAL),
            ],
            directories: Vec::new(),
        });
        assert!(report
            .diagnostics
            .iter()
            .any(|item| item.code == "training.agent_unknown"));
    }

    #[test]
    fn paths_are_relative_inside_the_recipe_and_present() {
        for (holdout, code) in [
            ("/abs/held-out.jsonl", "training.path_invalid"),
            ("../outside.jsonl", "training.path_invalid"),
            ("evals/*.jsonl", "training.path_invalid"),
            ("evals/vitest/missing.eval.jsonl", "training.path_missing"),
        ] {
            let spec = format!("select: {{include: [a], holdout: {holdout:?}}}\n");
            assert_eq!(codes(&spec), [code], "{holdout}");
        }
        assert!(
            codes("select: {include: [a], holdout: ./evals/vitest/held-out.eval.jsonl}\n")
                .is_empty()
        );
    }

    #[test]
    fn a_target_is_reply_or_an_existing_python_script() {
        assert!(codes(&format!("{MINIMAL}target: reply\n")).is_empty());
        for (target, code) in [
            ("target: classification", "training.invalid"),
            ("target: {}", "training.invalid"),
            (
                "target: {script: training/rows.ts}",
                "training.path_invalid",
            ),
            (
                "target: {script: training/gone.py}",
                "training.path_missing",
            ),
            ("target: {script: ../rows.py}", "training.path_invalid"),
        ] {
            assert_eq!(codes(&format!("{MINIMAL}{target}\n")), [code], "{target}");
        }
    }

    #[test]
    fn rejects_bad_enums_and_numbers() {
        for train in [
            "method: ppo",
            "provider: openai",
            "base_model: \"\"",
            "lora_rank: 0",
            "epochs: 1.5",
            "batch_size: -1",
            "max_steps: \"100\"",
            "max_seq_len: 0",
            "checkpoint_every: true",
            "seed: -1",
            "learning_rate: 0",
            "validation_fraction: 1",
            "validation_fraction: -0.1",
        ] {
            assert_eq!(
                codes(&format!("{MINIMAL}train:\n  {train}\n")),
                ["training.invalid"],
                "{train}"
            );
        }
        assert!(codes(&format!(
            "{MINIMAL}train:\n  seed: 0\n  validation_fraction: 0\n  max_steps: 100\n"
        ))
        .is_empty());
    }

    #[test]
    fn tinker_requires_a_base_model() {
        assert_eq!(
            messages(&format!("{MINIMAL}train:\n  provider: tinker\n")),
            ["Training spec with `train.provider: tinker` must set `train.base_model`"]
        );
        assert!(codes(&format!("{MINIMAL}train:\n  provider: fireworks\n")).is_empty());
    }

    #[test]
    fn dpo_and_rl_blocks_need_their_method() {
        assert_eq!(
            messages(&format!("{MINIMAL}train:\n  dpo: {{beta: 0.1}}\n")),
            ["Training spec `train.dpo` applies only when `train.method` is dpo, not sft"]
        );
        assert_eq!(
            messages(&format!(
                "{MINIMAL}train:\n  method: dpo\n  rl: {{reward: {{judge: helpful}}}}\n"
            )),
            ["Training spec `train.rl` applies only when `train.method` is rl, not dpo"]
        );
        assert_eq!(
            codes(&format!(
                "{MINIMAL}train:\n  method: dpo\n  dpo: {{beta: 0}}\n"
            )),
            ["training.invalid"]
        );
    }

    #[test]
    fn rl_needs_exactly_one_reward() {
        for rl in [
            "method: rl",
            "method: rl\n  rl: {group_size: 8}",
            "method: rl\n  rl: {reward: {}}",
            "method: rl\n  rl: {reward: {judge: helpful, script: training/reward.py}}",
            "method: rl\n  rl: {reward: 1}",
            "method: rl\n  rl: {group_size: 0, reward: {judge: helpful}}",
        ] {
            assert_eq!(
                codes(&format!("{MINIMAL}train:\n  {rl}\n")),
                ["training.invalid"],
                "{rl}"
            );
        }
        assert_eq!(
            codes(&format!(
                "{MINIMAL}train:\n  method: rl\n  rl: {{reward: {{judge: helpfull}}}}\n"
            )),
            ["training.judge_unknown"]
        );
        assert_eq!(
            codes(&format!(
                "{MINIMAL}train:\n  method: rl\n  rl: {{reward: {{script: training/gone.py}}}}\n"
            )),
            ["training.path_missing"]
        );
    }

    #[test]
    fn options_name_known_providers_and_are_not_read_further() {
        assert!(codes(&format!(
            "{MINIMAL}train:\n  options:\n    fireworks:\n      lora_alpha: 32\n      deep: {{a: [1, {{b: null}}]}}\n"
        ))
        .is_empty());
        assert_eq!(
            messages(&format!("{MINIMAL}train:\n  options: {{openai: {{}}}}\n")),
            ["Training spec `train.options` contains unknown field 'openai'"]
        );
        for options in ["options: [fireworks]", "options: {tinker: 1}"] {
            assert_eq!(
                codes(&format!("{MINIMAL}train:\n  {options}\n")),
                ["training.invalid"],
                "{options}"
            );
        }
    }

    #[test]
    fn evaluate_bounds() {
        assert!(codes(&format!(
            "{MINIMAL}evaluate: {{max_tokens: 1, temperature: 0.7}}\n"
        ))
        .is_empty());
        for evaluate in [
            "evaluate: {max_tokens: 0}",
            "evaluate: {temperature: -0.1}",
            "evaluate: {temperature: hot}",
            "evaluate: [1]",
        ] {
            assert_eq!(
                codes(&format!("{MINIMAL}{evaluate}\n")),
                ["training.invalid"],
                "{evaluate}"
            );
        }
    }

    #[test]
    fn spec_names_are_kebab_case_file_stems_and_unique() {
        let found = diagnostics(&[
            ("training/Prompt_Router.yaml", MINIMAL),
            ("training/router.yaml", MINIMAL),
            ("training/router.yml", MINIMAL),
        ]);
        let found: Vec<(&str, &str)> = found
            .iter()
            .map(|item| (item.code.as_str(), item.path.as_str()))
            .collect();
        assert_eq!(
            found,
            [
                ("training.name_invalid", "training/Prompt_Router.yaml"),
                ("training.name_duplicate", "training/router.yml"),
            ]
        );
    }

    #[test]
    fn two_specs_may_train_one_agent() {
        assert!(
            diagnostics(&[("training/a.yaml", MINIMAL), ("training/b.yaml", MINIMAL)]).is_empty()
        );
    }

    #[test]
    fn warns_when_recipeignore_leaves_a_spec_out() {
        for ignore in ["training/\n", "*.yaml\n", "training/spec.yaml\n"] {
            let mut input = snapshot(&[("training/spec.yaml", MINIMAL)]);
            input.files.retain(|file| file.path != ".recipeignore");
            input.files.push(RecipeFile::new(
                ".recipeignore",
                format!("evals/\nfakes/\n{ignore}"),
            ));
            let report = check_recipe_files(&input);
            assert!(report.valid, "{:?}", report.diagnostics);
            let found: Vec<_> = report
                .diagnostics
                .iter()
                .filter(|item| item.code == "training.ignored")
                .collect();
            assert_eq!(found.len(), 1, "{ignore}: {:?}", report.diagnostics);
            assert_eq!(found[0].severity, Severity::Warning);
        }

        // Scripts and holdouts may be left out: training reads the repository.
        let mut input = snapshot(&[("training/spec.yml", FULL)]);
        input.files.retain(|file| file.path != ".recipeignore");
        input.files.push(RecipeFile::new(
            ".recipeignore",
            "evals/\nfakes/\ntraining/*.py\ntraining/out/\n",
        ));
        let report = check_recipe_files(&input);
        assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);

        let mut input = snapshot(&[("training/spec.yaml", MINIMAL)]);
        input.files.retain(|file| file.path != ".recipeignore");
        input.files.push(RecipeFile::unread(".recipeignore"));
        assert!(check_recipe_files(&input)
            .diagnostics
            .iter()
            .any(|item| item.code == "training.recipeignore_unreadable"));
    }
}
