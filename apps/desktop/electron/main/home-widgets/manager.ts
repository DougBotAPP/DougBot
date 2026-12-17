/**
 * The desktop widget surfaces' runtime: installation lifecycle, snapshot polling, optimistic state operations with an
 * offline queue, asks, actions and the management operations (edit, pause/resume, remove from desktop, delete).
 * It holds no Electron objects: `windows.ts` supplies the window adapter, so this file runs in unit tests with fakes.
 */
import { randomUUID } from "node:crypto";
import { release } from "node:os";
import { applyHomeWidgetStateOps } from "@dougbot/ui/home-widgets";
import type {
  DesktopWidgetInfo,
  WidgetActionResponse,
  WidgetAskResponse,
  WidgetBounds,
  WidgetDisplayStatus,
  WidgetOpacity,
  WidgetOpacityMode,
  WidgetSizePreset,
  WidgetSnapshot,
  WidgetSurfaceState,
  WidgetUserOp,
} from "../../shared/home-widgets";
import {
  DEFAULT_WIDGET_OPACITY,
  normalizeWidgetOpacity,
  WIDGET_MAX_HEIGHT,
  WIDGET_MAX_WIDTH,
  WIDGET_MIN_HEIGHT,
  WIDGET_MIN_WIDTH,
  WIDGET_OPACITY_LIMITS,
  WIDGET_SIZES,
} from "../../shared/home-widgets";
import { goodId } from "../ids";
import { logWidget } from "./log";
import { appRequest, type RemoteAnswer, RemoteError, remoteErrorOf, runtimeRequest } from "./remote";
import { type StoredWidget, WidgetStore, widgetKey } from "./store";

const POLL_MS = 2_000;
const RETRY_BASE_MS = 1_500;
const RETRY_MAX_MS = 10_000;
const STATE_PATH_PREFIX = "/api/home-widgets/v1/";

export interface WidgetWindowAdapter {
  /** Create or show the surface window for `key` (never a second one). */
  open(key: string, entry: StoredWidget, state: WidgetSurfaceState, options: { focus: boolean }): void;
  push(key: string, state: WidgetSurfaceState): void;
  close(key: string): void;
  focus(key: string): void;
  resize(key: string, width: number, height: number): void;
  setPinned(key: string, pinned: boolean): void;
  openPage(url: string): void | Promise<void>;
  openExternal(url: string): void | Promise<void>;
  /** Tell the open app pages that a widget on the desktop changed. */
  notifyMainPages(origin: string, payload: { type: "changed" | "removed"; orgId: string; widgetId: string }): void;
}

const noopAdapter: WidgetWindowAdapter = {
  open: () => {},
  push: () => {},
  close: () => {},
  focus: () => {},
  resize: () => {},
  setPinned: () => {},
  openPage: () => {},
  openExternal: () => {},
  notifyMainPages: () => {},
};

type Phase = "active" | "unauthorized" | "inactive" | "error";

interface Runtime {
  key: string;
  entry: StoredWidget;
  phase: Phase;
  error: string | null;
  offline: boolean;
  syncing: boolean;
  closed: boolean;
  inFlightSnapshot: boolean;
  flushing: Promise<void> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
}

let adapter: WidgetWindowAdapter = noopAdapter;
let store: WidgetStore | null = null;
let storeDir: string | undefined;
const runtimes = new Map<string, Runtime>();
let closingAll = false;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nowIso = (): string => new Date().toISOString();

function getStore(): WidgetStore {
  store ??= new WidgetStore(storeDir);
  return store;
}

export function setWidgetWindowAdapter(next: WidgetWindowAdapter): void {
  adapter = next;
}

export function resetHomeWidgetsForTests(dir?: string): void {
  for (const runtime of [...runtimes.values()]) stopRuntime(runtime, false);
  runtimes.clear();
  store = null;
  storeDir = dir;
  adapter = noopAdapter;
  closingAll = false;
}

/** Keeping the directory override for tests that reuse configurePaths instead. */
export function useStoreDirectory(dir: string | undefined): void {
  storeDir = dir;
  store = null;
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer) clearTimeout(timer);
  return null;
}

function schedulePoll(runtime: Runtime, delay: number): void {
  if (runtime.closed || runtime.phase !== "active" || !runtime.entry.active) return;
  runtime.pollTimer = clearTimer(runtime.pollTimer);
  runtime.pollTimer = setTimeout(
    () => {
      runtime.pollTimer = null;
      void pollSnapshot(runtime);
    },
    Math.max(0, delay),
  );
  runtime.pollTimer.unref?.();
}

function scheduleFlushRetry(runtime: Runtime, delay: number): void {
  if (runtime.closed || runtime.phase !== "active" || !runtime.entry.active) return;
  runtime.retryTimer = clearTimer(runtime.retryTimer);
  runtime.retryTimer = setTimeout(
    () => {
      runtime.retryTimer = null;
      if (!runtime.closed && runtime.phase === "active" && runtime.entry.active && runtime.entry.queue.length > 0)
        void flushQueue(runtime);
    },
    Math.max(0, delay),
  );
  runtime.retryTimer.unref?.();
}

function retryDelay(retryCount: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, Math.min(retryCount - 1, 4)));
}

function displayStatus(runtime: Runtime): WidgetDisplayStatus {
  if (runtime.phase === "unauthorized") return "unauthorized";
  if (runtime.phase === "inactive") return "inactive";
  if (runtime.phase === "error") return "error";
  if (runtime.entry.snapshot) return "ready";
  if (runtime.offline) return "offline";
  if (runtime.error) return "error";
  return "loading";
}

export function surfaceState(runtime: Runtime): WidgetSurfaceState {
  const entry = runtime.entry;
  return {
    widgetId: entry.widgetId,
    orgId: entry.orgId,
    server: entry.origin,
    title: entry.title,
    icon: entry.icon,
    active: entry.active,
    status: displayStatus(runtime),
    snapshot: entry.snapshot,
    state: { ...entry.state },
    stateRev: entry.stateRev,
    queueCount: entry.queue.length,
    syncing: runtime.syncing,
    offline: runtime.offline,
    error: runtime.error,
    syncedAt: entry.syncedAt,
    size: entry.size,
    theme: entry.theme,
    pinned: entry.pinned,
    opacity: { ...entry.opacity },
    answer: entry.answer,
    questionCount: entry.questionCount,
    questionLimit: entry.questionLimit,
  };
}

