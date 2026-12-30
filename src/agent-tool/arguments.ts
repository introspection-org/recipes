/**
 * The arguments the `agent` tool takes, as the model sees them.
 * `scripts/generate-tool-schemas.mjs` turns `AgentArguments` into the JSON
 * Schema in `arguments.generated.ts`: a field's doc comment is its
 * description.
 */

export interface AgentArguments {
  /** What to do; omit it to start one child with name and prompt. */
  action?:
    | "start"
    | "status"
    | "wait"
    | "message"
    | "interrupt"
    | "close"
    | "batch"
    | "review";
  /** The agent role to start, or to run a batch with. */
  name?: string;
  /** What a started child is asked; with review, the reviewer's brief: the intent, base and head commits, the worktree path to use, the checks for the changed paths, and earlier results. */
  prompt?: string;
  /** With review: the reviewer's model, `<provider>/<model_id>`. Omit it for the default review model. */
  model?: string;
  /** With review: how hard the reviewer thinks. Default medium. */
  thinking_level?:
    "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** Tells concurrent runs apart. */
  label?: string;
  /** The run id `start` returned, or the batch id `batch` returned. */
  id?: string;
  /** With message: what to tell the child; with a batch id, every row of it that is blocked. */
  message?: string;
  /** With start, review or batch: the folder the run works in, absolute or relative to your working directory. Default: your working directory. */
  cwd?: string;
  /** With start, review or batch: return the child's result, or the batch's outcome, in this call. */
  wait?: boolean;
  /** With batch: the rows ({ custom_id, prompt, metadata?, cwd? }), or a .jsonl file of them; a row's cwd overrides the call's. */
  input?: string | unknown[];
  /**
   * With batch: rows at once, up to 32. Default 4, the session's limit, which a higher number raises while the batch runs.
   * @minimum 1
   */
  concurrency?: number;
  /** With batch: where results.jsonl is written and resumed from. */
  directory?: string;
  /**
   * With batch: rows in a row that fail within fast_failure_seconds before the batch pauses, starting no more; 0 never pauses. Default 3.
   * @minimum 0
   */
  pause_after_failures?: number;
  /**
   * With batch: how soon after its start a failed row counts toward pausing. Default 60.
   * @minimum 0
   */
  fast_failure_seconds?: number;
  /** With close on a batch: steer the running rows to wrap up, then close those still running after grace_seconds. Without it the running rows finish. */
  stop?: boolean;
  /**
   * With close and stop: seconds the running rows get to reply. Default 60.
   * @minimum 0
   */
  grace_seconds?: number;
}
