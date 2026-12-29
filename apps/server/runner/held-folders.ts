import { realpath } from "node:fs/promises";
import path from "node:path";
import type { MachineRequest } from "@dougbot/adapters";

const REALPATH_TTL_MS = 5_000;
const REALPATH_MAX_ENTRIES = 256;
const realpathCache = new Map<string, { value: string; expiresAt: number }>();

async function cachedRealpath(folder: string): Promise<string> {
  const now = Date.now();
  const cached = realpathCache.get(folder);
  if (cached && cached.expiresAt > now) return cached.value;
  const value = await realpath(folder).catch(() => path.resolve(folder));
  if (realpathCache.has(folder)) {
    realpathCache.delete(folder);
  } else if (realpathCache.size >= REALPATH_MAX_ENTRIES) {
    const oldest = realpathCache.keys().next().value;
    if (oldest !== undefined) realpathCache.delete(oldest);
  }
  realpathCache.set(folder, { value, expiresAt: now + REALPATH_TTL_MS });
  return value;
}

/** `AgentScope.readOnlyFolders`: a person's own project, whose mission works in a copy (docs/adr/doug-0220). */
const asked = (req: Pick<MachineRequest, "agent">): string[] => {
  const folders = req.agent?.readOnlyFolders;
  return Array.isArray(folders)
    ? folders.filter((f): f is string => typeof f === "string" && path.isAbsolute(f) && f.length > 1).slice(0, 20)
    : [];
};

function resolveAll(folders: string[]): Promise<string[]> {
  if (folders.length === 0) return Promise.resolve([]);
  const now = Date.now();
  const out = new Array<string>(folders.length);
  let pending: Promise<void>[] | null = null;
  for (let i = 0; i < folders.length; i++) {
    const folder = folders[i] as string;
    const cached = realpathCache.get(folder);
    if (cached && cached.expiresAt > now) {
      out[i] = cached.value;
    } else {
      pending ??= [];
      const idx = i;
      pending.push(
        cachedRealpath(folder).then((val) => {
          out[idx] = val;
        }),
      );
    }
  }
  return pending ? Promise.all(pending).then(() => out) : Promise.resolve(out);
}

/** The held folders as real paths. */
export const heldFolders = (req: Pick<MachineRequest, "agent">): Promise<string[]> => resolveAll(asked(req));

/** The held folders in every spelling a command may name them by: as asked, and where they really are. */
export const heldNames = async (req: Pick<MachineRequest, "agent">): Promise<string[]> => {
  const raw = asked(req);
  if (raw.length === 0) return [];
  return [...new Set([...raw, ...(await resolveAll(raw))])];
};
