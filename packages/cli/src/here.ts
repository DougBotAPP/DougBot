import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { dougbotEnv } from "@dougbot/setup/src/env";

/**
 * This computer as DougBot knows it: the connections of the runner here (apps/server/runner/config.ts), each a home
 * with the computer's id, and the runner's own command for allowing a folder. The connection's token is in the same
 * file and is never read out of it.
 */

export interface Home {
  dir: string;
  machineId: string;
}

type Env = Record<string, string | undefined>;

export function homesHere(env: Env = process.env, home = homedir()): Home[] {
  const named = dougbotEnv(env, "DOUGBOT_RUNNER_HOME");
  const bases = named ? [named] : [join(home, ".dougbot-runner"), join(home, ".agentes-runner")];
  const inside = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() || d.isSymbolicLink())
        .map((d) => join(dir, d.name));
    } catch {
      return [];
    }
  };
  const found: Home[] = [];
  for (const base of bases)
    for (const dir of [base, ...inside(join(base, "orgs")), ...inside(join(base, "host", "orgs"))]) {
      try {
        const { machineId } = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { machineId?: unknown };
        if (typeof machineId === "string" && machineId) found.push({ dir, machineId });
      } catch {}
    }
  return found;
}

const plain = (name: string) =>
  name
    .toLowerCase()
    .replace(/\.(local|lan|home)$/, "")
    .replace(/[^a-z0-9]/g, "");

let cachedHost: string | undefined;
const defaultHost = () => (cachedHost ??= hostname());

/** Whether an agent's computer is this one: its id in a home here, else its name (a runner of root's hides its home). */
export function isHere(
  computer: { id: string; name: string } | null,
  homes: Home[] = homesHere(),
  host?: string,
): boolean {
  if (!computer) return false;
  if (homes.some((h) => h.machineId === computer.id)) return true;
  const localHost = plain(host ?? defaultHost());
  return localHost !== "" && plain(computer.name) === localHost;
}

/** What runs the runner here: the desktop app's own program, or the one the terminal's installer left. */
function runnerOf(home: Home, env: Env): { file: string; args: string[] } | null {
  if (env.DOUG_RUNNER && existsSync(env.DOUG_RUNNER)) return { file: env.DOUG_RUNNER, args: [] };
  for (const base of [home.dir, dirname(dirname(home.dir)), dirname(dirname(dirname(home.dir)))])
    for (const name of ["dougbot-runner", "agentes-runner"]) {
      if (process.platform === "win32") {
        const bun = join(base, "runtime", "bun.exe");
        const bundle = join(base, `${name}.mjs`);
        if (existsSync(bun) && existsSync(bundle)) return { file: bun, args: [bundle] };
      } else if (existsSync(join(base, "bin", name))) return { file: join(base, "bin", name), args: [] };
    }
  return null;
}

/** How the computer answered: `refused` is its own reason (a system's folder). `absent`: its program isn't here. */
export type Allowed = "allowed" | "absent" | { refused: string };

/** Allows `folder` for the agent on this computer, as the person would in the app's Preferences. */
export function allowHere(home: Home, folder: string, handle: string, env: Env = process.env): Promise<Allowed> {
  const runner = runnerOf(home, env);
  if (!runner) return Promise.resolve("absent");
  const { BUN_BE_BUN: _, ...clean } = env;
  return new Promise((resolve) => {
    const child = spawn(
      runner.file,
      [...runner.args, "folders", "allow", folder, "--agent", handle, "--home", home.dir],
      { stdio: ["ignore", "ignore", "pipe"], env: { ...clean, DOUGBOT_RUNNER_HOME: home.dir }, windowsHide: true },
    );
    let said = "";
    child.stderr?.setEncoding("utf8").on("data", (text: string) => {
      said = `${said}${text}`.slice(-2_000);
    });
    const events = child as unknown as EventEmitter;
    events.on("error", () => resolve("absent"));
    events.on("close", (code: number | null) =>
      resolve(code === 0 ? "allowed" : { refused: said.trim().split("\n").at(-1) ?? "" }),
    );
  });
}
