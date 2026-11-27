import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * On Windows Bun's `realpathSync` keeps an 8.3 short name (`C:\Users\RUNNER~1\…`) where `fs/promises`' `realpath`
 * and the `.native` ones give the long one (`C:\Users\runneradmin\…`). The runner compares one with the other (a
 * folder resolved at start, a path resolved per request), so a mix refused every file of a workspace whose path had
 * a short name in it as "outside the workspace". Every sync read is the native one here.
 */
const RUNNER = path.join(import.meta.dir, "../../runner");

test("no runner file reads a real path with the sync realpath that keeps 8.3 names", () => {
  const offenders: string[] = [];
  for (const name of readdirSync(RUNNER, { recursive: true }) as string[]) {
    if (!/\.ts$/.test(name)) continue;
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(readFileSync(path.join(RUNNER, name), "utf8"));
    if (/\brealpathSync\s*\((?!\s*\))/.test(code)) offenders.push(name);
  }
  expect(offenders).toEqual([]);
});