function push(runtime: Runtime): void {
  if (runtime.closed) return;
  adapter.push(runtime.key, surfaceState(runtime));
}

function saveEntry(entry: StoredWidget): void {
  entry.updatedAt = nowIso();
  getStore().put(entry);
}

function notifyChanged(runtime: Runtime): void {
  const entry = runtime.entry;
  adapter.notifyMainPages(entry.origin, { type: "changed", orgId: entry.orgId, widgetId: entry.widgetId });
}

function ensureRuntime(entry: StoredWidget, options: { focus?: boolean; openWindow?: boolean } = {}): Runtime {
  const key = widgetKey(entry.orgId, entry.widgetId);
  const existing = runtimes.get(key);
  if (existing && !existing.closed) {
    existing.entry = entry;
    return existing;
  }
  const runtime: Runtime = {
    key,
    entry,
    phase: entry.active ? "active" : "inactive",
    error: null,
    offline: false,
    syncing: false,
    closed: false,
    inFlightSnapshot: false,
    flushing: null,
    pollTimer: null,
    retryTimer: null,
    retryCount: 0,
  };
  runtimes.set(key, runtime);
  if (entry.active && options.openWindow !== false) {
    adapter.open(key, entry, surfaceState(runtime), { focus: options.focus === true });
    schedulePoll(runtime, 0);
  }
  return runtime;
}

function stopRuntime(runtime: Runtime, closeWindow = true): void {
  if (runtime.closed) return;
  runtime.closed = true;
  runtime.phase = "inactive";
  runtime.pollTimer = clearTimer(runtime.pollTimer);
  runtime.retryTimer = clearTimer(runtime.retryTimer);
  runtimes.delete(runtime.key);
  if (closeWindow) adapter.close(runtime.key);
}

function isSnapshot(value: unknown, widgetId: string): value is WidgetSnapshot {
  if (!isRecord(value)) return false;
  if (value.id !== widgetId) return false;
  if (typeof value.title !== "string") return false;
  if (!isRecord(value.spec) || !isRecord(value.stateSchema) || !isRecord(value.state)) return false;
  if (typeof value.stateRev !== "number") return false;
  return true;
}

function applySnapshot(runtime: Runtime, snapshot: WidgetSnapshot, etag: string | null): void {
  const entry = runtime.entry;
  entry.title = snapshot.title || entry.title;
  entry.icon = snapshot.spec.icon || entry.icon;
  entry.snapshot = snapshot;
  entry.etag = etag;
  entry.stateRev = snapshot.stateRev;
  if (entry.queue.length === 0) entry.state = { ...snapshot.state };
  entry.answer = snapshot.answer ?? null;
  if (typeof snapshot.questionCount === "number") entry.questionCount = snapshot.questionCount;
  if (typeof snapshot.questionLimit === "number") entry.questionLimit = snapshot.questionLimit;
}

function failSnapshot(runtime: Runtime, message: string, status: number, errorCode: string, started: number): void {
  runtime.retryCount += 1;
  const delay = retryDelay(runtime.retryCount);
  runtime.error = message;
  logWidget({
    event: "home_widget.desktop_snapshot_error",
    orgId: runtime.entry.orgId,
    widgetId: runtime.entry.widgetId,
    status,
    errorCode,
    latencyMs: Date.now() - started,
    retryCount: runtime.retryCount,
  });
  push(runtime);
  schedulePoll(runtime, delay);
}

async function pollSnapshot(runtime: Runtime): Promise<void> {
  if (runtime.closed || runtime.phase !== "active" || !runtime.entry.active) return;
  if (runtime.inFlightSnapshot) return;
  runtime.inFlightSnapshot = true;
  const started = Date.now();
  const entry = runtime.entry;
  const hadNotice = runtime.offline || runtime.error !== null;
  try {
    const answer = await runtimeRequest(
      entry.origin,
      "GET",
      `${STATE_PATH_PREFIX}${encodeURIComponent(entry.token)}/snapshot`,
      undefined,
      entry.etag,
    );
    if (runtime.closed || runtime.phase !== "active" || !entry.active) return;
    if (answer.status === 304) {
      runtime.offline = false;
      runtime.error = null;
      runtime.retryCount = 0;
      entry.syncedAt = nowIso();
      if (hadNotice) push(runtime);
      if (entry.queue.length > 0) void flushQueue(runtime);
      schedulePoll(runtime, POLL_MS);
      return;
    }
    if (answer.status === 401) {
      await handleUnauthorized(runtime);
      return;
    }
    if (answer.status === 404) {
      handleDeleted(runtime);
      return;
    }
    if (answer.status !== 200 || !isSnapshot(answer.body, entry.widgetId)) {
      const remote = remoteErrorOf(answer);
      failSnapshot(
        runtime,
        "Não foi possível atualizar, mostrando o último salvo.",
        answer.status,
        remote.code,
        started,
      );
      return;
    }
    applySnapshot(runtime, answer.body, answer.etag);
    runtime.offline = false;
    runtime.error = null;
    runtime.retryCount = 0;
    entry.syncedAt = nowIso();
    saveEntry(entry);
    push(runtime);
    logWidget({
      event: "home_widget.desktop_snapshot",
      orgId: entry.orgId,
      widgetId: entry.widgetId,
      status: 200,
      latencyMs: Date.now() - started,
    });
    if (entry.queue.length > 0) void flushQueue(runtime);
    schedulePoll(runtime, POLL_MS);
  } catch (error) {
    if (runtime.closed || runtime.phase !== "active" || !entry.active) return;
    const remote =
      error instanceof RemoteError
        ? error
        : new RemoteError(error instanceof Error ? error.message : String(error), 0, "network");
    if (remote.status === 0) runtime.offline = true;
    failSnapshot(
      runtime,
      remote.status === 0
        ? "Sem conexão · mostrando o último salvo."
        : "Não foi possível atualizar, mostrando o último salvo.",
      remote.status,
      remote.code,
      started,
    );
  } finally {
    runtime.inFlightSnapshot = false;
  }
}

