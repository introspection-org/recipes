/**
 * The arguments `send_message` takes, as the model sees them.
 * `scripts/generate-tool-schemas.mjs` turns `SendMessageArguments` into the
 * JSON Schema in `arguments.generated.ts`: a field's doc comment is its
 * description.
 */

/** Tokens and cost of work a run ran elsewhere, such as cloud trials. */
interface SendMessageUsage {
  input: number;
  output: number;
  /** USD. */
  cost: number;
}

export interface SendMessageArguments {
  /** Who to message: "root" for the agent that started this work, or another run's name or id. */
  to: string;
  /** What to tell them. */
  message: string;
  /**
   * "steer" (default): something they must act on soon. "followUp": a milestone that can wait until
   * they finish their current work. "status": a one-line progress note shown to the person in place
   * of your current command, never to them; `to` is ignored. "blocked": you cannot carry on, such as
   * when a service you need keeps failing; `message` says why, and this call waits for their reply
   * and returns it. "failed": your work did not succeed, such as no trials ran; `message` says why, and
   * your run reports failed however your turn ends, so a batch records it failed and reruns it; `to`
   * is ignored.
   */
  deliver?: "steer" | "followUp" | "status" | "blocked" | "failed";
  /**
   * With deliver "status" only: the running total of tokens and cost of work you ran elsewhere, such
   * as cloud trials, not your own model calls. Each status replaces the last total.
   */
  usage?: SendMessageUsage;
}
