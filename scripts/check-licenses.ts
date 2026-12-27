/**
 * Fails when an installed dependency's license is not permissive or weak copyleft (LGPL, MPL-2.0):
 * strong copyleft (GPL, AGPL), source-available (SSPL, Business Source, Elastic, Commons Clause),
 * proprietary, unknown or missing. The phone and desktop apps reach app stores through the section 7
 * permission in NOTICE, which can't cover code others license under the GPL or AGPL (and
 * GPL-2.0-only can't be combined with AGPL-3.0 at all), so no dependency may bring strong copyleft.
 * Run in CI via `bun run check:licenses`, after `bun install`.
 */
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/** SPDX ids a dependency may use, plus any `LGPL-*`. Every id in its license expression must be one of them. */
const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC-BY-4.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
  "Python-2.0",
  "Unlicense",
]);

/** Read by hand: the license field is missing or names an id outside ALLOWED, but the terms we use are fine. */
const REVIEWED = new Set([
  "khroma", // no license field; its license file is MIT
  "node-forge", // "(BSD-3-Clause OR GPL-2.0)", used under BSD-3-Clause
  "@zone-eu/mailsplit", // "(MIT OR EUPL-1.1+)", used under MIT
  // electron-builder's packaging tool (builder-util → sanitize-filename → truncate-utf8-bytes → utf8-byte-length) reaches
  // the desktop app's build only: none of it ships in the app. WTFPL grants every use with no condition, and each
  // package is also offered under ISC or MIT except truncate-utf8-bytes, whose WTFPL alone is as permissive.
  "sanitize-filename", // "WTFPL OR ISC", used under ISC
  "truncate-utf8-bytes", // "WTFPL", no conditions
  "utf8-byte-length", // "(WTFPL OR MIT)", used under MIT
]);

/** Why a package's `package.json` license is not acceptable, or null when it is. */
export function licenseProblem(pkg: { name?: string; license?: unknown }): string | null {
  if (pkg.name && REVIEWED.has(pkg.name)) return null;
  if (typeof pkg.license !== "string" || !pkg.license.trim()) return "no SPDX license field";
  // Each choice of an OR too, so a dual license with GPL is read by hand before it goes in REVIEWED.
  const ids = pkg.license.split(/[\s()]+/).filter((id) => id && !["AND", "OR", "WITH"].includes(id));
  return ids.length > 0 && ids.every((id) => ALLOWED.has(id) || id.startsWith("LGPL-")) ? null : pkg.license;
}

/** Every package folder under a node_modules folder, nested node_modules included. */
function* packageDirs(nodeModules: string): Generator<string> {
  let entries: Dirent[];
  try {
    entries = readdirSync(nodeModules, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const path = join(nodeModules, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of readdirSync(path, { withFileTypes: true })) {
        // Not a folder: a stray file, a link to one of our own workspaces (AGPL by design), or a link
        // into the isolated store (node_modules/.bun), which is read as roots of its own.
        if (!scoped.isDirectory()) continue;
        const dir = join(path, scoped.name);
        yield dir;
        yield* packageDirs(join(dir, "node_modules"));
      }
      continue;
    }
    yield path;
    yield* packageDirs(join(path, "node_modules"));
  }
}

const READ_CONCURRENCY = 64;

async function readPackageJson(dir: string): Promise<{ name?: string; license?: unknown }> {
  try {
    return (await Bun.file(join(dir, "package.json")).json()) as { name?: string; license?: unknown };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

if (import.meta.main) {
  // An isolated install (`linker = "isolated"` in bunfig.toml)
  // keeps each package in node_modules/.bun/<name>@<version>/node_modules and links it everywhere else.
  const roots = [
    "node_modules",
    ...new Glob("{apps,packages}/*/node_modules").scanSync({ onlyFiles: false }),
    ...new Glob("node_modules/.bun/*/node_modules").scanSync({ onlyFiles: false, dot: true }),
  ];
  const dirs: string[] = [];
  for (const root of roots) {
    for (const dir of packageDirs(root)) dirs.push(dir);
  }
  const checked = dirs.length;
  // A layout with every package behind a link this script doesn't follow would otherwise pass unread.
  if (checked === 0) {
    console.error("No installed packages found: run bun install first.");
    process.exit(1);
  }
  const results = new Array<string | null>(checked).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= checked) return;
      const dir = dirs[i] as string;
      const problem = licenseProblem(await readPackageJson(dir));
      if (problem) results[i] = `${dir}: ${problem}`;
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, checked) }, worker));
  const problems = results.filter((p): p is string => p !== null);
  if (problems.length > 0) {
    console.error(
      `Dependencies under a license DougBot can't ship (add one to REVIEWED only after reading its terms):\n${problems.join("\n")}`,
    );
    process.exit(1);
  }
  console.log(`licenses ok (${checked} packages)`);
}