export async function refreshWidget(key: string): Promise<void> {
  const runtime = runtimes.get(key);
  if (!runtime || runtime.closed || runtime.phase !== "active" || !runtime.entry.active) return;
  runtime.pollTimer = clearTimer(runtime.pollTimer);
  await pollSnapshot(runtime);
}

async function flushQueue(runtime: Runtime): Promise<void> {
  if (runtime.closed || runtime.phase !== "active" || !runtime.entry.active) return;
  if (runtime.flushing) return runtime.flushing;
  const entry = runtime.entry;
  if (entry.queue.length === 0) {
    if (runtime.syncing) {
      runtime.syncing = false;
      push(runtime);
    }
    return;
  }
  runtime.syncing = true;
  push(runtime);
  const batch = entry.queue.slice();
  const started = Date.now();
  runtime.flushing = (async () => {
    try {
      const answer = await runtimeRequest(
        entry.origin,
        "POST",
        `${STATE_PATH_PREFIX}${encodeURIComponent(entry.token)}/state`,
        { ops: batch },
      );
      if (runtime.closed || runtime.phase !== "active" || !entry.active) return;
      if (answer.status === 200 && isRecord(answer.body)) {
        const result = answer.body as { state?: Record<string, unknown>; stateRev?: number };
        const ids = new Set(batch.map((op) => op.opId));
        entry.queue = entry.queue.filter((op) => !ids.has(op.opId));
        if (entry.queue.length === 0 && isRecord(result.state)) {
          entry.state = result.state;
          if (typeof result.stateRev === "number") entry.stateRev = result.stateRev;
        }
        runtime.offline = false;
        runtime.error = null;
        runtime.retryCount = 0;
        runtime.retryTimer = clearTimer(runtime.retryTimer);
        runtime.syncing = false;
        entry.syncedAt = nowIso();
        saveEntry(entry);
        push(runtime);
        notifyChanged(runtime);
        logWidget({
          event: "home_widget.desktop_state_sync",
          orgId: entry.orgId,
          widgetId: entry.widgetId,
          status: 200,
          latencyMs: Date.now() - started,
          queue: entry.queue.length,
        });
      } else if (answer.status === 401) {
        runtime.syncing = false;
        await handleUnauthorized(runtime);
      } else if (answer.status === 404) {
        runtime.syncing = false;
        handleDeleted(runtime);
      } else if (answer.status === 422) {
        // Invalid operation: drop the rejected batch so the queue cannot jam, then reload the canonical state.
        const ids = new Set(batch.map((op) => op.opId));
        entry.queue = entry.queue.filter((op) => !ids.has(op.opId));
        runtime.syncing = false;
        runtime.error = "Alteração inválida · estado recarregado.";
        saveEntry(entry);
        push(runtime);
        logWidget({
          event: "home_widget.desktop_state_rejected",
          orgId: entry.orgId,
          widgetId: entry.widgetId,
          status: 422,
          errorCode: remoteErrorOf(answer).code,
        });
        runtime.pollTimer = clearTimer(runtime.pollTimer);
        schedulePoll(runtime, 100);
      } else {
        runtime.syncing = false;
        runtime.retryCount += 1;
        runtime.error = "Não foi possível atualizar, mostrando o último salvo.";
        if (answer.status === 0) runtime.offline = true;
        push(runtime);
        logWidget({
          event: "home_widget.desktop_state_error",
          orgId: entry.orgId,
          widgetId: entry.widgetId,
          status: answer.status,
          errorCode: remoteErrorOf(answer).code,
          latencyMs: Date.now() - started,
          retryCount: runtime.retryCount,
          queue: entry.queue.length,
        });
        scheduleFlushRetry(runtime, retryDelay(runtime.retryCount));
      }
    } catch (error) {
      if (runtime.closed || runtime.phase !== "active" || !entry.active) return;
      const remote =
        error instanceof RemoteError
          ? error
          : new RemoteError(error instanceof Error ? error.message : String(error), 0, "network");
      runtime.syncing = false;
      if (remote.status === 0) runtime.offline = true;
      runtime.retryCount += 1;
      runtime.error = "Não foi possível atualizar, mostrando o último salvo.";
      push(runtime);
      logWidget({
        event: "home_widget.desktop_state_error",
        orgId: entry.orgId,
        widgetId: entry.widgetId,
        status: remote.status,
        errorCode: remote.code,
        latencyMs: Date.now() - started,
        retryCount: runtime.retryCount,
        queue: entry.queue.length,
      });
      scheduleFlushRetry(runtime, retryDelay(runtime.retryCount));
    } finally {
      runtime.flushing = null;
      if (
        !runtime.closed &&
        runtime.phase === "active" &&
        entry.active &&
        entry.queue.length > 0 &&
        !runtime.retryTimer &&
        !runtime.syncing
      ) {
        queueMicrotask(() => {
          if (
            !runtime.closed &&
            runtime.phase === "active" &&
            runtime.entry.active &&
            runtime.entry.queue.length > 0 &&
            !runtime.flushing &&
            !runtime.retryTimer
          )
            void flushQueue(runtime);
        });
      }
    }
  })();
  return runtime.flushing;
}

