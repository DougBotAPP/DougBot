import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  COMPUTER_SKILL_BYTES,
  COMPUTER_SKILL_HEAD_BYTES,
  COMPUTER_SKILL_ROOTS,
  COMPUTER_SKILLS_MAX,
  type ComputerSkillFolder,
  isComputerSkillFolder,
  type MachineReplies,
} from "@dougbot/adapters/machine-protocol";
import { RunnerError } from "./errors";

/**
 * The skills this computer's own Claude Code and Codex already have, brought into the workspace by the person who
 * connected it (docs/adr/doug-0153-skills-from-the-computer.md). Read only: one folder per skill straight under each of
 * `COMPUTER_SKILL_ROOTS` in the runner's home. A skill folder may be a link (installers link one folder into several
 * CLIs); inside it nothing that is a link is read, and nothing past `COMPUTER_SKILL_BYTES` leaves the computer.
 */

/** Folders a skill carries that are never the skill: a checkout's history, installed packages, caches. */
const LEFT_OUT = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".DS_Store", ".pytest_cache"]);
/** At most this many files read from one skill folder (`SKILL_LIMITS.maxFiles` on the server). */
const MAX_FILES = 3000;

/** The start of a file, at most `bytes` of it. */
async function headOf(file: string, bytes: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

const IO_CONCURRENCY = 32;

type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** Bounds concurrent leaf filesystem operations without ever deadlocking recursive directory walks. */
function createLimiter(max: number): Limiter {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** The files of a skill folder, its path inside it and size: no link followed, `LEFT_OUT` skipped, deterministic DFS sorted order. */
async function filesIn(
  dir: string,
  limit = MAX_FILES,
  run: Limiter = createLimiter(IO_CONCURRENCY),
): Promise<{ path: string; size: number }[]> {
  let discovered = 0;
  const walk = async (rel: string): Promise<{ path: string; size: number }[]> => {
    if (discovered >= limit) return [];
    let entries: import("node:fs").Dirent[];
    try {
      entries = await run(() => readdir(path.join(dir, rel), { withFileTypes: true }));
    } catch {
      return [];
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const tasks: Promise<{ path: string; size: number }[]>[] = [];
    for (const e of entries) {
      if (discovered >= limit) break;
      if (LEFT_OUT.has(e.name)) continue;
      const inside = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        tasks.push(walk(inside));
      } else if (e.isFile()) {
        discovered++;
        tasks.push(
          run(() => lstat(path.join(dir, inside))).then(
            (s) => [{ path: inside, size: s.size }],
            () => [],
          ),
        );
      }
    }
    if (tasks.length === 0) return [];
    const nested = await Promise.all(tasks);
    const out: { path: string; size: number }[] = [];
    for (const part of nested) {
      for (const item of part) out.push(item);
    }
    return out;
  };
  const found = await walk("");
  return found.length > limit ? found.slice(0, limit) : found;
}

/** A skill folder's own place: the folder itself, or where its link leads. Null when it isn't a folder. */
async function folderAt(home: string, folder: string): Promise<string | null> {
  const at = path.join(home, folder);
  try {
    const real = await realpath(at);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** `skills.find`: every skill folder under the roots, with the head of its `SKILL.md`. */
export async function findSkillFolders(home: string = os.homedir()): Promise<MachineReplies["skills.find"]> {
  const run = createLimiter(IO_CONCURRENCY);
  const perRoot = await Promise.all(
    COMPUTER_SKILL_ROOTS.map(async ({ root, cli }) => {
      let names: string[];
      try {
        names = (await run(() => readdir(path.join(home, root)))).sort();
      } catch {
        return [] as Array<{ folder: string; cli: (typeof COMPUTER_SKILL_ROOTS)[number]["cli"]; real: string }>;
      }
      const candidates = names.map((name) => `${root}/${name}`).filter((folder) => isComputerSkillFolder(folder));
      const resolved = await Promise.all(
        candidates.map(async (folder) => {
          const real = await run(() => folderAt(home, folder));
          return real ? { folder, cli, real } : null;
        }),
      );
      return resolved.filter((x): x is NonNullable<typeof x> => x !== null);
    }),
  );
  const all = perRoot.flat();
  const truncated = all.length > COMPUTER_SKILLS_MAX;
  const selected = truncated ? all.slice(0, COMPUTER_SKILLS_MAX) : all;
  const skills: ComputerSkillFolder[] = await Promise.all(
    selected.map(async ({ folder, cli, real }) => {
      const [files, head] = await Promise.all([
        filesIn(real, MAX_FILES, run),
        run(() => headOf(path.join(real, "SKILL.md"), COMPUTER_SKILL_HEAD_BYTES)),
      ]);
      return {
        folder,
        cli,
        head,
        files: files.length,
        bytes: files.reduce((sum, f) => sum + f.size, 0),
      };
    }),
  );
  return truncated ? { skills, truncated } : { skills };
}

/** `skills.read`: one skill folder whole, refused past `COMPUTER_SKILL_BYTES` or `MAX_FILES`. */
export async function readSkillFolder(
  folder: string,
  home: string = os.homedir(),
): Promise<MachineReplies["skills.read"]> {
  if (!isComputerSkillFolder(folder)) throw new RunnerError("bad_request", "Not a skill folder");
  const real = await folderAt(home, folder);
  if (!real) throw new RunnerError("not_found", `${folder} isn't on this computer`);
  const run = createLimiter(IO_CONCURRENCY);
  const listed = await filesIn(real, MAX_FILES + 1, run);
  if (listed.length > MAX_FILES) {
    throw new RunnerError("too_large", `${folder} has more than ${MAX_FILES} files`);
  }
  const total = listed.reduce((sum, f) => sum + f.size, 0);
  if (total > COMPUTER_SKILL_BYTES) {
    throw new RunnerError("too_large", `${folder} has ${total} bytes, more than ${COMPUTER_SKILL_BYTES}`);
  }
  let read = 0;
  let overflow = false;
  const loaded = await Promise.all(
    listed.map((f) =>
      run(async () => {
        if (overflow) return null;
        const data = await readFile(path.join(real, f.path)).catch(() => null);
        if (!data) return null;
        read += data.length;
        // Grown while being read: refused as if it had been that size.
        if (read > COMPUTER_SKILL_BYTES) {
          overflow = true;
          return null;
        }
        return { path: f.path, base64: data.toString("base64") };
      }),
    ),
  );
  if (overflow) {
    throw new RunnerError("too_large", `${folder} grew past ${COMPUTER_SKILL_BYTES} bytes`);
  }
  return { files: loaded.filter((f): f is NonNullable<typeof f> => f !== null) };
}
