import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SERVER_FOLDER = ".dougbot";

/**
 * Desktop and terminal have to agree, including discovery, backups and recovery. Tauri, Electron and the native
 * launcher wrote these headers before the split. owner-key, AGENTES_SECRET, server.json and the old database
 * filename are shared with agentes.chat and prove nothing. Leave ambiguous installs for an explicit --data.
 */
export function nativeDataFolder(home: string): string {
  const current = join(home, SERVER_FOLDER);
  const entry = lstatSync(current, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) throw new Error(`Refusing a linked data folder: ${current}. Use --data explicitly.`);
  if (entry) return current;

  return legacyDougBotFolder(home) ?? current;
}

/** Only an identified DougBot server can contribute an address to desktop discovery. */
export function legacyDougBotFolder(home: string): string | null {
  const legacy = join(home, ".agentes");
  const env = join(legacy, ".env");
  try {
    if (!lstatSync(legacy).isDirectory() || !lstatSync(env).isFile()) return null;
    const text = readFileSync(env, "utf8");
    if (/^# agentes\.chat on this computer\b/im.test(text)) return null;
    const desktop = /^# DougBot on this computer, run by the DougBot app\. Help:$/m;
    const native =
      /^# DougBot on this computer, with its database built in \((?:agentes|dougbot)-server\)\. The guide:$/m;
    const secret = /^(?:export[ \t]+)?DOUGBOT_SECRET[ \t]*=[ \t]*["']?[^\s#'"]/m;
    if (desktop.test(text) || native.test(text) || secret.test(text)) return legacy;
  } catch {
    // No readable DougBot settings.
  }
  return null;
}