async function handleUnauthorized(runtime: Runtime): Promise<void> {
  if (runtime.closed) return;
  const entry = runtime.entry;
  runtime.phase = "unauthorized";
  runtime.pollTimer = clearTimer(runtime.pollTimer);
  runtime.retryTimer = clearTimer(runtime.retryTimer);
  runtime.offline = false;
  runtime.syncing = false;
  runtime.flushing = null;
  // Session expired or token revoked: local cache and queued state go at once.
  entry.snapshot = null;
  entry.etag = null;
  entry.state = {};
  entry.stateRev = 0;
  entry.queue = [];
  entry.answer = null;
  entry.questionCount = 0;
  runtime.error = "Sessão expirada · Entre novamente no DougBot";
  saveEntry(entry);
  push(runtime);
  logWidget({
    event: "home_widget.desktop_auth_revoked",
    orgId: entry.orgId,
    widgetId: entry.widgetId,
    errorCode: "auth_revoked",
  });
  try {
    const answer = await appRequest(
      entry.origin,
      "GET",
      `/api/app/organizations/${encodeURIComponent(entry.orgId)}/home-widgets/${encodeURIComponent(entry.widgetId)}`,
      undefined,
      { timeoutMs: 6_000 },
    );
    if (runtime.closed) return;
    if (answer.status === 404) {
      handleDeleted(runtime);
      return;
    }
    if (answer.status === 200) {
      runtime.error = "Reconecte este widget no DougBot";
      push(runtime);
    }
  } catch {
    // Keep the session message; the person signs in again from the app.
  }
}

function handleDeleted(runtime: Runtime): void {
  if (runtime.closed) return;
  const entry = runtime.entry;
  logWidget({
    event: "home_widget.desktop_deleted_elsewhere",
    orgId: entry.orgId,
    widgetId: entry.widgetId,
    status: 404,
  });
  stopRuntime(runtime, true);
  getStore().remove(entry.orgId, entry.widgetId);
  adapter.notifyMainPages(entry.origin, { type: "removed", orgId: entry.orgId, widgetId: entry.widgetId });
}

function widgetPageUrl(entry: StoredWidget, extra = ""): string {
  return `${entry.origin}/douggy-widgets/index.html?org=${encodeURIComponent(entry.orgId)}#/widget/${encodeURIComponent(entry.widgetId)}${extra}`;
}

function permissionUrl(entry: StoredWidget): string {
  const connector = entry.snapshot?.pending?.connector ?? entry.snapshot?.spec.connector;
  if (connector?.id) {
    const bg = connector.bgTitle ? "&bg=1" : "";
    return `${entry.origin}/douggy-widgets/index.html?org=${encodeURIComponent(entry.orgId)}#/permitir?w=${encodeURIComponent(connector.id)}${bg}&wid=${encodeURIComponent(entry.widgetId)}`;
  }
  return widgetPageUrl(entry);
}

function infoOf(entry: StoredWidget): DesktopWidgetInfo {
  return {
    widgetId: entry.widgetId,
    orgId: entry.orgId,
    active: entry.active,
    title: entry.title,
    icon: entry.icon,
    size: entry.size,
    theme: entry.theme,
    pinned: entry.pinned,
    opacity: { ...entry.opacity },
    pausedAt: entry.pausedAt,
  };
}

function validateOrigin(origin: string): void {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw "Servidor inválido";
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== origin) throw "Servidor inválido";
}

/** Adds a widget to the desktop: creates (or reuses) the installation token and opens the surface window. */
export async function addToDesktop(origin: string, orgId: string, widgetId: string): Promise<DesktopWidgetInfo> {
  validateOrigin(origin);
  if (!goodId(orgId) || !goodId(widgetId)) throw "Widget inválido";
  const started = Date.now();
  const current = getStore().get(orgId, widgetId);
  if (current) {
    const runtime = runtimes.get(widgetKey(orgId, widgetId));
    if (!current.active) {
      const result = await setActiveEntry(current, true);
      return result.widget;
    }
    if (runtime && !runtime.closed) {
      adapter.focus(runtime.key);
      if (runtime.phase === "active") void pollSnapshot(runtime);
      return infoOf(current);
    }
    ensureRuntime(current, { focus: true });
    return infoOf(current);
  }
  const answer = await appRequest(
    origin,
    "POST",
    `/api/app/organizations/${encodeURIComponent(orgId)}/home-widgets/${encodeURIComponent(widgetId)}/installs`,
    {
      deviceId: getStore().deviceId,
      platform: "desktop",
      appVersion: `desktop-${process.versions.electron ?? "dev"}`,
      osVersion: `${process.platform} ${release()}`.slice(0, 80),
    },
    { timeoutMs: 8_000 },
  );
  if (answer.status === 401) throw "Sessão expirada · Entre novamente no DougBot";
  if (answer.status === 404) throw "Widget não encontrado";
  if (answer.status === 403) throw "Sem permissão para adicionar este widget";
  if (answer.status !== 201 || !isRecord(answer.body)) throw "Não foi possível adicionar à área de trabalho";
  const token = answer.body.token;
  const install = isRecord(answer.body.install) ? answer.body.install : null;
  const installId = install && typeof install.id === "string" ? install.id : "";
  if (typeof token !== "string" || !/^hw_[0-9a-f]{64}$/.test(token) || !goodId(installId))
    throw "Não foi possível adicionar à área de trabalho";
  const now = nowIso();
  const entry: StoredWidget = {
    orgId,
    widgetId,
    origin,
    title: "Widget",
    icon: "widgets",
    installId,
    token,
    active: true,
    size: "m",
    theme: "dark",
    pinned: false,
    opacity: { ...DEFAULT_WIDGET_OPACITY },
    bounds: null,
    snapshot: null,
    etag: null,
    state: {},
    stateRev: 0,
    queue: [],
    answer: null,
    questionCount: 0,
    questionLimit: 30,
    pausedAt: null,
    addedAt: now,
    updatedAt: now,
    syncedAt: null,
  };
  getStore().put(entry);
  ensureRuntime(entry, { focus: true });
  logWidget({
    event: "home_widget.desktop_added",
    orgId,
    widgetId,
    active: true,
    latencyMs: Date.now() - started,
  });
  adapter.notifyMainPages(origin, { type: "changed", orgId, widgetId });
  return infoOf(entry);
}

export function listDesktopWidgets(orgId: string): DesktopWidgetInfo[] {
  if (!goodId(orgId)) return [];
  return getStore().list(orgId);
}

