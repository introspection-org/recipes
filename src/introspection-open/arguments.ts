/**
 * The arguments `introspection_open` takes, as the model sees them.
 * `scripts/generate-tool-schemas.mjs` turns `IntrospectionOpenArguments` into
 * the JSON Schema in `arguments.generated.ts`: a type's or field's doc comment
 * is its description. The targets are also `IntrospectionOpenTarget`, the one
 * type every host (`../open.ts`) parses and renders.
 */

/** Install a project-level integration (project admin). */
export interface IntegrationTarget {
  kind: "integration";
  /** `github` or `slack`. */
  provider: string;
}

/** An admin adds the project's connector: its OAuth client (project admin). */
export interface ConnectorTarget {
  kind: "connector";
  /** The catalog template, e.g. `google_workspace`. */
  provider: string;
}

/** The person connects their own account. */
export interface ConnectionTarget {
  kind: "connection";
  /** The connector's slug or provider, e.g. `google_workspace`. */
  provider: string;
}

/** An organization admin sets up sign-in to Introspection with this provider. */
export interface SsoTarget {
  kind: "sso";
  /** `google` or `entra`. */
  provider: string;
}

/** Connect one of a Runtime's MCP servers. */
export interface BindingTarget {
  kind: "binding";
  /** The Runtime's slug. */
  runtime: string;
  /** The MCP server id the Recipe declares. */
  name: string;
  /** `development`, `staging` or `production`. */
  environment?: string;
}

/** Show a Runtime's page. */
export interface RuntimeTarget {
  kind: "runtime";
  /** The Runtime's slug. */
  runtime: string;
}

/** Show a task's chat. */
export interface TaskTarget {
  kind: "task";
  /** The task's id. */
  task: string;
}

/** Show a training's run page, where its loss draws as it trains. */
export interface TrainingTarget {
  kind: "training";
  /** The training's id, as `introspection training start` returned it. */
  training: string;
}

/** Show an Introspection issue. A Linear or Jira issue has its own link; share that instead. */
export interface IssueTarget {
  kind: "issue";
  /** The issue's handle as the issues tool returned it, e.g. `introspection:I-7`, or its id. */
  issue: string;
}

/** The person creates a new repository on GitHub, which is then registered with the project. */
export interface RepositoryTarget {
  kind: "repository";
  provider: "github";
  /** The new repository's name. */
  name: string;
  /** `owner/repo` of a template repository to start from. */
  template?: string;
}

/** The New Binding kinds, in the console's menu order. */
export type NewBindingKind = "variable" | "credential" | "llm" | "api" | "mcp";

/**
 * The project's Bindings page with New Binding open on this kind, prefilled, to add a project
 * binding from scratch (a Runtime's declared MCP server is a `binding`).
 */
export interface NewBindingTarget {
  kind: "new_binding";
  /** The New Binding kind: `variable`, `credential`, `llm` (an LLM key), `api` (an API endpoint) or `mcp` (an MCP server). */
  binding: NewBindingKind;
  /** For `llm`, required: the provider as the console's LLM Key list names it, e.g. `fireworks`, `baseten`, `tinker`, `openai`, `anthropic`. */
  provider?: string;
  /** The name it starts with: the variable's or credential's (e.g. `STRIPE_API_KEY`), or the API endpoint's or MCP server's. */
  name?: string;
  /** For `api` or `mcp`: the endpoint's or server's URL. */
  url?: string;
}

/** What the person is asked to open. The agent names a target, never a URL. */
export type IntrospectionOpenTarget =
  | IntegrationTarget
  | ConnectorTarget
  | ConnectionTarget
  | SsoTarget
  | BindingTarget
  | RuntimeTarget
  | TaskTarget
  | TrainingTarget
  | IssueTarget
  | RepositoryTarget
  | NewBindingTarget;

export interface IntrospectionOpenArguments {
  /** What to open. */
  target: IntrospectionOpenTarget;
  /** One line the person reads on the card, e.g. "So I can open pull requests on your repository". */
  reason: string;
  /**
   * Pause until the person is done and continue with what they did. Default false: open it and
   * carry on. A runtime, task, training or issue page has nothing to finish, so it answers
   * `returned` once it opens.
   */
  wait?: boolean;
}
