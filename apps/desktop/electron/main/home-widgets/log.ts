/** Structured lines for the desktop widget surfaces: identifiers, status and timings, never tokens or typed content. */
import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { api, inElectron } from "../api";
import { appLogDir } from "../paths";

export interface WidgetLogFields {
  event: string;
  orgId?: string;
  widgetId?: string;
  status?: string | number;
  errorCode?: string;
  latencyMs?: number;
  queue?: number;
  retryCount?: number;
  bytes?: number;
  [key: string]: unknown;
}

const SAFE_KEYS = new Set([
  "event",
  "orgId",
  "widgetId",
  "status",
  "errorCode",
  "latencyMs",
  "queue",
  "retryCount",
  "bytes",
  "action",
  "active",
  "count",
  "routinePaused",
  "routineResumed",
  "restored",
]);

const pendingByDir = new Map<string, string>();
const readyDirs = new Set<string>();
let draining = false;
let drainQueued = false;
let quitHookRegistered = false;

function ensureQuitFlush(): void {
  if (quitHookRegistered) return;
  quitHookRegistered = true;
  if (inElectron()) {
    try {
      api().app.on("will-quit", flushWidgetLogs);
    } catch {
      // Outside an Electron app lifecycle.
    }
  }
  process.once("beforeExit", flushWidgetLogs);
}

function drain(): void {
  drainQueued = false;
  if (draining || pendingByDir.size === 0) return;
  const first = pendingByDir.entries().next();
  if (first.done) return;
  const [dir, chunk] = first.value;
  pendingByDir.delete(dir);
  draining = true;
  const prep = readyDirs.has(dir)
    ? Promise.resolve()
    : mkdir(dir, { recursive: true }).then(() => {
        readyDirs.add(dir);
      });
  void prep
    .then(() => appendFile(join(dir, "window.log"), chunk))
    .catch(() => {
      // No log folder to write to.
    })
    .finally(() => {
      draining = false;
      if (pendingByDir.size > 0) drain();
    });
}

/** Synchronously flushes any buffered widget log lines (called on quit). */
export function flushWidgetLogs(): void {
  if (pendingByDir.size === 0) return;
  const entries = [...pendingByDir.entries()];
  pendingByDir.clear();
  for (const [dir, chunk] of entries) {
    try {
      if (!readyDirs.has(dir)) {
        mkdirSync(dir, { recursive: true });
        readyDirs.add(dir);
      }
      appendFileSync(join(dir, "window.log"), chunk);
    } catch {
      // No log folder to write to.
    }
  }
}

export function logWidget(fields: WidgetLogFields): void {
  try {
    const dir = appLogDir();
    const safe: Record<string, unknown> = {};
    for (const key in fields) {
      if (!SAFE_KEYS.has(key)) continue;
      const value = fields[key];
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") safe[key] = value;
    }
    const line = `${Math.floor(Date.now() / 1000)} home-widgets ${JSON.stringify(safe)}\n`;
    pendingByDir.set(dir, (pendingByDir.get(dir) ?? "") + line);
    ensureQuitFlush();
    if (!draining && !drainQueued) {
      drainQueued = true;
      queueMicrotask(drain);
    }
  } catch {
    // No log folder to write to.
  }
}
