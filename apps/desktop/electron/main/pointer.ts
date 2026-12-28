/**
 * Point DougBot at anything on your screen or use the quick-ask shortcut without switching apps.
 *
 * - Full-screen transparent, frameless, always-on-top, non-activating panel window (`pointer`) placed over the display
 *   under the cursor.
 * - Hit-tests the UI element under the cursor via `screen-hit.ts` (temporarily toggling click-through on macOS so
 *   `AXUIElementCopyElementAtPosition` reaches the app underneath without clicking it).
 * - Posts questions to the selected agent's DM (defaulting to the workspace's Right Hand / Doug) with `screen` context
 *   and an optional cropped PNG screenshot, then polls replies and live agent status inline.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { SCREEN_LIMITS } from "@dougbot/ui/screen-ref";
import type { BrowserWindow, Display } from "electron";
import {
  defaultHold,
  type HoldControl,
  type PointerShortcutKind,
  type PointerShortcutUpdate,
  parseHold,
} from "../shared/pointer-shortcut";
import type {
  PointerAgent,
  PointerAskInput,
  PointerAskResult,
  PointerCreateTaskInput,
  PointerCreateTaskResult,
  PointerHandoffInput,
  PointerMessage,
  PointerOpenMode,
  PointerOpenPayload,
  PointerPollResult,
  PointerTargets,
  PointerTranscribeInput,
  PointerWorkspace,
  ScreenHitRect,
  ScreenHitTarget,
} from "../shared/pointer-types";
import { api } from "./api";
import { goodId } from "./ids";
import { register } from "./ipc";
import { type IslandMessage, MESSAGE_EVENT as NOTCH_MESSAGE_EVENT } from "./island";
import { exists as notchExists } from "./notch";
import { appRoot, inspectorBuild, isLinux, isMac } from "./paths";
import { PointerShortcuts } from "./pointer-shortcuts";
import { appPage, isAppPage } from "./protocol";
import {
  captureRegionPng,
  disposeScreenHitWorkers,
  hitTestScreen,
  isHoldTriggerPressed,
  prepareScreenHitWorker,
  screenRefFromHit,
} from "./screen-hit";
import * as servers from "./servers";
import { emitTo, registerPage, unregisterPage } from "./windows";
import { dictateVoiceWithSession, list as listWorkspaces, uploadArtifactWithSession, withSession } from "./workspaces";

export const LABEL = "pointer";
export const OPEN_EVENT = "pointer://open";
export { SHORTCUT_POINT, SHORTCUT_QUICK } from "../shared/pointer-shortcut";
export const ASK_MAX = 4000;

export type * from "../shared/pointer-types";

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

let win: BrowserWindow | null = null;
let shortcuts = new PointerShortcuts(activateShortcut);
let waitForRelease = false;
let currentDisplay: Display | null = null;
let hitInFlight = false;
let lastHitAt = 0;
let lastHitResult: ScreenHitTarget | null = null;
let lastChosen: { server: string; orgId: string; agentId: string } | null = null;
let holdTimer: ReturnType<typeof setTimeout> | null = null;
let holdWatching = false;
let holdPaused = false;
let stopHoldPowerWatch: (() => void) | null = null;
let holdPollInFlight = false;
let holdDownSince: number | null = null;
let openedByHold = false;
let selectionLocked = false;
let setupPending = false;
let pointerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let pointerIdleDestroyMs = 60_000;

/** Minimum hold duration (ms) before Right Option / Right Alt activates Point Mode, avoiding accidental AltGr taps. */
export const HOLD_ACTIVATE_MS = defaultHold.delay;
/** Fast hold poll interval while the trigger key is pressed, the overlay is open, or release is pending. */
export const HOLD_POLL_ACTIVE_MS = 55;
/** Warm poll interval while the user was recently active (<5s) with the trigger key up. */
export const HOLD_POLL_WARM_MS = 120;
/** Idle poll interval when the system has been idle 5–29s. */
export const HOLD_POLL_IDLE_MS = 500;
/** Deep-idle poll interval when the system has been idle >=30s (0.67 Hz instead of 18.2 Hz). */
export const HOLD_POLL_DEEP_IDLE_MS = 1500;
/** Hidden pointer overlay window reclaim delay (frees full-screen transparent compositor & renderer). */
export const POINTER_IDLE_DESTROY_MS = 60_000;

/** Adaptive hold-trigger poll interval to avoid 18.2 Hz idle wakeups while preserving responsive hold activation. */
export function holdPollIntervalMs(state: { active: boolean; idleSeconds: number }): number {
  if (state.active) return HOLD_POLL_ACTIVE_MS;
  if (state.idleSeconds >= 30) return HOLD_POLL_DEEP_IDLE_MS;
  if (state.idleSeconds >= 5) return HOLD_POLL_IDLE_MS;
  return HOLD_POLL_WARM_MS;
}

