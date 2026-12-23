/**
 * Browser domain entries: a host (`app.example.com`) or a wildcard
 * (`*.example.com`) that admits subdomains only, never the apex, as the
 * platform's egress applies them.
 */

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** An entry as matched: trimmed, lowercase, without a trailing dot. */
export function normalizeDomain(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
}

/** Whether a normalized entry is a host name, or `*.` and a host name. */
export function isDomainPattern(entry: string): boolean {
  const host = entry.startsWith("*.") ? entry.slice(2) : entry;
  return host.split(".").every((label) => HOST_LABEL.test(label));
}

/** Whether `url`'s host is one `allowed` admits; an empty list admits any. */
export function hostAllowed(url: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true;
  let host: string;
  try {
    host = normalizeDomain(new URL(url).hostname);
  } catch {
    return false;
  }
  return allowed
    .map(normalizeDomain)
    .some((pattern) =>
      pattern.startsWith("*.")
        ? host.endsWith(pattern.slice(1))
        : host === pattern,
    );
}

/** The narrower of two normalized entries when one admits the other, if any. */
function narrower(a: string, b: string): string | undefined {
  if (a === b) return a;
  const within = (entry: string, wildcard: string) =>
    wildcard.startsWith("*.") && entry.endsWith(wildcard.slice(1));
  if (within(a, b)) return a;
  if (within(b, a)) return b;
  return undefined;
}

/**
 * The entries the platform's list and the Recipe's both admit, so one list
 * configures the session. Undefined when neither restricts; empty when
 * nothing is admitted by both, which must fail closed, never read as "any".
 */
export function intersectDomains(
  platform: readonly string[],
  recipe: readonly string[] | undefined,
): string[] | undefined {
  const own = recipe?.map(normalizeDomain);
  const theirs = platform.map(normalizeDomain);
  if (own === undefined) return theirs.length > 0 ? theirs : undefined;
  if (theirs.length === 0) return [...new Set(own)];
  const both = new Set<string>();
  for (const a of theirs) {
    for (const b of own) {
      const entry = narrower(a, b);
      if (entry !== undefined) both.add(entry);
    }
  }
  return [...both];
}
