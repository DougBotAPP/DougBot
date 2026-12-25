import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import good from "./good-tests.json";

/**
 * Tests that caught a real bug between 2026-11-25 and 2026-12-25: red on a pull request in CI, or while somebody worked,
 * and green again after the product changed and the test didn't. They outlive a cleanup: moving or renaming one means
 * moving its line in good-tests.json, and deleting one takes a reason in the pull request.
 */
test("every test that caught a real bug is still here", () => {
  const gone = Object.entries(good).flatMap(([file, names]) => {
    const path = join(import.meta.dir, "..", file);
    const source = existsSync(path) ? readFileSync(path, "utf8").replace(/\\(["'`])/g, "$1") : "";
    return names.filter((name) => !source.includes(name)).map((name) => `${file}: ${name}`);
  });
  expect(gone).toEqual([]);
});
