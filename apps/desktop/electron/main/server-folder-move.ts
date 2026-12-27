/**
 * The server here out of the folder it shared with the agentes.chat app (docs/adr/doug-0206-own-folders.md).
 * Both apps kept their server in `~/.agentes`, so with both on one computer each took the other's folder for its own:
 * one ran the other's database, migrated it with its own migrations, and then neither could open it. DougBot's server
 * now lives in `~/.dougbot` (`paths.ts`), and the one the app made in `~/.agentes` moves there, whole and once, by a
 * rename: nothing is copied or deleted, and the agentes.chat app finds `~/.agentes` empty and makes its own.
 *
 * A folder moves only when it is the app's own: it holds the owner key the app writes (`installed` is `app`) and the
 * app's record (`local-server.json`) says it set one up. A terminal install is the person's own, run by its service
 * with that folder written in it, and stays. A folder a live server holds stays this time, and moves at a later start.
 */
import { lstatSync, opendirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { Folder, installed, notHeld, taken } from "./server-folder";

// The runner homes move after the local server. Its previous path is gone by then.
let movedTo: string | null = null;
export const movedServerTo = (folder: string) => movedTo === folder;

/** What the app does with the two folders at its start. */
export type FolderPlan = "own" | "move";

export interface FolderFacts {
  /** `~/.dougbot` holds something (an empty folder doesn't count). */
  ownTaken: boolean;
  /** What `~/.agentes` holds, as `installed` reads it. */
  legacy: "none" | "app" | "terminal";
  /** The app's record says it set up a server here (`local-server.json`'s `run` or `owner`). */
  madeByApp: boolean;
}

/** `move` only for the app's own server in `~/.agentes` with nothing yet in `~/.dougbot`; `own` otherwise. */
export function folderPlan(facts: FolderFacts): FolderPlan {
  if (facts.ownTaken) return "own";
  return facts.legacy === "app" && facts.madeByApp ? "move" : "own";
}

/** Something is at `path` other than an empty folder. Stops after reading the first directory entry. */
export function holdsSomething(path: string): boolean {
  if (!taken(path)) return false;
  try {
    const dir = opendirSync(path);
    try {
      return dir.readSync() !== null;
    } finally {
      dir.closeSync();
    }
  } catch {
    // A file, or a folder that can't be read: never moved over.
    return true;
  }
}

/**
 * The server here's folder for this start: `own` (`~/.dougbot`), after `legacy`'s (`~/.agentes`) moved there when it
 * is the app's own. A move that can't happen now (a live server holds the folder, the rename failed) leaves it where
 * it was, and this start uses it there: the next start tries again.
 */
export function settleServerFolder(
  own: string,
  legacy: string,
  madeByApp: boolean,
  note: (line: string) => void,
): string {
  const ownStat = lstatSync(own, { throwIfNoEntry: false });
  if (ownStat?.isSymbolicLink()) throw new Error(`Refusing a linked data folder: ${own}`);
  if (ownStat && holdsSomething(own)) return own;
  if (!lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) return own;
  const from = new Folder(legacy);
  const plan = folderPlan({ ownTaken: false, legacy: installed(from), madeByApp });
  if (plan === "own") return own;
  // A stale local-server.json can survive removal of DougBot's original server.
  if (taken(from.env())) {
    try {
      if (
        !lstatSync(from.env()).isFile() ||
        /^# agentes\.chat on this computer\b/im.test(readFileSync(from.env(), "utf8"))
      )
        return own;
    } catch {
      return own;
    }
  }
  try {
    notHeld(from);
  } catch (error) {
    note(`the server here stays in ${legacy} this time: ${error instanceof Error ? error.message : String(error)}`);
    return legacy;
  }
  try {
    // An empty `~/.dougbot` (made by hand) gives way: a folder renames onto an empty one only on some systems.
    if (taken(own)) rmdirSync(own);
    renameSync(legacy, own);
    movedTo = own;
  } catch (error) {
    note(
      `the server here stays in ${legacy} this time: it didn't move (${error instanceof Error ? error.message : String(error)})`,
    );
    return legacy;
  }
  note(`the server here moved from ${legacy} to ${own}, its own folder: the agentes.chat app keeps ${legacy}`);
  return own;
}
