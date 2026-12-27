import { randomUUID } from "node:crypto";
import { statSync, watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson, writeJson } from "./json-file";
import { bootId } from "./lock";
import { PARK_FILE } from "./park";

/**
 * An operator's standby (ADR 0176): `agentes-runner standby` asks the running runner to drop its link to the server
 * and keep everything else running (tasks, the agents' Chrome, their desktops, their programs and holds), so a pause of
 * the computer keeps them all; `agentes-runner resume` brings the link back. The ask is a file the runner reads the
 * moment it is written (and every second, should the watch miss it), answered in another once it applied it. It lapses
 * by itself, in the computer's own running time (`os.uptime`, which a paused computer doesn't count), unless asked
 * again, so a runner nobody resumes comes back.
 */

export const STANDBY_FILE = "standby.json";
export const STANDBY_ACK_FILE = "standby-ack.json";
/** How long a standby lasts, in running minutes, when not asked again. */
export const STANDBY_DEFAULT_MINUTES = 5;
export const STANDBY_MAX_MINUTES = 60;
/** How often the runner reads the ask besides watching it. */
export const STANDBY_POLL_MS = 1_000;

export interface StandbyAsk {
  id: string;
  /** The boot it was asked in: another boot's ask is void. */
  boot: string;
  /** `os.uptime()` seconds it lasts until; 0: resume. */
  until: number;
}

const file = (home: string, name: string) => path.join(home, name);

interface StandbyCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  parsed: StandbyAsk | null;
}
const MAX_STANDBY_CACHE = 64;
const standbyCache = new Map<string, StandbyCacheEntry>();

/** Writes the ask (`minutes` 0: resume) and returns it. */
export function askStandby(home: string, minutes: number, uptime = os.uptime()): StandbyAsk {
  const ask: StandbyAsk = { id: randomUUID(), boot: bootId(), until: minutes > 0 ? uptime + minutes * 60 : 0 };
  const target = file(home, STANDBY_FILE);
  writeJson(target, ask);
  standbyCache.delete(target);
  return ask;
}

export function readStandby(home: string): StandbyAsk | null {
  const target = file(home, STANDBY_FILE);
  let st: ReturnType<typeof statSync> | undefined;
  try {
    st = statSync(target, { throwIfNoEntry: false });
  } catch {
    standbyCache.delete(target);
    return null;
  }
  if (!st) {
    standbyCache.delete(target);
    return null;
  }
  const cached = standbyCache.get(target);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
    return cached.parsed;
  }
  const ask = readJson<StandbyAsk>(target);
  const parsed = ask && typeof ask.id === "string" && typeof ask.until === "number" ? ask : null;
  if (!standbyCache.has(target) && standbyCache.size >= MAX_STANDBY_CACHE) {
    const oldest = standbyCache.keys().next().value;
    if (oldest !== undefined) standbyCache.delete(oldest);
  }
  standbyCache.set(target, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, parsed });
  return parsed;
}

/** In force now: asked in this boot, and not lapsed. */
export function standbyOn(ask: StandbyAsk | null, uptime?: number, boot?: string): boolean {
  if (ask === null) return false;
  return ask.boot === (boot ?? bootId()) && ask.until > (uptime ?? os.uptime());
}

/** The runner applied the ask `id`. */
export function ackStandby(home: string, id: string) {
  writeJson(file(home, STANDBY_ACK_FILE), { id });
}

export function standbyAcked(home: string, id: string): boolean {
  return readJson<{ id?: unknown }>(file(home, STANDBY_ACK_FILE))?.id === id;
}

/**
 * Calls `onAsk` as soon as an ask is written: a resume right after the computer wakes from a snapshot puts it back on
 * the server at once instead of on the next poll. Returns how to stop watching; a folder that can't be watched
 * leaves the poll alone.
 */
export function watchStandby(home: string, onAsk: () => void): () => void {
  try {
    const watcher = watch(home, { persistent: false }, (_event, name) => {
      const fileName = name ? String(name) : "";
      if (!fileName || fileName === STANDBY_FILE || fileName === PARK_FILE) onAsk();
    });
    // Same typing gap as `watchConfig`: an unhandled "error" (the folder removed) would end the runner.
    (watcher as unknown as { on?: (event: "error", fn: () => void) => void }).on?.("error", () => watcher.close());
    return () => watcher.close();
  } catch {
    return () => {};
  }
}