/** Overrides the idle-destroy delay for tests. */
export function setPointerIdleDestroyMs(ms: number): void {
  pointerIdleDestroyMs = ms;
}

function clearPointerIdleTimer(): void {
  if (pointerIdleTimer === null) return;
  clearTimeout(pointerIdleTimer);
  pointerIdleTimer = null;
}

function setPointerThrottled(target: BrowserWindow, throttled: boolean): void {
  if (target.isDestroyed()) return;
  (target.webContents as { setBackgroundThrottling?: (allowed: boolean) => void }).setBackgroundThrottling?.(throttled);
}

function schedulePointerIdleDestroy(target: BrowserWindow): void {
  clearPointerIdleTimer();
  setPointerThrottled(target, true);
  if (pointerIdleDestroyMs <= 0) return;
  pointerIdleTimer = setTimeout(() => {
    pointerIdleTimer = null;
    if (win !== target || target.isDestroyed() || target.isVisible()) return;
    target.destroy();
  }, pointerIdleDestroyMs);
  pointerIdleTimer.unref?.();
}

export const window = (): BrowserWindow | null => (win && !win.isDestroyed() ? win : null);
export const isVisible = (): boolean => window()?.isVisible() === true;
export const shortcutsEnabled = (): boolean => shortcuts.settings.on;
export const needsSetup = (): boolean => !shortcuts.settings.configured;
export const requestSetup = (): void => {
  setupPending = true;
};
export const takeSetupPending = (): boolean => {
  const pending = setupPending;
  setupPending = false;
  return pending;
};

/** Parses `GET …/agents` into a sorted list with the right-hand agent (Doug) first. */
export function parseAgents(body: unknown): PointerAgent[] {
  const raw = isRecord(body) && Array.isArray(body.agents) ? body.agents : [];
  const out: PointerAgent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = str(item.id);
    const name = str(item.name);
    if (!id || !goodId(id) || !name) continue;
    if (item.archivedAt || item.disabled) continue;
    const handle = str(item.handle) || name.toLowerCase();
    const isRightHand = item.isRightHand === true || item.rightHand === true;
    const look = isRecord(item.appearance)
      ? {
          ...(typeof item.appearance.color === "string" ? { color: item.appearance.color } : {}),
          ...(typeof item.appearance.eyes === "string" ? { eyes: item.appearance.eyes } : {}),
          ...(typeof item.appearance.accessory === "string" ? { accessory: item.appearance.accessory } : {}),
        }
      : undefined;
    out.push({ id, name: name.slice(0, 80), handle: handle.slice(0, 60), isRightHand, ...(look ? { look } : {}) });
  }
  out.sort((a, b) => Number(b.isRightHand) - Number(a.isRightHand));
  return out;
}

/** Parses `GET …/channels/{id}/messages` into compact bubbles for the floating mini-chat. */
export function parseMessages(body: unknown, sinceIso?: string): PointerMessage[] {
  const raw = isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
  const out: PointerMessage[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = str(item.id);
    const createdAt = str(item.createdAt);
    if (!id || !createdAt) continue;
    if (sinceIso && createdAt < sinceIso) continue;
    const author = isRecord(item.author) ? item.author : {};
    const rawType = str(author.type);
    const authorType: PointerMessage["authorType"] =
      rawType === "agent" ? "agent" : rawType === "person" ? "person" : "system";
    const authorId = str(author.id) || str(author.agentId) || str(author.userId);
    const authorName = str(author.name) || (authorType === "agent" ? "DougBot" : "");
    const messageBody = typeof item.body === "string" ? item.body : "";
    const meta = isRecord(item.meta) ? item.meta : null;
    if (meta?.ack === true || meta?.sayNow === true) {
      // Keep say_now / ack messages as visible progress when non-empty.
    }
    const rawScreen = meta && isRecord(meta.screen) ? meta.screen : null;
    const screen =
      rawScreen && typeof rawScreen.app === "string" && rawScreen.app.trim()
        ? {
            app: rawScreen.app.trim(),
            ...(typeof rawScreen.label === "string" ? { label: rawScreen.label } : {}),
            ...(typeof rawScreen.text === "string" ? { text: rawScreen.text } : {}),
          }
        : null;
    out.push({ id, authorType, authorId, authorName, body: messageBody, createdAt, screen });
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return out;
}

/** Parses `GET …/agent-status` for a specific agent's working state & short status line (`{ agents: [{ agentId, presence, status: { text } }] }`). */
export function parseAgentStatus(body: unknown, agentId: string): { working: boolean; statusText: string | null } {
  const list =
    isRecord(body) && Array.isArray(body.agents)
      ? body.agents
      : isRecord(body) && Array.isArray(body.statuses)
        ? body.statuses
        : [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = str(item.agentId) || str(item.id);
    if (id !== agentId) continue;
    const state = str(item.presence) || str(item.state);
    const statusObj = isRecord(item.status) ? item.status : null;
    const statusText = (statusObj ? str(statusObj.text) : "") || str(item.line) || str(item.text) || null;
    const working =
      state === "busy" ||
      state === "working" ||
      state === "thinking" ||
      item.working === true ||
      Boolean(statusObj && (statusObj.by === "auto" || statusObj.by === "wait") && statusText);
    return { working, statusText };
  }
  return { working: false, statusText: null };
}

/** Checks whether the latest person message in `GET …/messages` has an active (`queued` / `running`) run for `agentId`. */
export function hasActiveRunReceipt(body: unknown, agentId: string): boolean {
  const raw = isRecord(body) && Array.isArray(body.messages) ? body.messages : [];
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const item = raw[i];
    if (!isRecord(item) || !isRecord(item.receipts) || !Array.isArray(item.receipts.handled)) continue;
    for (const h of item.receipts.handled) {
      if (!isRecord(h) || str(h.agentId) !== agentId) continue;
      const st = str(h.status);
      if (st === "queued" || st === "running") return true;
    }
  }
  return false;
}

