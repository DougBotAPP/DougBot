/** Structured lines for the desktop widget surfaces: identifiers, status and timings, never tokens or typed content. */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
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

export function logWidget(fields: WidgetLogFields): void {
  try {
    const dir = appLogDir();
    mkdirSync(dir, { recursive: true });
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (!SAFE_KEYS.has(key)) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") safe[key] = value;
    }
    appendFileSync(join(dir, "window.log"), `${Math.floor(Date.now() / 1000)} home-widgets ${JSON.stringify(safe)}\n`);
  } catch {
    // No log folder to write to.
  }
}