/** Deactivates or reactivates a widget on this computer; the window stays open with a clear paused state. */
async function setActiveEntry(
  entry: StoredWidget,
  active: boolean,
): Promise<{ widget: DesktopWidgetInfo; routinePaused: boolean; routineResumed: boolean }> {
  const key = widgetKey(entry.orgId, entry.widgetId);
  if (entry.active === active) {
    return { widget: infoOf(entry), routinePaused: false, routineResumed: false };
  }
  const answer = await appRequest(
    entry.origin,
    "POST",
    `/api/app/organizations/${encodeURIComponent(entry.orgId)}/home-widgets/${encodeURIComponent(entry.widgetId)}/installs/${encodeURIComponent(entry.installId)}/pause`,
    { paused: !active },
    { timeoutMs: 8_000 },
  );
  if (answer.status === 401) throw "Sessão expirada · Entre novamente no DougBot";
  if (answer.status === 403) throw "Sem permissão para alterar este widget";
  if (answer.status === 404) throw "Instalação não encontrada · adicione o widget de novo";
  if (answer.status !== 200) throw "Não foi possível alterar o widget agora";
  const body = isRecord(answer.body) ? answer.body : {};
  const routinePaused = body.routinePaused === true;
  const routineResumed = body.routineResumed === true;
  entry.active = active;
  entry.pausedAt = active ? null : nowIso();
  if (active) {
    saveEntry(entry);
    const existing = runtimes.get(key);
    if (existing && !existing.closed) {
      existing.phase = "active";
      existing.error = null;
      existing.offline = false;
      existing.retryCount = 0;
      existing.pollTimer = clearTimer(existing.pollTimer);
      existing.retryTimer = clearTimer(existing.retryTimer);
      push(existing);
      schedulePoll(existing, 0);
      if (entry.queue.length > 0) void flushQueue(existing);
    } else {
      ensureRuntime(entry, { focus: true });
    }
  } else {
    saveEntry(entry);
    const runtime = runtimes.get(key);
    if (runtime && !runtime.closed) {
      runtime.phase = "inactive";
      runtime.error = null;
      runtime.offline = false;
      runtime.syncing = false;
      runtime.pollTimer = clearTimer(runtime.pollTimer);
      runtime.retryTimer = clearTimer(runtime.retryTimer);
      push(runtime);
    }
  }
  logWidget({
    event: "home_widget.desktop_active_changed",
    orgId: entry.orgId,
    widgetId: entry.widgetId,
    active,
    routinePaused,
    routineResumed,
  });
  adapter.notifyMainPages(entry.origin, { type: "changed", orgId: entry.orgId, widgetId: entry.widgetId });
  return { widget: infoOf(entry), routinePaused, routineResumed };
}

export async function setDesktopWidgetActive(
  origin: string,
  orgId: string,
  widgetId: string,
  active: boolean,
): Promise<{ widget: DesktopWidgetInfo; routinePaused: boolean; routineResumed: boolean }> {
  validateOrigin(origin);
  const entry = getStore().get(orgId, widgetId);
  if (!entry) throw "Widget não está na área de trabalho";
  if (entry.origin !== origin) throw "Servidor inválido";
  return setActiveEntry(entry, active);
}

async function removeEntry(entry: StoredWidget): Promise<void> {
  const key = widgetKey(entry.orgId, entry.widgetId);
  const answer = await appRequest(
    entry.origin,
    "DELETE",
    `/api/app/organizations/${encodeURIComponent(entry.orgId)}/home-widgets/${encodeURIComponent(entry.widgetId)}/installs/${encodeURIComponent(entry.installId)}`,
    undefined,
    { timeoutMs: 8_000 },
  );
  if (answer.status === 401) throw "Sessão expirada · Entre novamente no DougBot";
  if (answer.status !== 200 && answer.status !== 404) throw "Não foi possível remover da área de trabalho agora";
  const body = isRecord(answer.body) ? answer.body : {};
  const runtime = runtimes.get(key);
  if (runtime) stopRuntime(runtime, true);
  getStore().remove(entry.orgId, entry.widgetId);
  logWidget({
    event: "home_widget.desktop_removed",
    orgId: entry.orgId,
    widgetId: entry.widgetId,
    routinePaused: body.routinePaused === true,
  });
  adapter.notifyMainPages(entry.origin, { type: "changed", orgId: entry.orgId, widgetId: entry.widgetId });
}

export async function removeFromDesktop(origin: string, orgId: string, widgetId: string): Promise<void> {
  validateOrigin(origin);
  const entry = getStore().get(orgId, widgetId);
  if (!entry) return;
  if (entry.origin !== origin) throw "Servidor inválido";
  await removeEntry(entry);
}

async function deleteEntry(entry: StoredWidget): Promise<void> {
  const key = widgetKey(entry.orgId, entry.widgetId);
  const answer = await appRequest(
    entry.origin,
    "DELETE",
    `/api/app/organizations/${encodeURIComponent(entry.orgId)}/home-widgets/${encodeURIComponent(entry.widgetId)}`,
    undefined,
    { timeoutMs: 8_000 },
  );
  if (answer.status === 401) throw "Sessão expirada · Entre novamente no DougBot";
  if (answer.status !== 200 && answer.status !== 404) throw "Não foi possível apagar o widget agora";
  const runtime = runtimes.get(key);
  if (runtime) stopRuntime(runtime, true);
  getStore().remove(entry.orgId, entry.widgetId);
  logWidget({
    event: "home_widget.desktop_deleted",
    orgId: entry.orgId,
    widgetId: entry.widgetId,
    status: 200,
  });
  adapter.notifyMainPages(entry.origin, { type: "changed", orgId: entry.orgId, widgetId: entry.widgetId });
}

export async function deleteFromDesktop(origin: string, orgId: string, widgetId: string): Promise<void> {
  validateOrigin(origin);
  const entry = getStore().get(orgId, widgetId);
  if (!entry) return;
  if (entry.origin !== origin) throw "Servidor inválido";
  await deleteEntry(entry);
}