/** Builds a safe site URL for opening a conversation or issue from the floating overlay. */
export function chatUrlFor(
  knownServers: readonly string[],
  server: string,
  orgId: string,
  agentId: string | null,
  channelId: string | null,
  customPath?: string | null,
): URL | null {
  if (!knownServers.includes(server) || !goodId(orgId)) return null;
  let path: string | null = null;
  if (customPath?.startsWith(`/org/${orgId}/`) && !/[?#%\\]/.test(customPath) && customPath.length <= 240) {
    path = customPath;
  } else if (agentId && goodId(agentId)) path = `/org/${orgId}/dm/agent/${agentId}`;
  else if (channelId && goodId(channelId)) path = `/org/${orgId}/c/${channelId}`;
  if (!path) return null;
  try {
    const url = new URL(`${server}${path}`);
    return url.origin === server.replace(/\/+$/, "") ? url : null;
  } catch {
    return null;
  }
}

async function ensureWindow(bounds: ScreenHitRect): Promise<BrowserWindow> {
  const existing = window();
  if (existing) {
    existing.setBounds(bounds, false);
    return existing;
  }
  const { BrowserWindow } = api();
  const made = new BrowserWindow({
    ...bounds,
    title: "DougBot Pointer",
    ...(isMac() ? { type: "panel" as const } : {}),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    roundedCorners: false,
    enableLargerThanScreen: true,
    movable: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: true,
    acceptFirstMouse: true,
    ...(isMac() ? { hiddenInMissionControl: true } : {}),
    paintWhenInitiallyHidden: false,
    webPreferences: {
      preload: join(appRoot(), "out", "preload", "app.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: inspectorBuild(),
      backgroundThrottling: true,
    },
  });
  win = made;
  const contents = made.webContents;
  registerPage(LABEL, contents);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    if (!isAppPage(url)) event.preventDefault();
  });
  made.on("closed", () => {
    clearPointerIdleTimer();
    unregisterPage(LABEL, contents);
    if (win === made) {
      win = null;
      endSelection();
    }
  });
  if (isMac()) {
    try {
      const mac = await import("./mac-native");
      const handle = made.getNativeWindowHandle?.();
      if (handle) {
        mac.preventPanelActivation?.(handle);
        mac.hidePanelFromWindowSwitchers?.(handle);
        mac.keepPanelThroughAppHide?.(handle);
      }
    } catch {
      // Non-fatal: Electron's panel flags still work.
    }
    made.setAlwaysOnTop(true, "screen-saver");
    made.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    made.setHiddenInMissionControl(true);
    made.setWindowButtonVisibility?.(false);
    made.excludedFromShownWindowsMenu = true;
  } else {
    made.setAlwaysOnTop(true, "pop-up-menu");
  }
  made.setHasShadow(false);
  await made.loadURL(appPage("index.html")).catch(() => {});
  return made;
}

/** Opens the floating overlay in either `pointing` (Point at Screen) or `quick` (Option+Space bar) mode. */
export async function open(mode: PointerOpenMode, fromHold = false): Promise<void> {
  if (mode === "pointing") prepareScreenHitWorker();
  const { screen } = api();
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  currentDisplay = display;
  const { bounds } = display;
  lastHitAt = 0;
  lastHitResult = null;
  openedByHold = fromHold;
  selectionLocked = mode === "quick";
  clearPointerIdleTimer();
  const target = await ensureWindow(bounds);
  if (display !== currentDisplay) return;
  clearPointerIdleTimer();
  setPointerThrottled(target, false);
  target.setBounds(bounds, false);
  target.setIgnoreMouseEvents(false);
  target.setFocusable(true);
  target.show();
  target.focus();
  const payload: PointerOpenPayload = {
    mode,
    display: bounds,
    cursor: { x: cursor.x - bounds.x, y: cursor.y - bounds.y },
  };
  emitTo(LABEL, OPEN_EVENT, payload);
}

