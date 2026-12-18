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

/** What an `XlsxDocumentAdapter` runs with. */
export interface XlsxDocumentAdapterOptions {
  /** The host's `runDocumentHelper`, from `createAdapter`. */
  runHelper: DocumentHelperRunner;
  env?: NodeJS.ProcessEnv;
  /** The helper script. Default `XLSX_HELPER`. */
  script?: string;
  /** The interpreter of the shared documents environment, from the host. */
  python?: string;
}

export const XLSX_HELPER = fileURLToPath(
  new URL("../python/xlsx.py", import.meta.url),
);

/**
 * read: a sheet index, then sheets as tables addressed by column letter and row number, paged by row.
 * propose_edits: direct cell edits (paragraph is the cell, such as Sales!B3), saved in paper-xlsx's
 * preserve mode. comment is absent: paper-xlsx refuses to change the notes of a sheet that already
 * has some. Excel has no tracked changes, so respond, revise and remove_section are absent too, and
 * render needs a layout engine the runtime does not carry.
 */
export const XLSX_DOCUMENT_CAPABILITIES: DocumentCapabilities = {
  read: true,
  revise: false,
  proposeEdits: true,
  comment: false,
  respond: false,
  removeSection: false,
  render: false,
};

export class XlsxDocumentAdapter implements DocumentAdapter {
  readonly format = "xlsx";
  readonly extensions = [".xlsx"] as const;
  readonly capabilities = XLSX_DOCUMENT_CAPABILITIES;

  constructor(private readonly options: XlsxDocumentAdapterOptions) {}

  private call(
    ctx: DocumentAdapterContext,
    command: string,
    input: object,
  ): Promise<DocumentResult> {
    const {
      runHelper,
      env = process.env,
      script = XLSX_HELPER,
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

/** Excel as a document format: `{ "pi": { "documents": [{ "format": "xlsx" }] } }`. */
export const xlsxDocumentFormatModule: RecipeDocumentFormatModule = {
  kind: "documents",
  apiVersion: 2,
  format: "xlsx",
  extensions: [".xlsx"],
  capabilities: XLSX_DOCUMENT_CAPABILITIES,
  createAdapter: ({ env, python, runHelper }) =>
    new XlsxDocumentAdapter({ runHelper, env, ...(python ? { python } : {}) }),
};

export default xlsxDocumentFormatModule;