/** Local cleanup after the authenticated page already deleted a widget. */
export function forgetLocalWidget(origin: string, orgId: string, widgetId: string): void {
  validateOrigin(origin);
  const key = widgetKey(orgId, widgetId);
  const runtime = runtimes.get(key);
  if (runtime) stopRuntime(runtime, true);
  const entry = getStore().get(orgId, widgetId);
  if (entry && entry.origin === origin) getStore().remove(orgId, widgetId);
}

/** Called by the authenticated page after a change so the surface reflects it in well under a second. */
export function notifyWidgetChangedFromPage(origin: string, orgId: string, widgetId?: string): void {
  const entries = getStore()
    .all()
    .filter((entry) => entry.orgId === orgId && entry.origin === origin);
  for (const entry of entries) {
    if (widgetId && entry.widgetId !== widgetId) continue;
    const runtime = runtimes.get(widgetKey(entry.orgId, entry.widgetId));
    if (!runtime || runtime.closed || runtime.phase !== "active" || !entry.active) continue;
    runtime.pollTimer = clearTimer(runtime.pollTimer);
    void pollSnapshot(runtime);
  }
}

function runtimeOf(key: string): Runtime {
  const runtime = runtimes.get(key);
  if (!runtime || runtime.closed) throw "Widget indisponível";
  return runtime;
}

export function getSurfaceState(key: string): WidgetSurfaceState {
  return surfaceState(runtimeOf(key));
}

export function applyUserOps(key: string, rawOps: unknown): WidgetSurfaceState {
  const runtime = runtimeOf(key);
  const entry = runtime.entry;
  if (runtime.phase !== "active" || !entry.active) throw "Widget desativado. Ative para usar.";
  if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > 100) throw "Alteração inválida";
  const schema = entry.snapshot?.stateSchema ?? entry.snapshot?.spec.stateSchema ?? {};
  const ops = rawOps.map((raw) => {
    if (!isRecord(raw) || typeof raw.path !== "string" || !(raw.path in schema)) throw "Alteração inválida";
    const op = raw.op;
    if (op !== "inc" && op !== "dec" && op !== "set" && op !== "toggle" && op !== "push" && op !== "remove")
      throw "Alteração inválida";
    const next: WidgetUserOp & { opId: string; at: string } = {
      opId: `dw-${randomUUID()}`,
      path: raw.path,
      op,
      at: nowIso(),
    };
    if (typeof raw.by === "number") next.by = raw.by;
    if ("value" in raw) next.value = raw.value;
    return next;
  });
  const applied = applyHomeWidgetStateOps(schema, entry.state, ops);
  if (!applied.ok) throw "Alteração inválida";
  entry.state = applied.state;
  entry.queue.push(...ops);
  saveEntry(entry);
  push(runtime);
  logWidget({
    event: "home_widget.desktop_state_op_queued",
    orgId: entry.orgId,
    widgetId: entry.widgetId,
    queue: entry.queue.length,
  });
  if (!runtime.offline) void flushQueue(runtime);
  else schedulePoll(runtime, retryDelay(Math.max(1, runtime.retryCount)));
  return surfaceState(runtime);
}

export async function askWidget(key: string, rawQuestion: unknown): Promise<WidgetAskResponse> {
  const runtime = runtimeOf(key);
  if (runtime.phase !== "active" || !runtime.entry.active) throw "Widget desativado. Ative para usar.";
  const question = typeof rawQuestion === "string" ? rawQuestion.replace(/\s+/g, " ").trim() : "";
  if (!question) throw "Digite uma pergunta.";
  if (question.length > 500) throw "Pergunta inválida (máximo 500 caracteres).";
  const entry = runtime.entry;
  try {
    const answer = await runtimeRequest(
      entry.origin,
      "POST",
      `${STATE_PATH_PREFIX}${encodeURIComponent(entry.token)}/ask`,
      { question },
      undefined,
      { timeoutMs: 15_000 },
    );
    if (runtime.closed) throw "Widget indisponível";
    if (answer.status === 200 && isRecord(answer.body)) {
      const body = answer.body as unknown as WidgetAskResponse;
      entry.answer = { text: body.answer, at: body.at, expiresAt: body.expiresAt };
      entry.questionCount = typeof body.used === "number" ? body.used : entry.questionCount + 1;
      entry.questionLimit = typeof body.limit === "number" ? body.limit : entry.questionLimit;
      saveEntry(entry);
      push(runtime);
      logWidget({
        event: "home_widget.desktop_ask",
        orgId: entry.orgId,
        widgetId: entry.widgetId,
        status: 200,
      });
      return body;
    }
    if (answer.status === 401) {
      await handleUnauthorized(runtime);
      throw runtime.error ?? "Sessão expirada · Entre novamente no DougBot";
    }
    if (answer.status === 404) {
      handleDeleted(runtime);
      throw "Widget apagado";
    }
    const remote = remoteErrorOf(answer);
    if (answer.status === 403 && remote.code === "home_widget.permission_required") {
      throw "Permita o acesso ao widget antes de perguntar.";
    }
    if (answer.status === 429 && remote.code === "home_widget.question_limit") {
      entry.questionCount = entry.questionLimit || 30;
      saveEntry(entry);
      push(runtime);
      throw "Limite de 30 perguntas por dia atingido. Renova amanhã às 00:00.";
    }
    if (answer.status === 422) throw "Pergunta inválida (máximo 500 caracteres).";
    logWidget({
      event: "home_widget.desktop_ask_error",
      orgId: entry.orgId,
      widgetId: entry.widgetId,
      status: answer.status,
      errorCode: remote.code,
    });
    throw "Não foi possível perguntar agora.";
  } catch (error) {
    if (error instanceof RemoteError) {
      if (error.status === 0) {
        runtime.offline = true;
        push(runtime);
        throw "Perguntar precisa de internet";
      }
      throw "Não foi possível perguntar agora.";
    }
    throw error;
  }
}