/** Toggles the overlay: hides if already visible, otherwise opens in `mode`. */
export async function toggle(mode: PointerOpenMode): Promise<void> {
  if (isVisible()) {
    hide();
    return;
  }
  await open(mode);
}

function endSelection() {
  currentDisplay = null;
  lastHitResult = null;
  if (isLinux()) disposeScreenHitWorkers();
}

/** Hides the overlay cleanly without activating DougBot's main window. */
export function hide(): void {
  endSelection();
  openedByHold = false;
  selectionLocked = false;
  const found = window();
  if (!found) return;
  found.hide();
  schedulePointerIdleDestroy(found);
}

/** Called by the renderer when the user clicks/drags to lock a selection, so releasing Right Option keeps the composer open. */
export function markSelectionLocked(locked: boolean): void {
  selectionLocked = locked;
}

/** Pure hold-key transition step (exported for tests). */
export function stepHoldState(
  pressed: boolean,
  now: number,
  state: { downSince: number | null; visible: boolean; openedByHold: boolean; locked: boolean },
  control: HoldControl = defaultHold,
): "open" | "hide" | null {
  if (pressed) {
    if (state.downSince === null) return null;
    if (now - state.downSince < control.delay) return null;
    if (control.toggle && state.locked) return null;
    if (!state.visible) return "open";
    if (control.toggle) return "hide";
    return null;
  }
  if (!control.toggle && state.visible && state.openedByHold && !state.locked) return "hide";
  return null;
}

function systemIdleSeconds(): number {
  try {
    const idle = (api() as { powerMonitor?: { getSystemIdleTime?: () => number } }).powerMonitor?.getSystemIdleTime?.();
    return typeof idle === "number" && Number.isFinite(idle) && idle >= 0 ? idle : 0;
  } catch {
    return 0;
  }
}

function scheduleNextHoldPoll(): void {
  if (!holdWatching || holdPaused || holdTimer !== null) return;
  const active = holdDownSince !== null || isVisible() || waitForRelease || shortcuts.editing;
  const delayMs = holdPollIntervalMs({ active, idleSeconds: active ? 0 : systemIdleSeconds() });
  holdTimer = setTimeout(() => {
    holdTimer = null;
    if (!holdWatching || holdPaused) return;
    if (holdPollInFlight) {
      scheduleNextHoldPoll();
      return;
    }
    holdPollInFlight = true;
    const control = process.platform === "win32" ? (shortcuts.settings.holdControl ?? defaultHold) : defaultHold;
    void isHoldTriggerPressed(control.key)
      .then(async (pressed) => {
        if (!holdWatching || holdPaused) return;
        if (!pressed) waitForRelease = false;
        if (shortcuts.editing || waitForRelease) {
          holdDownSince = null;
          waitForRelease = pressed;
          return;
        }
        const now = Date.now();
        if (pressed) {
          if (holdDownSince === null) holdDownSince = now;
        } else {
          holdDownSince = null;
        }
        const action = stepHoldState(
          pressed,
          now,
          {
            downSince: holdDownSince,
            visible: isVisible(),
            openedByHold,
            locked: selectionLocked,
          },
          control,
        );
        if (control.toggle && action) waitForRelease = true;
        if (action === "open") await open("pointing", !control.toggle);
        else if (action === "hide") hide();
      })
      .catch(() => {})
      .finally(() => {
        holdPollInFlight = false;
        scheduleNextHoldPoll();
      });
  }, delayMs);
  holdTimer.unref?.();
}

function startHoldWatcher(): void {
  if (holdWatching) return;
  if (!isMac() && process.platform !== "win32") return;
  holdWatching = true;
  holdPaused = false;
  try {
    const pm = (api() as { powerMonitor?: NodeJS.EventEmitter }).powerMonitor;
    if (pm?.on && pm?.removeListener) {
      const onPause = () => {
        holdPaused = true;
        holdDownSince = null;
        if (holdTimer !== null) {
          clearTimeout(holdTimer);
          holdTimer = null;
        }
      };
      const onResume = () => {
        if (!holdWatching || !holdPaused) return;
        holdPaused = false;
        scheduleNextHoldPoll();
      };
      pm.on("lock-screen", onPause);
      pm.on("suspend", onPause);
      pm.on("unlock-screen", onResume);
      pm.on("resume", onResume);
      stopHoldPowerWatch = () => {
        pm.removeListener("lock-screen", onPause);
        pm.removeListener("suspend", onPause);
        pm.removeListener("unlock-screen", onResume);
        pm.removeListener("resume", onResume);
      };
    }
  } catch {
    // Running outside Electron in tests: continue without powerMonitor hooks.
  }
  scheduleNextHoldPoll();
}

