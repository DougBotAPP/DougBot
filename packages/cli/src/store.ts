import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The sign-in, in a file only this person reads: `~/.config/dougbot/cli.json` (`%APPDATA%\dougbot` on Windows). An
 * agent's commands are refused in that folder (`SECRET_DIRS`, packages/adapters/src/command-policy.ts).
 */

export interface SignIn {
  server: string;
  workspace: { id: string; name: string };
  person: string;
  /** An app connection's tokens, or a personal token alone. */
  access: string;
  refresh?: string;
  clientId?: string;
  /** When `access` ends, in ms. */
  expiresAt?: number;
}

export interface Stored {
  /** The server this command was installed from: where `doug login` goes with none named. */
  server?: string;
  signIn?: SignIn;
  /** The agent of the last request, by workspace. */
  lastAgent?: Record<string, string>;
}

type Env = Record<string, string | undefined>;

export function configDir(env: Env = process.env, platform: string = process.platform): string {
  if (env.DOUG_CONFIG_DIR) return env.DOUG_CONFIG_DIR;
  if (platform === "win32") return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "dougbot");
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "dougbot");
}

export function createStore(dir = configDir()) {
  const file = join(dir, "cli.json");
  const read = (): Stored => {
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      return value && typeof value === "object" ? (value as Stored) : {};
    } catch {
      return {};
    }
  };
  return {
    file,
    read,
    /** Written whole beside it and moved into place: another `doug` reads the old file or the new one. */
    update(change: (stored: Stored) => Stored) {
      const next = change(read());
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}`;
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(temp, 0o600);
      renameSync(temp, file);
    },
    remove: () => rmSync(file, { force: true }),
  };
}
export type Store = ReturnType<typeof createStore>;
