/**
 * How the property tests run: each replays its saved failures first, then
 * searches 200 runs within 10 s in CI, or `FC_RUNS` runs with no time limit
 * locally. A failure is saved under test/fixtures/properties/<name>.json and
 * prints the `FC_REPLAY` that re-runs that one case.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import fc from "fast-check";

const CORPUS = join(import.meta.dirname, "..", "fixtures", "properties");
const RUNS = process.env.FC_RUNS ? Number(process.env.FC_RUNS) : undefined;

/** The vitest timeout for one property test. */
export const PROPERTY_TIMEOUT = RUNS ? 0 : 20_000;

interface SavedCase {
  seed: number;
  path: string;
  counterexample: string;
}

function saved(name: string): SavedCase[] {
  const file = join(CORPUS, `${name}.json`);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as SavedCase[])
    : [];
}

export async function assertProperty<T>(
  name: string,
  property: fc.IAsyncPropertyWithHooks<T>,
): Promise<void> {
  const replay = process.env.FC_REPLAY
    ? [JSON.parse(process.env.FC_REPLAY) as Pick<SavedCase, "seed" | "path">]
    : [];
  for (const one of replay.length > 0 ? replay : saved(name))
    await check(
      name,
      property,
      { seed: one.seed, path: one.path, numRuns: 1 },
      false,
    );
  if (replay.length > 0) return;
  await check(
    name,
    property,
    RUNS
      ? { numRuns: RUNS }
      : {
          numRuns: 200,
          interruptAfterTimeLimit: 10_000,
          markInterruptAsFailure: false,
        },
    true,
  );
}

async function check<T>(
  name: string,
  property: fc.IAsyncPropertyWithHooks<T>,
  parameters: fc.Parameters<T>,
  record: boolean,
): Promise<void> {
  const details = await fc.check(property, parameters);
  if (!details.failed) return;
  const found: SavedCase = {
    seed: details.seed,
    path: details.counterexamplePath ?? "",
    counterexample: fc.stringify(details.counterexample),
  };
  const known = saved(name);
  if (
    record &&
    !known.some((one) => one.seed === found.seed && one.path === found.path)
  ) {
    const file = join(CORPUS, `${name}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify([...known, found], null, 2)}\n`);
  }
  const reason =
    details.errorInstance instanceof Error
      ? details.errorInstance.message
      : String(details.errorInstance);
  throw new Error(
    [
      `${name}: ${reason}`,
      `counterexample: ${found.counterexample}`,
      `replay: FC_REPLAY='${JSON.stringify({ seed: found.seed, path: found.path })}' npx vitest run -t "${name}"`,
    ].join("\n"),
  );
}