function stopHoldWatcher(): void {
  holdWatching = false;
  holdPaused = false;
  stopHoldPowerWatch?.();
  stopHoldPowerWatch = null;
  if (holdTimer !== null) {
    clearTimeout(holdTimer);
    holdTimer = null;
  }
  holdPollInFlight = false;
  holdDownSince = null;
  waitForRelease = false;
  openedByHold = false;
  selectionLocked = false;
}

/**
 * Hit-tests the element under `(clientX, clientY)` relative to the overlay window.
 */
export async function hitAt(clientX: number, clientY: number): Promise<ScreenHitTarget | null> {
  const now = Date.now();
  const display = currentDisplay;
  if (!display) return null;
  const { bounds } = display;
  if (hitInFlight || now - lastHitAt < 65) return lastHitResult;
  hitInFlight = true;
  lastHitAt = now;
  const screenX = Math.round(bounds.x + clientX);
  const screenY = Math.round(bounds.y + clientY);
  try {
    const hit = await hitTestScreen(screenX, screenY, process.pid, display.scaleFactor || 1);
    if (display !== currentDisplay) return null;
    if (!hit) {
      lastHitResult = null;
      return null;
    }
    // Convert global screen rect into overlay-local coordinates for rendering.
    lastHitResult = {
      ...hit,
      rect: {
        x: hit.rect.x - bounds.x,
        y: hit.rect.y - bounds.y,
        width: hit.rect.width,
        height: hit.rect.height,
      },
    };
    return lastHitResult;
  } finally {
    hitInFlight = false;
  }
}

/** Lists signed-in workspaces and their agents so the floating bar can route straight to Doug (or any chosen agent). */
export async function targets(): Promise<PointerTargets> {
  const all = listWorkspaces();
  const preferred = servers.current()?.origin ?? null;
  const signed = all.filter((s) => s.signedIn && s.orgs.length > 0);
  signed.sort((a, b) => Number(b.server === preferred) - Number(a.server === preferred));

  const workspaces: PointerWorkspace[] = [];
  for (const s of signed) {
    for (const org of s.orgs.slice(0, 6)) {
      let agents: PointerAgent[] = [];
      try {
        const res = await withSession(s.server, "GET", `/api/app/organizations/${org.id}/agents`, null);
        if (res.status === 200) agents = parseAgents(JSON.parse(res.body));
      } catch {
        // Skip unreachable workspace.
      }
      if (agents.length > 0) {
        workspaces.push({ server: s.server, orgId: org.id, orgName: org.name, agents });
      }
    }
  }

  let defaultWs = workspaces[0] ?? null;
  let defaultAgent = defaultWs?.agents[0] ?? null;
  if (lastChosen) {
    const matchWs = workspaces.find((w) => w.server === lastChosen?.server && w.orgId === lastChosen?.orgId);
    const matchAg = matchWs?.agents.find((a) => a.id === lastChosen?.agentId);
    if (matchWs && matchAg) {
      defaultWs = matchWs;
      defaultAgent = matchAg;
    }
  }

  return {
    workspaces,
    defaultServer: defaultWs?.server ?? null,
    defaultOrgId: defaultWs?.orgId ?? null,
    defaultAgentId: defaultAgent?.id ?? null,
  };
}

async function resolveDmChannel(
  server: string,
  orgId: string,
  agentId: string,
  existing?: string | null,
): Promise<string> {
  if (existing && goodId(existing)) return existing;
  const dmRes = await withSession(server, "POST", `/api/app/organizations/${orgId}/dms`, JSON.stringify({ agentId }));
  if (dmRes.status < 200 || dmRes.status >= 300) throw `dm_failed_${dmRes.status}`;
  const parsed = JSON.parse(dmRes.body) as { channelId?: unknown };
  if (typeof parsed.channelId !== "string" || !goodId(parsed.channelId)) throw "bad_channel";
  return parsed.channelId;
}

