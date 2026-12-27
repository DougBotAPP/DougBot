/**
 * The `doug` command in the terminal, from the app (docs/adr/doug-0220-local-folder-and-cli.md): the app carries the
 * program its server serves at `/install/doug.js` and runs it with its own runner, which is a Bun when told so, so a
 * computer with no Node.js has it too. Preferences › General turns it on and off.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { install, installedAt, programDir, uninstall } from "@dougbot/cli/install";
import { configDir, createStore } from "@dougbot/cli/store";
import type { DougCommand } from "../shared/types";
import { nativeBundleDir, runnerBinary } from "./paths";
import * as servers from "./servers";
import { appVersion } from "./version";

type Env = Record<string, string | undefined>;

const execFileAsync = promisify(execFile);
const program = () => join(nativeBundleDir(), "web", "install", "doug.js");
/** Which version of the app put it there: an update of the app brings its own, a `doug update` in between stays. */
const versionFile = (env: Env) => join(programDir(env), "app-version");

/** Null where this build doesn't carry it (a run from the source). */
export function dougCommand(env: Env = process.env): DougCommand | null {
  if (!runnerBinary() || !existsSync(program())) return null;
  return { path: installedAt(env) };
}

function put(env: Env): DougCommand {
  const runner = runnerBinary();
  if (!runner || !existsSync(program())) throw "not in this build";
  const at = install({ env, runtime: runner, runner, source: program() });
  if ("foreign" in at) return { path: null, foreign: at.foreign };
  writeFileSync(versionFile(env), appVersion());
  return { path: at.path };
}

export async function setDougCommand(on: boolean, env: Env = process.env): Promise<DougCommand> {
  if (on) {
    const state = put(env);
    // `doug login` goes to the server this app opens. One the person signed in to stays theirs.
    const server = servers.get().current;
    if (state.path && server) createStore(configDir(env)).update((s) => ({ ...s, server: s.server ?? server }));
    return state;
  }
  // The program ends its own connection to DougBot as it leaves. With no internet it leaves all the same.
  const runner = runnerBinary();
  const file = join(programDir(env), "doug.js");
  if (runner && existsSync(file)) {
    await execFileAsync(runner, [file, "uninstall", "--json"], {
      cwd: programDir(env),
      env: { ...env, BUN_BE_BUN: "1" } as NodeJS.ProcessEnv,
      timeout: 20_000,
      windowsHide: true,
    }).catch(() => {});
  }
  createStore(configDir(env)).remove();
  uninstall(env);
  return { path: null };
}

/** After an update of the app: the program it carries, and where the app is now. */
export function refreshDougCommand(env: Env = process.env): void {
  let from = "";
  try {
    from = readFileSync(versionFile(env), "utf8");
  } catch {
    // Put there by the installer of the site (or never installed): skip PATH scan.
    return;
  }
  if (from === appVersion()) return;
  if (!dougCommand(env)?.path) return;
  put(env);
}