export async function runWidgetAction(
  key: string,
  rawActionKey: unknown,
  confirm: boolean,
): Promise<WidgetActionResponse> {
  const runtime = runtimeOf(key);
  if (runtime.phase !== "active" || !runtime.entry.active) throw "Widget desativado. Ative para usar.";
  const actionKey = typeof rawActionKey === "string" ? rawActionKey : "";
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(actionKey)) throw "Ação inválida";
  const entry = runtime.entry;
  try {
    const answer = await runtimeRequest(
      entry.origin,
      "POST",
      `${STATE_PATH_PREFIX}${encodeURIComponent(entry.token)}/actions/${encodeURIComponent(actionKey)}`,
      { confirm: confirm === true },
      undefined,
      { timeoutMs: 12_000 },
    );
    if (runtime.closed) throw "Widget indisponível";
    if (answer.status === 200 && isRecord(answer.body)) {
      const result = answer.body as unknown as WidgetActionResponse;
      if (result.status === "done") {
        if (result.dataPatch && entry.snapshot) {
          entry.snapshot = { ...entry.snapshot, data: result.dataPatch };
        }
        if (result.state && typeof result.stateRev === "number") {
          entry.state = result.state;
          entry.stateRev = result.stateRev;
        }
        saveEntry(entry);
        push(runtime);
        notifyChanged(runtime);
        logWidget({
          event: "home_widget.desktop_action",
          orgId: entry.orgId,
          widgetId: entry.widgetId,
          action: actionKey,
          status: "done",
        });
        runtime.pollTimer = clearTimer(runtime.pollTimer);
        schedulePoll(runtime, 150);
      } else {
        logWidget({
          event: "home_widget.desktop_action",
          orgId: entry.orgId,
          widgetId: entry.widgetId,
          action: actionKey,
          status: result.status,
        });
      }
      return result;
    }
    if (answer.status === 401) {
      await handleUnauthorized(runtime);
      throw runtime.error ?? "Sessão expirada · Entre novamente no DougBot";
    }
    if (answer.status === 404) {
      handleDeleted(runtime);
      throw "Widget apagado";
    }
    const remote = remoteErrorOf(answer);
    if (answer.status === 403 && remote.code === "home_widget.permission_required") {
      logWidget({
        event: "home_widget.desktop_action_refused",
        orgId: entry.orgId,
        widgetId: entry.widgetId,
        action: actionKey,
        errorCode: "permission",
      });
      throw "Permissão necessária para esta ação.";
    }
    throw "Ação recusada";
  } catch (error) {
    if (error instanceof RemoteError) {
      if (error.status === 0) {
        runtime.offline = true;
        push(runtime);
        throw "Esta ação precisa de internet";
      }
      throw "Não foi possível concluir a ação.";
    }
    throw error;
  }
}

export function rememberBounds(key: string, bounds: WidgetBounds): void {
  const runtime = runtimes.get(key);
  if (!runtime || runtime.closed) return;
  const width = Math.max(WIDGET_MIN_WIDTH, Math.min(WIDGET_MAX_WIDTH, Math.round(bounds.width)));
  const height = Math.max(WIDGET_MIN_HEIGHT, Math.min(WIDGET_MAX_HEIGHT, Math.round(bounds.height)));
  runtime.entry.bounds = {
    ...(typeof bounds.x === "number" ? { x: Math.round(bounds.x) } : {}),
    ...(typeof bounds.y === "number" ? { y: Math.round(bounds.y) } : {}),
    width,
    height,
  };
  getStore().save();
}

export function resizeWidgetWindow(key: string, width: number, height: number): void {
  const runtime = runtimeOf(key);
  const w = Math.max(WIDGET_MIN_WIDTH, Math.min(WIDGET_MAX_WIDTH, Math.round(width)));
  const h = Math.max(WIDGET_MIN_HEIGHT, Math.min(WIDGET_MAX_HEIGHT, Math.round(height)));
  runtime.entry.bounds = { ...(runtime.entry.bounds ?? {}), width: w, height: h };
  adapter.resize(key, w, h);
  getStore().save();
}

export function openExternalUrl(key: string, rawUrl: unknown): void {
  runtimeOf(key);
  if (typeof rawUrl !== "string") throw "Link inválido";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw "Link inválido";
  }
  if (url.protocol !== "https:" || rawUrl.length > 2048 || /\s/.test(rawUrl)) throw "Link inválido";
  void Promise.resolve(adapter.openExternal(url.href)).catch(() => {});
}

export interface ManagementResult {
  widget?: DesktopWidgetInfo;
  routinePaused?: boolean;
  routineResumed?: boolean;
  refreshed?: boolean;
  refreshStatus?: string;
}

function parseOpacityNumber(raw: unknown, label: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) throw `${label} inválida`;
  return Math.round(raw * 100) / 100;
}