/** Sends the question to the agent's DM with `screen` context (single or multi-pin) and an optional cropped screenshot. */
export async function ask(input: PointerAskInput): Promise<PointerAskResult> {
  const { server, orgId, agentId } = input;
  if (!goodId(orgId) || !goodId(agentId)) throw "bad_target";
  const bodyText = input.text.trim();
  if (!bodyText || Array.from(bodyText).length > ASK_MAX) throw "bad_text";

  lastChosen = { server, orgId, agentId };
  const display = currentDisplay;
  const channelId = await resolveDmChannel(server, orgId, agentId, input.channelId);

  const validPins = Array.isArray(input.pins)
    ? input.pins.filter((p) => p && typeof p.app === "string").slice(0, SCREEN_LIMITS.maxItems)
    : [];
  const primaryScreen = input.screen ?? validPins[0] ?? null;

  // Optional cropped screenshot of the pointed element/region (converted back to global screen coords).
  let attachmentId: string | null = null;
  const captureLocal = input.captureRect ?? primaryScreen?.rect ?? null;
  if (display && display === currentDisplay && captureLocal && captureLocal.width >= 8 && captureLocal.height >= 8) {
    const globalRect: ScreenHitRect = {
      x: display.bounds.x + captureLocal.x,
      y: display.bounds.y + captureLocal.y,
      width: captureLocal.width,
      height: captureLocal.height,
    };
    const png = await captureRegionPng(globalRect, display).catch(() => null);
    if (png && display === currentDisplay) {
      attachmentId = await uploadArtifactWithSession(
        server,
        orgId,
        channelId,
        "screen-selection.png",
        "image/png",
        png,
      );
    }
  }

  const screenPayload = primaryScreen
    ? {
        ...screenRefFromHit(primaryScreen),
        ...(validPins.length > 1 ? { items: validPins.map((pin) => screenRefFromHit(pin)) } : {}),
      }
    : undefined;

  const payload: Json = {
    body: bodyText,
    ...(screenPayload ? { screen: screenPayload } : {}),
    ...(attachmentId ? { attachments: [attachmentId] } : {}),
  };

  const msgRes = await withSession(
    server,
    "POST",
    `/api/app/organizations/${orgId}/channels/${channelId}/messages`,
    JSON.stringify(payload),
  );
  if (msgRes.status < 200 || msgRes.status >= 300) throw `send_failed_${msgRes.status}`;
  const msg = JSON.parse(msgRes.body) as { id?: unknown; createdAt?: unknown };
  const messageId = typeof msg.id === "string" ? msg.id : "";
  const createdAt = typeof msg.createdAt === "string" ? msg.createdAt : new Date().toISOString();
  return { server, orgId, agentId, channelId, messageId, createdAt };
}

/** Transcribes a voice clip recorded in the floating pill via DougBot's dictation route. */
export async function transcribe(input: PointerTranscribeInput): Promise<{ text: string; channelId: string }> {
  const { server, orgId, agentId } = input;
  if (!goodId(orgId) || !goodId(agentId)) throw "bad_target";
  const rawBase64 = typeof input.audioBase64 === "string" ? input.audioBase64.trim() : "";
  if (!rawBase64 || rawBase64.length > 6 * 1024 * 1024) throw "bad_audio";
  const bytes = Buffer.from(rawBase64, "base64");
  if (bytes.length === 0) throw "bad_audio";
  const channelId = await resolveDmChannel(server, orgId, agentId, input.channelId);
  const res = await dictateVoiceWithSession(
    server,
    orgId,
    channelId,
    bytes,
    input.mimeType || "audio/webm",
    Number.isFinite(input.durationMs) ? input.durationMs : 1000,
    input.language || "pt",
  );
  if ("error" in res) throw res.error;
  return { text: res.text, channelId };
}

/** Hands an active pointer conversation off to the macOS Dynamic Island / Notch and hides the overlay. */
export function handoffToNotch(input: PointerHandoffInput): { handedOff: boolean } {
  if (!goodId(input.orgId) || !goodId(input.agentId) || !goodId(input.channelId)) {
    throw "bad_conversation";
  }
  const canNotch = isMac() && notchExists();
  if (canNotch) {
    const msg: IslandMessage = {
      server: input.server,
      orgId: input.orgId,
      orgName: (input.orgName || "DougBot").slice(0, 80),
      id: `pointer-${Date.now()}`,
      mode: "message",
      agent: {
        id: input.agentId,
        name: (input.agentName || "Doug").slice(0, 80),
        ...(input.agentLook ? { look: input.agentLook } : {}),
      },
      text: (input.text || "Continuando por aqui…").slice(0, 600),
      ...(input.label ? { label: input.label.slice(0, 80) } : {}),
      at: new Date().toISOString(),
      channelId: input.channelId,
      link: `/org/${input.orgId}/dm/agent/${input.agentId}`,
      unread: 1,
    };
    emitTo("notch", NOTCH_MESSAGE_EVENT, msg);
    hide();
  }
  return { handedOff: canNotch };
}

/** Copies the agent's reply to the clipboard, hides the overlay, and attempts a native paste into the app behind. */
export async function pasteReply(text: string): Promise<{ copied: boolean; pasted: boolean }> {
  const clean = typeof text === "string" ? text.trim() : "";
  if (!clean) return { copied: false, pasted: false };
  try {
    api().clipboard.writeText(clean);
  } catch {
    return { copied: false, pasted: false };
  }
  hide();
  await new Promise((r) => setTimeout(r, 110));
  if (isMac()) {
    const ok = await new Promise<boolean>((resolve) => {
      execFile(
        "osascript",
        ["-e", 'tell application "System Events" to keystroke "v" using command down'],
        { timeout: 1500 },
        (err) => resolve(!err),
      );
    });
    return { copied: true, pasted: ok };
  }
  if (process.platform === "win32") {
    const ok = await new Promise<boolean>((resolve) => {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')",
        ],
        { timeout: 1500, windowsHide: true },
        (err) => resolve(!err),
      );
    });
    return { copied: true, pasted: ok };
  }
  return { copied: true, pasted: false };
}

