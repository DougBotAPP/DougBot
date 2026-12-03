/**
 * Makes sure the Electron binary is there before the app runs or is packaged. The package manager doesn't run
 * Electron's own install step (its download of the binary) for a workspace, so a fresh checkout has the package and
 * no program: this runs that step once, and again when a download fails for a reason the network gives (a busy
 * server, a dropped connection). Nothing happens when the binary is already installed.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ATTEMPTS = 3;
const NETWORK_FAILURE = /^(?:HTTPError: Response code (?:429|5\d\d) |TypeError: (?:fetch failed|terminated)$)/mu;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const electron = join(root, "node_modules", "electron");

/** The binary the package says it installed, and whether it is there. */
function installed(): boolean {
  try {
    const path = readFileSync(join(electron, "path.txt"), "utf8").trim();
    return path.length > 0 && existsSync(join(electron, "dist", path));
  } catch {
    return false;
  }
}

if (!existsSync(join(electron, "install.js"))) {
  process.stderr.write("Electron isn't installed: run `bun install` first.\n");
  process.exit(1);
}

if (installed()) process.exit(0);

for (let attempt = 1; ; attempt += 1) {
  const result = spawnSync("node", [join(electron, "install.js")], {
    stdio: ["inherit", "inherit", "pipe"],
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  process.stderr.write(result.stderr);
  if (result.status === 0) break;
  if (attempt === ATTEMPTS || !NETWORK_FAILURE.test(result.stderr)) process.exit(result.status ?? 1);
  process.stderr.write(`The Electron download failed (attempt ${attempt} of ${ATTEMPTS}). Trying again.\n`);
  await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
}
