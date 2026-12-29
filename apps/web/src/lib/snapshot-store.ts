import type { SnapshotStorage } from "@dougbot/client";
import { inExtension } from "./extension-env";

const DB = "agentes";
const STORE = "snapshot";
/**
 * The extension's side panel keeps its own conversations with agents (docs/adr/doug-0078-browser-extension.md,
 * addendum 2026-12-18): its snapshot is its own too, so a tab of the site never starts from the panel's list, nor the
 * panel from the site's, where both share the browser's storage.
 */
const SURFACE = inExtension() ? ".chrome" : "";
const KEY = `chats${SURFACE}`;

/** One IndexedDB connection, opened on first use (null where IndexedDB is blocked: private mode, old browsers). */
let db: Promise<IDBDatabase | null> | null = null;
function open(): Promise<IDBDatabase | null> {
  db ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return db;
}

async function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const conn = await open();
  if (!conn) return null;
  return new Promise((resolve) => {
    try {
      const req = op(conn.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Set while a snapshot is saved, read at boot before IndexedDB opens (`main.tsx`). */
export const SNAPSHOT_MARK = `agentes.snapshot.v1${SURFACE}`;
const HAS_KEY = SNAPSHOT_MARK;

function markSnapshot(present: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (present) {
      if (localStorage.length > 0 && localStorage.getItem(HAS_KEY) === "1") return;
      localStorage.setItem(HAS_KEY, "1");
    } else {
      if (localStorage.length === 0 || localStorage.getItem(HAS_KEY) === null) return;
      localStorage.removeItem(HAS_KEY);
    }
  } catch {
    // Storage unavailable (private mode); fall back to IndexedDB directly.
  }
}

function skipColdRead(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    if (localStorage.length === 0) return true;
    return localStorage.getItem(HAS_KEY) !== "1";
  } catch {
    return false;
  }
}

/** The conversations snapshot (`createSnapshot`) in IndexedDB: never throws, a failure just means no snapshot. */
export const snapshotStore: SnapshotStorage = {
  read: async () => {
    if (skipColdRead()) return null;
    const value = await run<unknown>("readonly", (s) => s.get(KEY));
    return typeof value === "string" ? value : null;
  },
  write: async (value) => {
    await run("readwrite", (s) => s.put(value, KEY));
    markSnapshot(true);
  },
  remove: async () => {
    markSnapshot(false);
    await run("readwrite", (s) => s.delete(KEY));
  },
};
