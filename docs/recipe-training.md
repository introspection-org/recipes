# Recipe training specs

A training spec says how a Recipe's annotated conversations become training
data for one of its agents, and how that agent's model is fine-tuned on
Fireworks or Tinker. Author specs as direct children of `training/` using a
lowercase `.yaml` or `.yml` extension:

```text
my-recipe/
  training/
    good-replies.yaml
```

Nested files such as `training/out/train.yaml` are not specs, so the tooling
beside a spec can live under `training/` too. Recipes without specs have no
training diagnostics.

## Ownership boundary

The validator behind `introspection check` owns the authored YAML shape and
its static diagnostics. The platform owns everything else: reading datasets,
building rows, holding the provider's key and running the training.

A spec ships with the Recipe and is reviewed with the agent it trains. Keep it
out of `.recipeignore`; only the tooling beside it, such as `training/out/`,
belongs there.

## Definition shape

A spec's name is its file name without the extension, in lowercase
kebab-case, unique in the Recipe. The minimal spec trains the default agent on
replies people labelled good:

```yaml
select:
  include: [good-reply]
```

A spec whose rows are built by Recipe code names a Python script:

```yaml
agent: router
select:
  include: [router-correct, router-corrected]
  exclude: [router-needs-review]
  holdout: evals/vitest/route-held-out.eval.jsonl
target:
  script: training/rows.py
train:
  method: sft
  lora_rank: 8
  epochs: 1
  learning_rate: 1.0e-4
```

Anything more complex than choosing labels belongs in that script, not in the
spec. Unknown fields are errors at every level, except inside
`train.options.<provider>`: a typo in training configuration would silently
change what is trained.

## Fields

### Top level

| Field      | Meaning                                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| `agent`    | The agent it trains, by `name`; default `agent`. Its system prompt is what the rows carry, and its `ai.model` the base. |
| `select`   | Required. Which labelled conversations become examples.                                                                 |
| `target`   | Where each example's answer comes from: `reply` (default), the agent's reply, or `{script: <path>}`.                    |
| `train`    | How the model is trained. Every key is optional.                                                                        |
| `evaluate` | How the holdout is sampled when the base and tuned models are scored.                                                   |

Two specs may train the same agent; a training task picks one by name.

### `select`

| Field     | Meaning                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------ |
| `include` | Required. A non-empty list of dataset labels; a conversation with one of them is an example.     |
| `exclude` | Labels that keep a conversation out, even if it has an `include` label. No label may be in both. |
| `holdout` | A Recipe-relative file of eval rows that are never trained on and are scored base against tuned. |

### `target`

| Value              | Meaning                                                            |
| ------------------ | ------------------------------------------------------------------ |
| `reply`            | The agent's reply in the conversation is the answer. The default.  |
| `{script: <path>}` | A Recipe-relative `.py` file that builds each row from the labels. |

### `train`

| Field                 | Meaning                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `method`              | `sft` (default), `dpo` or `rl`.                                                                               |
| `provider`            | `fireworks` or `tinker`. Default: the provider prefix of the agent's `ai.model`.                              |
| `base_model`          | The model to fine-tune. Default: the agent's `ai.model` without its prefix. Required with `provider: tinker`. |
| `lora_rank`           | LoRA rank, a positive integer.                                                                                |
| `epochs`              | Passes over the examples, a positive integer.                                                                 |
| `batch_size`          | Examples per step, a positive integer.                                                                        |
| `max_steps`           | A positive integer that stops training early; `null` trains every example `epochs` times.                     |
| `learning_rate`       | A positive number.                                                                                            |
| `max_seq_len`         | Longest example in tokens, a positive integer.                                                                |
| `seed`                | Seed for shuffling and the split, a non-negative integer.                                                     |
| `validation_fraction` | Share of examples, split by conversation, held out for validation loss: from 0 up to, but not including, 1.   |
| `checkpoint_every`    | Steps between resumable checkpoints, a positive integer.                                                      |
| `dpo`                 | Only with `method: dpo`. `beta`: a positive number, how far the tuned model may move from the base.           |
| `rl`                  | Only with `method: rl`, and then required, since it holds the reward.                                         |
| `options`             | Provider-specific settings, a mapping per provider: `fireworks` or `tinker`.                                  |

`train.rl` takes:

| Field                   | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `group_size`            | Completions sampled per prompt, a positive integer.                                                       |
| `max_completion_tokens` | Longest sampled completion in tokens, a positive integer.                                                 |
| `reward`                | Required. Exactly one of `judge`, the `name` of an online judge in `judges/`, and `script`, a `.py` file. |

`train.options.fireworks` and `train.options.tinker` are passed to that
provider's adapter as written; it validates them when the training runs. Use
them for a knob only one provider has, such as Fireworks' `lora_alpha`. The
checker reads only their keys.

```yaml
train:
  method: rl
  provider: tinker
  base_model: Qwen/Qwen3-8B
  rl:
    group_size: 8
    reward:
      judge: routing-answer
  options:
    tinker:
      renderer: qwen3
```

A spec never names an endpoint, a key or an account: the project supplies them
through its training endpoint.

### `evaluate`

| Field         | Meaning                                                      |
| ------------- | ------------------------------------------------------------ |
| `max_tokens`  | Longest sampled holdout answer, a positive integer.          |
| `temperature` | Sampling temperature for the holdout, a number of 0 or more. |

## Paths

`select.holdout`, `target.script` and `train.rl.reward.script` are relative to
the Recipe root, use `/`, stay inside the Recipe and name a file that exists.
They may be excluded by `.recipeignore`: training reads the repository at the
Recipe's commit, not what a runtime receives.

## Diagnostics

Training diagnostics use stable `training.*` codes and the spec's
Recipe-relative path; the
[Recipe Format](recipe-format.md#training-specs) lists each code. An agent
that may come from a dependency that is not installed reports
`agent.reference_unverified` as a warning instead of
`training.agent_unknown`.
