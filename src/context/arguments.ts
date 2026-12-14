// The arguments the `context` tool takes, as the model sees them.
// `scripts/generate-tool-schemas.mjs` turns `ContextArguments` into the JSON
// Schema in `arguments.generated.ts`.

export type ContextAction = "list" | "omit" | "replace";

export interface ContextArguments {
  /** list: the context's size and every entry by id, size and a preview. omit/replace: from your next turn. */
  action: ContextAction;
  /** Entry ids from `list`, for omit or replace. */
  ids?: string[];
  /** For replace: the text that takes the place of all the entries. */
  text?: string;
}
