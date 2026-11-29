// Turn each checker's exported trace into a list of model states.
import type { State } from "./inbox.ts";

const FIELDS = [
  "streaming",
  "inTool",
  "steerQ",
  "held",
  "seen",
  "nextId",
] as const;

// Quint's ITF: variables are qualified by module (`fixed3::root::seen`), ints are `{"#bigint"}`.
export function fromItf(itf: { states: Record<string, unknown>[] }): State[] {
  const value = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(value)
      : v && typeof v === "object" && "#bigint" in v
        ? Number((v as { "#bigint": string })["#bigint"])
        : v;
  return itf.states.map((st) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(st)) {
      const name = k.split("::").pop()!;
      if ((FIELDS as readonly string[]).includes(name)) out[name] = value(v);
    }
    return out as unknown as State;
  });
}

// TLC's text error trace: `State n: <...>` blocks of `/\ var = value` lines.
export function fromTlc(text: string): State[] {
  const blocks = text.split(/^State \d+: .*$/m).slice(1);
  return blocks.map((block) => {
    const out: Record<string, unknown> = {};
    for (const m of block.matchAll(/^\/\\ (\w+) = (.*)$/gm)) {
      const [, name, raw] = m;
      if (!(FIELDS as readonly string[]).includes(name)) continue;
      out[name] =
        raw === "TRUE"
          ? true
          : raw === "FALSE"
            ? false
            : raw.startsWith("<<")
              ? raw
                  .slice(2, -2)
                  .split(",")
                  .map((x) => x.trim())
                  .filter(Boolean)
                  .map(Number)
              : Number(raw);
    }
    return out as unknown as State;
  });
}

// The P checker's JSON trace: an `Announce` entry carries each announced eState as JSON.
export function fromP(
  log: { type: string; details: { event?: string; payload?: unknown } }[],
): State[] {
  return log
    .filter((e) => e.type === "Announce" && e.details.event === "eState")
    .map((e) => e.details.payload as State);
}