export async function manageWidget(
  key: string,
  rawAction: unknown,
  args: Record<string, unknown>,
): Promise<ManagementResult> {
  const runtime = runtimeOf(key);
  const entry = runtime.entry;
  const action = typeof rawAction === "string" ? rawAction : "";
  switch (action) {
    case "edit":
      await adapter.openPage(widgetPageUrl(entry));
      return {};
    case "permissions":
      await adapter.openPage(entry.snapshot?.spec.connector ? permissionUrl(entry) : widgetPageUrl(entry));
      return {};
    case "reconnect":
      await adapter.openPage(widgetPageUrl(entry));
      return {};
    case "resolve": {
      const snapshot = entry.snapshot;
      const needsPermission = snapshot?.permissionRequired && snapshot.permission !== "granted";
      await adapter.openPage(needsPermission ? permissionUrl(entry) : widgetPageUrl(entry));
      return {};
    }
    case "signIn":
      await adapter.openPage(
        `${entry.origin}/login?redirect=${encodeURIComponent(
          `/douggy-widgets/index.html?org=${entry.orgId}#/widget/${entry.widgetId}`,
        )}`,
      );
      return {};
    case "refresh": {
      runtime.pollTimer = clearTimer(runtime.pollTimer);
      runtime.error = null;
      let answer: RemoteAnswer;
      try {
        answer = await appRequest(
          entry.origin,
          "POST",
          `/api/app/organizations/${encodeURIComponent(entry.orgId)}/home-widgets/${encodeURIComponent(entry.widgetId)}/refresh`,
          {},
          { timeoutMs: 60_000 },
        );
      } catch (error) {
        const remote =
          error instanceof RemoteError
            ? error
            : new RemoteError(error instanceof Error ? error.message : String(error), 0, "network");
        throw remote.status === 0 ? "Atualizar precisa de internet" : "Não foi possível atualizar agora";
      }
      if (answer.status === 401) throw "Sessão expirada · Entre novamente no DougBot";
      if (answer.status === 403) throw "Sem permissão para atualizar este widget";
      if (answer.status === 404) throw "Widget não encontrado";
      if (answer.status !== 200) throw "Não foi possível atualizar agora";
      const payload = isRecord(answer.body) ? answer.body : {};
      const result = isRecord(payload.result) ? payload.result : null;
      const refreshStatus = typeof result?.status === "string" ? result.status : "";
      runtime.offline = false;
      runtime.retryCount = 0;
      await pollSnapshot(runtime);
      return { widget: infoOf(entry), refreshed: refreshStatus === "ok", refreshStatus };
    }
    case "pause": {
      const result = await setActiveEntry(entry, false);
      return { widget: result.widget, routinePaused: result.routinePaused, routineResumed: result.routineResumed };
    }
    case "activate": {
      const result = await setActiveEntry(entry, true);
      return { widget: result.widget, routinePaused: result.routinePaused, routineResumed: result.routineResumed };
    }
    case "remove":
      await removeEntry(entry);
      return {};
    case "delete":
      await deleteEntry(entry);
      return {};
    case "setSize": {
      const size = args.size;
      if (size !== "p" && size !== "m" && size !== "g" && size !== "xl") throw "Tamanho inválido";
      const preset: WidgetSizePreset = size;
      entry.size = preset;
      const dims = WIDGET_SIZES[preset];
      entry.bounds = { ...(entry.bounds ?? {}), width: dims.width, height: dims.height };
      adapter.resize(key, dims.width, dims.height);
      getStore().save();
      push(runtime);
      logWidget({
        event: "home_widget.desktop_size_changed",
        orgId: entry.orgId,
        widgetId: entry.widgetId,
        action: preset,
      });
      return { widget: infoOf(entry) };
    }
    case "setTheme": {
      entry.theme = args.theme === "light" ? "light" : "dark";
      getStore().save();
      push(runtime);
      return { widget: infoOf(entry) };
    }
    case "setPinned": {
      if (typeof args.pinned !== "boolean") throw "Estado de fixação inválido";
      entry.pinned = args.pinned;
      adapter.setPinned(key, entry.pinned);
      getStore().save();
      push(runtime);
      logWidget({
        event: "home_widget.desktop_pin_changed",
        orgId: entry.orgId,
        widgetId: entry.widgetId,
        pinned: entry.pinned,
      });
      return { widget: infoOf(entry) };
    }
    case "setOpacity": {
      const patch: Record<string, unknown> = isRecord(args.opacity) ? args.opacity : args;
      const current = entry.opacity ?? DEFAULT_WIDGET_OPACITY;
      let mode: WidgetOpacityMode;
      if (patch.mode === undefined) mode = current.mode;
      else if (patch.mode === "normal" || patch.mode === "smart" || patch.mode === "manual") mode = patch.mode;
      else throw "Modo de opacidade inválido";
      const next: WidgetOpacity = normalizeWidgetOpacity({
        mode,
        value: parseOpacityNumber(
          patch.value,
          "Opacidade manual",
          WIDGET_OPACITY_LIMITS.manualMin,
          WIDGET_OPACITY_LIMITS.manualMax,
          current.value,
        ),
        smartIdle: parseOpacityNumber(
          patch.smartIdle,
          "Opacidade em repouso",
          WIDGET_OPACITY_LIMITS.smartIdleMin,
          WIDGET_OPACITY_LIMITS.smartIdleMax,
          current.smartIdle,
        ),
      });
      entry.opacity = next;
      getStore().save();
      push(runtime);
      logWidget({
        event: "home_widget.desktop_opacity_changed",
        orgId: entry.orgId,
        widgetId: entry.widgetId,
        action: next.mode,
        opacityValue: next.value,
        smartIdle: next.smartIdle,
      });
      return { widget: infoOf(entry) };
    }
    default:
      throw "Ação desconhecida";
  }
}

export function pushAll(): void {
  for (const runtime of runtimes.values()) push(runtime);
}

/** Reopens the active widgets when the app starts, with their cached state and placement. */
export function restoreActiveWidgets(): void {
  closingAll = false;
  for (const entry of getStore().all()) {
    if (!entry.active) continue;
    if (runtimes.has(widgetKey(entry.orgId, entry.widgetId))) continue;
    ensureRuntime(entry, { focus: false });
  }
}

/** The app is leaving: close the surfaces without dropping their configuration. */
export function suspendHomeWidgets(): void {
  closingAll = true;
  for (const runtime of [...runtimes.values()]) {
    runtime.closed = true;
    runtime.pollTimer = clearTimer(runtime.pollTimer);
    runtime.retryTimer = clearTimer(runtime.retryTimer);
    runtimes.delete(runtime.key);
  }
}

/** A surface window closed by the person (not by our own quit/remove): drop it from the desktop and its installation. */
export function windowClosedExternally(key: string): void {
  if (closingAll) return;
  const runtime = runtimes.get(key);
  if (!runtime) return;
  const entry = runtime.entry;
  stopRuntime(runtime, false);
  void removeEntry(entry).catch(() => {
    // Offline or signed out: keep the local flag inactive so the list can reconcile later.
    entry.active = false;
    entry.pausedAt = nowIso();
    getStore().put(entry);
  });
}

export function currentRuntimeKeys(): string[] {
  return [...runtimes.keys()];
}

export { widgetKey };
