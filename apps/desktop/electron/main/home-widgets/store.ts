/**
 * Persistent state of the desktop widget surfaces: which widgets live on this computer, their installation token,
 * window placement and size, active/paused flag, last snapshot and state cache, pending offline operations and the
 * last answer. Kept in the app config folder, written atomically (temp file + rename) and readable without Electron,
 * so the unit tests exercise the same file.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  DesktopWidgetInfo,
  WidgetAnswer,
  WidgetBounds,
  WidgetSizePreset,
  WidgetSnapshot,
} from "../../shared/home-widgets";
import { appConfigDir } from "../paths";

export interface QueuedOp {
  opId: string;
  path: string;
  op: "inc" | "dec" | "set" | "toggle" | "push" | "remove";
  value?: unknown;
  by?: number;
  at?: string;
}

export interface StoredWidget {
  orgId: string;
  widgetId: string;
  origin: string;
  title: string;
  icon: string;
  installId: string;
  token: string;
  active: boolean;
  size: WidgetSizePreset;
  theme: "dark" | "light";
  bounds: WidgetBounds | null;
  snapshot: WidgetSnapshot | null;
  etag: string | null;
  state: Record<string, unknown>;
  stateRev: number;
  queue: QueuedOp[];
  answer: WidgetAnswer | null;
  questionCount: number;
  questionLimit: number;
  pausedAt: string | null;
  addedAt: string;
  updatedAt: string;
  syncedAt: string | null;
}

export interface DesktopWidgetConfig {
  version: 1;
  deviceId: string;
  widgets: Record<string, StoredWidget>;
}

const CONFIG_FILE = "home-widgets-desktop.json";

export const widgetKey = (orgId: string, widgetId: string): string => `${orgId}:${widgetId}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function emptyConfig(): DesktopWidgetConfig {
  return { version: 1, deviceId: `desktop-${randomUUID()}`, widgets: {} };
}

function parseConfig(raw: unknown): DesktopWidgetConfig {
  if (!isRecord(raw)) return emptyConfig();
  const config = emptyConfig();
  if (typeof raw.deviceId === "string" && raw.deviceId.length >= 8 && raw.deviceId.length <= 128)
    config.deviceId = raw.deviceId;
  if (!isRecord(raw.widgets)) return config;
  for (const [key, value] of Object.entries(raw.widgets)) {
    if (!isRecord(value)) continue;
    const orgId = typeof value.orgId === "string" ? value.orgId : "";
    const widgetId = typeof value.widgetId === "string" ? value.widgetId : "";
    const origin = typeof value.origin === "string" ? value.origin : "";
    if (!orgId || !widgetId || !origin || key !== widgetKey(orgId, widgetId)) continue;
    const size: WidgetSizePreset =
      value.size === "p" || value.size === "m" || value.size === "g" || value.size === "xl" ? value.size : "m";
    const bounds = isRecord(value.bounds)
      ? {
          ...(typeof value.bounds.x === "number" ? { x: value.bounds.x } : {}),
          ...(typeof value.bounds.y === "number" ? { y: value.bounds.y } : {}),
          width: typeof value.bounds.width === "number" ? value.bounds.width : 384,
          height: typeof value.bounds.height === "number" ? value.bounds.height : 430,
        }
      : null;
    const queue = Array.isArray(value.queue)
      ? value.queue
          .filter(
            (op): op is QueuedOp =>
              isRecord(op) &&
              typeof op.opId === "string" &&
              typeof op.path === "string" &&
              (op.op === "inc" ||
                op.op === "dec" ||
                op.op === "set" ||
                op.op === "toggle" ||
                op.op === "push" ||
                op.op === "remove"),
          )
          .map((op) => ({ ...op }))
      : [];
    config.widgets[key] = {
      orgId,
      widgetId,
      origin,
      title: typeof value.title === "string" ? value.title : "Widget",
      icon: typeof value.icon === "string" ? value.icon : "widgets",
      installId: typeof value.installId === "string" ? value.installId : "",
      token: typeof value.token === "string" ? value.token : "",
      active: value.active === true,
      size,
      theme: value.theme === "light" ? "light" : "dark",
      bounds,
      snapshot: isRecord(value.snapshot) ? (value.snapshot as unknown as WidgetSnapshot) : null,
      etag: typeof value.etag === "string" ? value.etag : null,
      state: isRecord(value.state) ? value.state : {},
      stateRev: typeof value.stateRev === "number" ? value.stateRev : 0,
      queue,
      answer:
        isRecord(value.answer) && typeof value.answer.text === "string"
          ? (value.answer as unknown as WidgetAnswer)
          : null,
      questionCount: typeof value.questionCount === "number" ? value.questionCount : 0,
      questionLimit: typeof value.questionLimit === "number" ? value.questionLimit : 30,
      pausedAt: typeof value.pausedAt === "string" ? value.pausedAt : null,
      addedAt: typeof value.addedAt === "string" ? value.addedAt : new Date().toISOString(),
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString(),
      syncedAt: typeof value.syncedAt === "string" ? value.syncedAt : null,
    };
  }
  return config;
}

/** Tracks active stores with pending async writes so a fresh `new WidgetStore(dir)` never reads stale disk state. */
const pendingStoreByPath = new Map<string, WidgetStore>();

