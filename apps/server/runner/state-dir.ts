/**
 * An agent's own state lives in `.dougbot` in its folder: its browser's profile (its logins), a mission's files, its
 * phone's and desktop's files (docs/adr/doug-0206-own-folders.md). Runners before kept it in `.agentes`, the name
 * agentes.chat still uses, so a folder that still has one gets it renamed, once and whole: nothing is copied, a
 * login in the browser's profile stays, and a process that holds a file there keeps it.
 *
 * It happens where the runner meets a folder that may hold one: an agent's folder (`agentWorkspace`), a mission's
 * repository when its files are read or written, an agent's home on the desktop. A folder that already has `.dougbot`
 * is left as it is, `.agentes` beside it untouched.
 */
import { lstatSync, renameSync } from "node:fs";
import path from "node:path";
import { AGENT_STATE_DIR, LEGACY_STATE_DIR } from "@dougbot/adapters/command-policy";

const MAX_LOOKED = 4_096;

/** Folders already looked at by this process: one look each (bounded). */
const looked = new Set<string>();

/** `parent/.agentes` becomes `parent/.dougbot` when it is a real folder and `.dougbot` isn't there. Never throws. */
export function adoptStateDir(parent: string): void {
  if (looked.has(parent)) return;
  if (looked.size >= MAX_LOOKED) {
    const oldest = looked.values().next().value;
    if (oldest !== undefined) looked.delete(oldest);
  }
  looked.add(parent);
  const from = path.join(parent, LEGACY_STATE_DIR);
  const to = path.join(parent, AGENT_STATE_DIR);
  try {
    // A link (a mission worktree's to its repository's) is never followed nor moved: its target is adopted itself.
    if (!lstatSync(from).isDirectory()) return;
  } catch {
    return;
  }
  try {
    lstatSync(to);
    return;
  } catch {
    // Nothing there: it moves.
  }
  try {
    renameSync(from, to);
  } catch {
    // Left for the next process: a folder another user owns, a disk that refuses.
    looked.delete(parent);
  }
}

/**
 * For a path inside `root` that names a `.dougbot` folder (`repo/.dougbot/mission.md`): each such folder's parent is
 * adopted first. Paths outside `root` are left alone.
 */
export function adoptStateDirsOn(root: string, rel: string): void {
  if (!rel.includes(AGENT_STATE_DIR)) return;
  const parts = rel.split(/[\\/]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] !== AGENT_STATE_DIR) continue;
    const parent = path.resolve(root, ...parts.slice(0, i));
    if (parent === root || parent.startsWith(`${root}${path.sep}`)) adoptStateDir(parent);
  }
}

/** For tests: forget which folders were looked at. */
export function forgetLookedFolders(): void {
  looked.clear();
}
