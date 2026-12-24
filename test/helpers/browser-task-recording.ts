/** One request the provider made, and the platform's answer. */
export interface Exchange {
  method: string;
  /** The path on the platform, or `browser` for the browser's own commands. */
  url: string;
  body?: unknown;
  status: number;
  response?: unknown;
}

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
/** What the platform defines; any other text could be someone's own. */
const KEPT = new Set(["kind", "status", "command"]);

/** Keeps each answer's shape and none of its content, and repeated polls once. */
export function anonymize(exchanges: Exchange[]): Exchange[] {
  const ids = new Map<string, string>();
  const uuid = (text: string) =>
    text.replace(UUID, (id) => {
      if (!ids.has(id))
        ids.set(
          id,
          `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`,
        );
      return ids.get(id)!;
    });
  const value = (item: unknown, key = ""): unknown => {
    if (typeof item === "string")
      return KEPT.has(key) || item.replace(UUID, "") === ""
        ? uuid(item)
        : "example";
    if (typeof item === "number") return 0;
    if (Array.isArray(item)) return item.map((entry) => value(entry, key));
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item).map(([name, entry]) => [
          uuid(name),
          value(entry, name),
        ]),
      );
    return item;
  };
  const kept: Exchange[] = [];
  for (const { url, body, response, ...rest } of exchanges) {
    const next: Exchange = {
      ...rest,
      url: uuid(url),
      ...(body === undefined ? {} : { body: value(body) }),
      ...(response === undefined ? {} : { response: value(response) }),
    };
    // A start polls the browser and its task in turn, so a repeat is two back.
    const same = (at: number) =>
      JSON.stringify(kept.at(at)) === JSON.stringify(next);
    if (!same(-1) && !(next.method === "POST" && same(-2))) kept.push(next);
  }
  return kept;
}