/** Creates a DougBot task/issue directly from the pointed context and reply. */
export async function createTask(input: PointerCreateTaskInput): Promise<PointerCreateTaskResult> {
  if (!goodId(input.orgId)) throw "bad_target";
  const title = input.title.trim().slice(0, 280);
  if (!title) throw "bad_title";
  const description = typeof input.description === "string" ? input.description.trim().slice(0, 20_000) : "";
  const body: Json = {
    title,
    ...(description ? { description } : {}),
    ...(input.agentId && goodId(input.agentId) ? { assignees: [{ type: "agent", id: input.agentId }] } : {}),
  };
  const res = await withSession(
    input.server,
    "POST",
    `/api/app/organizations/${input.orgId}/issues`,
    JSON.stringify(body),
  );
  if (res.status < 200 || res.status >= 300) throw `task_failed_${res.status}`;
  const parsed = JSON.parse(res.body) as { id?: unknown; number?: unknown; title?: unknown };
  const id = typeof parsed.id === "string" ? parsed.id : "";
  const number = typeof parsed.number === "number" ? parsed.number : 0;
  const createdTitle = typeof parsed.title === "string" ? parsed.title : title;
  if (!id || !number) throw "bad_task_response";
  return { id, number, title: createdTitle, path: `/org/${input.orgId}/issues/${number}` };
}

/** Polls the DM channel for the agent's reply and live working status. */
export async function poll(
  server: string,
  orgId: string,
  channelId: string,
  agentId: string,
  sinceIso?: string,
): Promise<PointerPollResult> {
  if (!goodId(orgId) || !goodId(channelId)) throw "bad_conversation";
  const [msgRes, statusRes] = await Promise.all([
    withSession(server, "GET", `/api/app/organizations/${orgId}/channels/${channelId}/messages`, null).catch(
      () => null,
    ),
    goodId(agentId)
      ? withSession(server, "GET", `/api/app/organizations/${orgId}/agent-status`, null).catch(() => null)
      : Promise.resolve(null),
  ]);
  const parsedMsgs = msgRes && msgRes.status === 200 ? (JSON.parse(msgRes.body) as unknown) : null;
  const messages = parsedMsgs ? parseMessages(parsedMsgs, sinceIso) : [];
  const activeReceipt = parsedMsgs ? hasActiveRunReceipt(parsedMsgs, agentId) : false;
  const status =
    statusRes && statusRes.status === 200
      ? parseAgentStatus(JSON.parse(statusRes.body), agentId)
      : { working: false, statusText: null };
  return { messages, working: status.working || activeReceipt, statusText: status.statusText };
}

function activateShortcut(mode: PointerOpenMode) {
  waitForRelease = true;
  if (mode === "pointing" && openedByHold) {
    openedByHold = false;
    return;
  }
  void toggle(mode).catch(() => {});
}

export function installShortcuts(): void {
  shortcuts.load();
  shortcuts.install();
  if (!shortcutsEnabled()) return;
  if (shortcuts.settings.holdToPoint) startHoldWatcher();
}

/** Unregisters global shortcuts on quit or when turned off in Preferences. */
export function uninstallShortcuts(): void {
  stopHoldWatcher();
  disposeScreenHitWorkers();
  shortcuts.uninstall();
}

/** Updates pointer shortcut settings from Preferences or first-run setup. */
export function setShortcuts(update: PointerShortcutUpdate) {
  const settings = shortcuts.save(update);
  if (update.holdControl !== undefined) {
    holdDownSince = null;
    waitForRelease = true;
  }
  if (settings.on && settings.holdToPoint) startHoldWatcher();
  else stopHoldWatcher();
  if (!settings.on) {
    disposeScreenHitWorkers();
    hide();
  }
  return settings;
}

/** Enables or disables the global shortcuts from Preferences. */
export function setShortcutsEnabled(on: boolean, accelerator?: unknown) {
  return setShortcuts({
    on,
    ...(accelerator !== undefined ? { accelerator: accelerator as string } : {}),
  });
}

