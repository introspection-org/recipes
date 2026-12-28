import { minimatch } from "minimatch";

/** One `package.json#pi.outputs.rules` entry: how the host stores the files it matches. */
export interface RecipeOutputRule {
  /** Glob over the path within the outputs folder; absent means `**`. */
  match?: string;
  /** Applies only when this agent runs the task; absent means every agent. */
  agent?: string;
  /** Leave the file in the workspace and never store it. */
  ignore?: boolean;
  /** Delete the stored file this long after it is created. */
  ttlSeconds?: number;
  /** `false` stores the file without the host's per-file encryption. */
  encryption?: boolean;
  /** Recorded in place of the type the host guesses from the name. */
  mimeType?: string;
}

export interface RecipePackageOutputs {
  rules: RecipeOutputRule[];
}

/** The longest a stored file may be given to live. */
const MAX_OUTPUT_TTL_SECONDS = 30 * 24 * 60 * 60;

const RULE_KEYS = [
  "match",
  "agent",
  "ignore",
  "ttlSeconds",
  "encryption",
  "mimeType",
];
const STORAGE_KEYS = ["ttlSeconds", "encryption", "mimeType"];
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.trim() === value;
}

/** A relative glob that stays in the outputs folder. */
function isOutputGlob(value: unknown): value is string {
  return (
    isText(value) &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.split("/").includes("..")
  );
}

/** Why `pi.outputs` is invalid, one message each; empty when it is valid. */
export function outputsProblems(value: unknown): string[] {
  const at = "package.json#pi.outputs";
  if (value === undefined) return [];
  if (!isRecord(value)) return [`${at} must be an object`];
  const problems: string[] = [];
  const unknown = Object.keys(value).filter((key) => key !== "rules");
  if (unknown.length > 0) {
    problems.push(`${at} contains unknown field(s): ${unknown.join(", ")}`);
  }
  if (!Array.isArray(value.rules)) {
    return [...problems, `${at}.rules must be an array`];
  }
  for (const [index, rule] of value.rules.entries()) {
    const here = `${at}.rules[${index}]`;
    if (!isRecord(rule)) {
      problems.push(`${here} must be an object`);
      continue;
    }
    const extra = Object.keys(rule).filter((key) => !RULE_KEYS.includes(key));
    if (extra.length > 0) {
      problems.push(`${here} contains unknown field(s): ${extra.join(", ")}`);
    }
    if (rule.match !== undefined && !isOutputGlob(rule.match)) {
      problems.push(
        `${here}.match must be a relative glob within the outputs folder, with / separators`,
      );
    }
    if (rule.agent !== undefined && !isText(rule.agent)) {
      problems.push(`${here}.agent must be an agent name`);
    }
    for (const key of ["ignore", "encryption"]) {
      if (rule[key] !== undefined && typeof rule[key] !== "boolean") {
        problems.push(`${here}.${key} must be true or false`);
      }
    }
    const ttl = rule.ttlSeconds;
    if (
      ttl !== undefined &&
      !(
        Number.isInteger(ttl) &&
        (ttl as number) >= 1 &&
        (ttl as number) <= MAX_OUTPUT_TTL_SECONDS
      )
    ) {
      problems.push(
        `${here}.ttlSeconds must be a whole number between 1 and ${MAX_OUTPUT_TTL_SECONDS}`,
      );
    }
    if (
      rule.mimeType !== undefined &&
      !(typeof rule.mimeType === "string" && MIME_TYPE.test(rule.mimeType))
    ) {
      problems.push(`${here}.mimeType must be a type such as text/markdown`);
    }
    const stores = STORAGE_KEYS.some((key) => rule[key] !== undefined);
    if (rule.ignore === true && stores) {
      problems.push(
        `${here} ignores its files, so it cannot also set ${STORAGE_KEYS.join(", ")}`,
      );
    } else if (rule.ignore === undefined && !stores) {
      problems.push(
        `${here} must set ignore, ${STORAGE_KEYS.slice(0, -1).join(", ")} or ${STORAGE_KEYS.at(-1)}`,
      );
    }
  }
  return problems;
}

/** `pi.outputs` as declared; `undefined` when absent or invalid, which validation reports. */
export function parseOutputs(value: unknown): RecipePackageOutputs | undefined {
  if (value === undefined || outputsProblems(value).length > 0)
    return undefined;
  const { rules } = value as RecipePackageOutputs;
  return { rules: rules.map((rule) => ({ ...rule })) };
}

/**
 * The first rule for a file `agent` wrote at `path`, relative to the outputs
 * folder with `/` separators. A wildcard never matches a name starting with a
 * dot, so a broad rule leaves state the runtime keeps there, such as
 * `.tool-outputs/`, alone.
 */
export function outputRuleFor(
  outputs: RecipePackageOutputs | undefined,
  agent: string,
  path: string,
): RecipeOutputRule | undefined {
  return outputs?.rules.find(
    (rule) =>
      (rule.agent === undefined || rule.agent === agent) &&
      minimatch(path, rule.match ?? "**", { nonegate: true, nocomment: true }),
  );
}
