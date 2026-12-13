import { fileURLToPath } from "node:url";

// Types only: the host passes what this package runs (`runHelper`) into
// `createAdapter`, so it has no run-time dependency on @introspection-ai/recipes.
import type {
  DocumentAdapter,
  DocumentAdapterContext,
  DocumentCapabilities,
  DocumentHelperRunner,
  DocumentProposeEditsInput,
  DocumentReadInput,
  DocumentResult,
  RecipeDocumentFormatModule,
} from "@introspection-ai/recipes/documents";

/** What an `PptxDocumentAdapter` runs with. */
export interface PptxDocumentAdapterOptions {
  /** The host's `runDocumentHelper`, from `createAdapter`. */
  runHelper: DocumentHelperRunner;
  env?: NodeJS.ProcessEnv;
  /** The helper script. Default `PPTX_HELPER`. */
  script?: string;
  /** The interpreter of the shared documents environment, from the host. */
  python?: string;
}

export const PPTX_HELPER = fileURLToPath(
  new URL("../python/pptx_helper.py", import.meta.url),
);

/**
 * read: each slide's text blocks with ids (s2.3), tables and speaker notes (s2.notes), paged by slide.
 * propose_edits: direct text replacements inside one block, through paper-pptx's anchored
 * replace_text_at, saved with patch_save. paper-pptx writes no comments, so comment is absent,
 * and with no tracked changes so are respond, revise and remove_section; render needs a layout
 * engine the runtime does not carry.
 */
export const PPTX_DOCUMENT_CAPABILITIES: DocumentCapabilities = {
  read: true,
  revise: false,
  proposeEdits: true,
  comment: false,
  respond: false,
  removeSection: false,
  render: false,
};

export class PptxDocumentAdapter implements DocumentAdapter {
  readonly format = "pptx";
  readonly extensions = [".pptx"] as const;
  readonly capabilities = PPTX_DOCUMENT_CAPABILITIES;

  constructor(private readonly options: PptxDocumentAdapterOptions) {}

  private call(
    ctx: DocumentAdapterContext,
    command: string,
    input: object,
  ): Promise<DocumentResult> {
    const {
      runHelper,
      env = process.env,
      script = PPTX_HELPER,
      python,
    } = this.options;
    return runHelper(
      script,
      { command, ...input },
      { env, cwd: ctx.cwd, python, signal: ctx.signal },
    );
  }

  read(
    ctx: DocumentAdapterContext,
    input: DocumentReadInput,
  ): Promise<DocumentResult> {
    return this.call(ctx, "read", input);
  }

  proposeEdits(
    ctx: DocumentAdapterContext,
    input: DocumentProposeEditsInput,
  ): Promise<DocumentResult> {
    return this.call(ctx, "propose_edits", input);
  }
}

/** PowerPoint as a document format: `{ "pi": { "documents": [{ "format": "pptx" }] } }`. */
export const pptxDocumentFormatModule: RecipeDocumentFormatModule = {
  kind: "documents",
  apiVersion: 2,
  format: "pptx",
  extensions: [".pptx"],
  capabilities: PPTX_DOCUMENT_CAPABILITIES,
  createAdapter: ({ env, python, runHelper }) =>
    new PptxDocumentAdapter({ runHelper, env, ...(python ? { python } : {}) }),
};

export default pptxDocumentFormatModule;