/** Registers all IPC commands for the floating pointer overlay and triggers from other app windows. */
export function registerCommands(openMainUrl: (url: URL) => Promise<void>): void {
  const pointerOnly = [LABEL] as const;
  register("pointer_hit", (args) => hitAt(Number(args.x ?? 0), Number(args.y ?? 0)), pointerOnly);
  register("pointer_hide", () => hide(), pointerOnly);
  register("pointer_locked", (args) => markSelectionLocked(args.locked === true), pointerOnly);
  register("pointer_targets", () => targets(), pointerOnly);
  register(
    "pointer_ask",
    (args) =>
      ask({
        server: str(args.server),
        orgId: str(args.orgId),
        agentId: str(args.agentId),
        channelId: typeof args.channelId === "string" ? args.channelId : null,
        text: typeof args.text === "string" ? args.text : "",
        screen: isRecord(args.screen) ? (args.screen as unknown as ScreenHitTarget) : null,
        pins: Array.isArray(args.pins) ? (args.pins as unknown as ScreenHitTarget[]) : null,
        captureRect: isRecord(args.captureRect) ? (args.captureRect as unknown as ScreenHitRect) : null,
      }),
    pointerOnly,
  );
  register(
    "pointer_transcribe",
    (args) =>
      transcribe({
        server: str(args.server),
        orgId: str(args.orgId),
        agentId: str(args.agentId),
        channelId: typeof args.channelId === "string" ? args.channelId : null,
        audioBase64: typeof args.audioBase64 === "string" ? args.audioBase64 : "",
        mimeType: typeof args.mimeType === "string" ? args.mimeType : "audio/webm",
        durationMs: Number(args.durationMs ?? 1000),
        language: typeof args.language === "string" ? args.language : "pt",
      }),
    pointerOnly,
  );
  register(
    "pointer_handoff_notch",
    (args) =>
      handoffToNotch({
        server: str(args.server),
        orgId: str(args.orgId),
        orgName: typeof args.orgName === "string" ? args.orgName : undefined,
        agentId: str(args.agentId),
        agentName: typeof args.agentName === "string" ? args.agentName : "Doug",
        agentLook: args.agentLook,
        channelId: str(args.channelId),
        text: typeof args.text === "string" ? args.text : "",
        label: typeof args.label === "string" ? args.label : undefined,
      }),
    pointerOnly,
  );
  register("pointer_paste_reply", (args) => pasteReply(typeof args.text === "string" ? args.text : ""), pointerOnly);
  register(
    "pointer_create_task",
    (args) =>
      createTask({
        server: str(args.server),
        orgId: str(args.orgId),
        agentId: typeof args.agentId === "string" ? args.agentId : null,
        title: typeof args.title === "string" ? args.title : "",
        description: typeof args.description === "string" ? args.description : undefined,
      }),
    pointerOnly,
  );
  register(
    "pointer_poll",
    (args) =>
      poll(
        str(args.server),
        str(args.orgId),
        str(args.channelId),
        str(args.agentId),
        typeof args.since === "string" ? args.since : undefined,
      ),
    pointerOnly,
  );
  register(
    "pointer_open_chat",
    async (args) => {
      const url = chatUrlFor(
        servers.get().servers,
        str(args.server),
        str(args.orgId),
        typeof args.agentId === "string" ? args.agentId : null,
        typeof args.channelId === "string" ? args.channelId : null,
        typeof args.path === "string" ? args.path : null,
      );
      if (!url) throw "bad_conversation";
      hide();
      await openMainUrl(url);
    },
    pointerOnly,
  );
  register("pointer_open", (args) => open(args.mode === "quick" ? "quick" : "pointing"), [
    "popover",
    "prefs",
    "welcome",
    LABEL,
  ]);
  register(
    "pointer_shortcuts_set",
    (args) => {
      const update: PointerShortcutUpdate = {};
      if (args.on !== undefined) {
        if (typeof args.on !== "boolean") throw "invalid_shortcut";
        update.on = args.on;
      }
      if (args.accelerator !== undefined) update.accelerator = args.accelerator as string;
      if (args.quickAccelerator !== undefined) update.quickAccelerator = args.quickAccelerator as string;
      if (args.holdControl !== undefined) {
        const control = parseHold(args.holdControl);
        if (process.platform !== "win32" || !control) throw "invalid_shortcut";
        update.holdControl = control;
      }
      if (args.holdToPoint !== undefined) {
        if (typeof args.holdToPoint !== "boolean") throw "invalid_shortcut";
        update.holdToPoint = args.holdToPoint;
      }
      if (args.configured !== undefined) {
        if (typeof args.configured !== "boolean") throw "invalid_shortcut";
        update.configured = args.configured;
      }
      return setShortcuts(update);
    },
    ["prefs", "welcome"],
  );
  register("pointer_shortcuts_get", () => shortcuts.settings, ["prefs", "welcome"]);
  register(
    "pointer_shortcut_preview",
    (args) => {
      const kind: PointerShortcutKind = args.kind === "quick" ? "quick" : "point";
      return shortcuts.preview(args.accelerator, kind);
    },
    ["prefs", "welcome"],
  );
  register("pointer_setup_take", () => takeSetupPending(), ["welcome"]);
}

/** For tests. */
export function resetPointer(): void {
  stopHoldWatcher();
  clearPointerIdleTimer();
  pointerIdleDestroyMs = POINTER_IDLE_DESTROY_MS;
  setupPending = false;
  win = null;
  shortcuts.uninstall();
  shortcuts = new PointerShortcuts(activateShortcut);
  endSelection();
  hitInFlight = false;
  lastHitAt = 0;
  lastChosen = null;
}