export class WidgetStore {
  readonly path: string;
  private config: DesktopWidgetConfig;
  private dirty = false;
  private scheduled = false;
  private writing = false;
  private disposed = false;
  private writeGen = 0;
  private flushWaiters: Array<() => void> = [];

  constructor(dir: string = appConfigDir()) {
    this.path = join(dir, CONFIG_FILE);
    this.config = this.read();
    if (!existsSync(this.path)) this.save();
  }

  private read(): DesktopWidgetConfig {
    const pending = pendingStoreByPath.get(this.path);
    if (pending && pending !== this) pending.flushSync();
    try {
      return parseConfig(JSON.parse(readFileSync(this.path, "utf8")));
    } catch {
      return emptyConfig();
    }
  }

  get deviceId(): string {
    return this.config.deviceId;
  }

  all(): StoredWidget[] {
    return Object.values(this.config.widgets);
  }

  list(orgId?: string): DesktopWidgetInfo[] {
    return this.all()
      .filter((entry) => !orgId || entry.orgId === orgId)
      .map((entry) => ({
        widgetId: entry.widgetId,
        orgId: entry.orgId,
        active: entry.active,
        title: entry.title,
        icon: entry.icon,
        size: entry.size,
        theme: entry.theme,
        pausedAt: entry.pausedAt,
      }));
  }

  get(orgId: string, widgetId: string): StoredWidget | null {
    return this.config.widgets[widgetKey(orgId, widgetId)] ?? null;
  }

  put(entry: StoredWidget): void {
    this.config.widgets[widgetKey(entry.orgId, entry.widgetId)] = entry;
    this.save();
  }

  remove(orgId: string, widgetId: string): boolean {
    const key = widgetKey(orgId, widgetId);
    if (!this.config.widgets[key]) return false;
    delete this.config.widgets[key];
    this.save();
    return true;
  }

  /** Schedules a coalesced, serialized async atomic write off the main thread. */
  save(): void {
    if (this.disposed) return;
    this.dirty = true;
    this.writeGen += 1;
    pendingStoreByPath.set(this.path, this);
    if (!this.scheduled && !this.writing) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        void this.drain();
      });
    }
  }

  private resolveFlushWaiters(): void {
    if (this.flushWaiters.length === 0) return;
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private async drain(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.dirty && !this.disposed) {
        this.dirty = false;
        const gen = this.writeGen;
        const payload = JSON.stringify(this.config);
        await this.writeAtomicAsync(payload, gen);
      }
    } finally {
      this.writing = false;
      if (this.dirty && !this.disposed) {
        void this.drain();
      } else {
        if (pendingStoreByPath.get(this.path) === this) pendingStoreByPath.delete(this.path);
        this.resolveFlushWaiters();
      }
    }
  }

  private async writeAtomicAsync(payload: string, gen: number): Promise<void> {
    if (this.disposed || gen !== this.writeGen) return;
    const dir = dirname(this.path);
    const tmp = `${this.path}.tmp-${process.pid}-${gen}`;
    try {
      await mkdir(dir, { recursive: true });
      if (this.disposed || gen !== this.writeGen) return;
      await writeFile(tmp, payload, { mode: 0o600 });
      if (this.disposed || gen !== this.writeGen) {
        await unlink(tmp).catch(() => {});
        return;
      }
      try {
        await rename(tmp, this.path);
      } catch {
        await unlink(tmp).catch(() => {});
        if (this.disposed || gen !== this.writeGen) return;
        await writeFile(this.path, payload, { mode: 0o600 });
      }
      await chmod(this.path, 0o600).catch(() => {
        // Windows and some filesystems ignore POSIX modes.
      });
    } catch {
      await unlink(tmp).catch(() => {});
    }
  }

  /** Waits until all queued async writes have been persisted to disk. */
  flush(): Promise<void> {
    if (!this.dirty && !this.writing && !this.scheduled) return Promise.resolve();
    if (!this.writing && !this.scheduled && this.dirty) void this.drain();
    return new Promise((resolve) => {
      this.flushWaiters.push(resolve);
    });
  }

  /** Synchronously flushes any dirty or in-flight state atomically to disk (explicit app shutdown / restart). */
  flushSync(): void {
    if (!this.dirty && !this.writing) {
      if (pendingStoreByPath.get(this.path) === this) pendingStoreByPath.delete(this.path);
      return;
    }
    this.dirty = false;
    this.writeGen += 1;
    const payload = JSON.stringify(this.config);
    const dir = dirname(this.path);
    const tmp = `${this.path}.tmp-${process.pid}-sync`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, payload, { mode: 0o600 });
    try {
      renameSync(tmp, this.path);
    } catch {
      writeFileSync(this.path, payload, { mode: 0o600 });
    }
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Windows and some filesystems ignore POSIX modes.
    }
    if (pendingStoreByPath.get(this.path) === this) pendingStoreByPath.delete(this.path);
    if (!this.writing) this.resolveFlushWaiters();
  }

  /** Flushes pending state synchronously and prevents any deferred background writes from running afterwards. */
  dispose(): void {
    this.flushSync();
    this.disposed = true;
    if (pendingStoreByPath.get(this.path) === this) pendingStoreByPath.delete(this.path);
    this.resolveFlushWaiters();
  }
}

export const __test = { parseConfig, CONFIG_FILE };
