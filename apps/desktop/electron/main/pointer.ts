/**
 * Floating screen pointer & quick-ask overlay: point DougBot at anything on your screen or press Option+Space /
 * Alt+Space to ask without switching apps.
 *
 * - Full-screen transparent, frameless, always-on-top, non-activating panel window (`pointer`) placed over the display
 *   under the cursor.
 * - Hit-tests the UI element under the cursor via `screen-hit.ts` (temporarily toggling click-through on macOS so
 *   `AXUIElementCopyElementAtPosition` reaches the app underneath without clicking it).
 * - Posts questions to the selected agent's DM (defaulting to the workspace's Right Hand / Doug) with `screen` context
 *   and an optional cropped PNG screenshot, then polls replies and live agent status inline.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MAC_DESKTOP, requestedMacDestination } from "@dougbot/adapters/requested-site";
import type { BrowserWindow } from "electron";
import { pointedText } from "../shared/pointed-text";
import type { PointerShortcutKind, PointerShortcutUpdate } from "../shared/pointer-shortcut";
import { api } from "./api";
import type { RunnerAsks } from "./computer-use";
import { goodId } from "./ids";
import { register } from "./ipc";
import { type IslandMessage, MESSAGE_EVENT as NOTCH_MESSAGE_EVENT } from "./island";
import { LinuxCall } from "./linux-call";
import { startMacVoice } from "./mac-voice";
import { exists as notchExists } from "./notch";
import { outsidePanel, SidebarRegion } from "./panel-hit";
import { appRoot, inspectorBuild, isLinux, isMac, runnerRoot } from "./paths";
import { stopPersonalControl } from "./personal-stop";
import {
  afterPoint,
  beginPointFlight,
  cancelPointCue,
  discardPointCue,
  preparePointCue,
  startControlCue,
} from "./point-cue";
import { type ControlOutcome, controlRequest, needsMacReview } from "./pointer-point";
import { PointerReview } from "./pointer-review";
import { PointerShortcuts } from "./pointer-shortcuts";
import { openDownloads, openLocalDestination, reviewSite, suggestedLocalSite } from "./pointer-site";
import { appPage, isAppPage } from "./protocol";
import { runners } from "./runners";
import {
  captureRegions,
  disposeScreenHitWorkers,
  hitTestScreen,
  isHoldTriggerPressed,
  prepareScreenHitWorker,
  type ScreenHitRect,
  type ScreenHitTarget,
  screenRefFromHit,
} from "./screen-hit";
import * as servers from "./servers";
import { emitTo, registerPage, unregisterPage } from "./windows";
import {
  dictateVoiceWithSession,
  list as listWorkspaces,
  pointCardsWithSession,
  pointReview,
  uploadArtifactWithSession,
  voiceWithSession,
  withSession,
} from "./workspaces";

export const LABEL = "pointer";
export const OPEN_EVENT = "pointer://open";
export { SHORTCUT_AUTO, SHORTCUT_POINT, SHORTCUT_QUICK, SHORTCUT_STOP } from "../shared/pointer-shortcut";
export const ASK_MAX = 4000;

export type PointerOpenMode = "pointing" | "quick" | "automatic" | "floating";

export interface PointerOpenPayload {
  mode: PointerOpenMode;
  display: ScreenHitRect;
  cursor: { x: number; y: number };
}

export interface PointerAgent {
  id: string;
  name: string;
  handle: string;
  isRightHand: boolean;
  look?: { color?: string; eyes?: string; accessory?: string };
}

export interface PointerWorkspace {
  server: string;
  orgId: string;
  orgName: string;
  agents: PointerAgent[];
}

export interface PointerTargets {
  partial?: boolean;
  wayland?: boolean;
  workspaces: PointerWorkspace[];
  defaultServer: string | null;
  defaultOrgId: string | null;
  defaultAgentId: string | null;
}

export interface PointerMessage {
  control?: { action: "point" | "click"; label: string };
  id: string;
  authorType: "person" | "agent" | "system";
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
  screen?: { app: string; label?: string; text?: string } | null;
}

export interface PointerPollResult {
  macReview?: boolean;
  outcome?: ControlOutcome;
  point?: { approvalId?: string; token: string; label: string; until: number };
  messages: PointerMessage[];
  statusText: string | null;
  working: boolean;
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

let win: BrowserWindow | null = null;
let shortcuts = new PointerShortcuts(activateShortcut, stopPersonalControl);
let waitForRelease = false;
let currentDisplay: ScreenHitRect = { x: 0, y: 0, width: 1440, height: 900 };
let hitInFlight = false;
let lastHitAt = 0;
let lastHitConfirmed = false;
let lastChosen: ChosenTarget | null = null;
let holdTimer: ReturnType<typeof setInterval> | null = null;
let holdPollInFlight = false;
let holdDownSince: number | null = null;
let openedByHold = false;
let automaticOverlay = false;
let floating = false;
let selectionLocked = false;
let livePanel: ScreenHitRect | null = null;
let liveZones: ScreenHitRect[] | undefined;
let sidebarRegion: SidebarRegion | null = null;
let panelTimer: ReturnType<typeof setInterval> | null = null;
let ignoring = false;
let displayId: number | null = null;
const review = new PointerReview();
let generation = 0;
let latestPoll = 0;
let linuxCall: LinuxCall | null = null;
const isWayland = () => isLinux() && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland");
let voicePanel = false;
let restoreLayer: (() => void) | null = null;
function yieldPointer(operation: "click" | "point") {
  beginPointFlight();
  const target = window();
  if (!target || !isLinux() || linuxCall?.wayland) return;
  restoreLayer?.();
  if (operation === "click" && linuxCall && voicePanel && livePanel) {
    if (linuxCall.window === target) {
      target.setIgnoreMouseEvents(false);
      linuxCall.float(currentDisplay, livePanel);
      ignoring = false;
      followPanel();
    }
    return;
  }
  const sequence = generation;
  restoreLayer = afterPoint(() => {
    restoreLayer = null;
    if (!target.isDestroyed()) {
      if (sequence === generation && target.isVisible() && linuxCall && voicePanel && livePanel) {
        target.setIgnoreMouseEvents(false);
        linuxCall.float(currentDisplay, livePanel);
        ignoring = false;
        followPanel();
      }
      target.setAlwaysOnTop(true, "pop-up-menu");
      if (target.isVisible()) target.moveTop();
      linuxCall?.suspendSidebar(false);
    }
  });
  linuxCall?.suspendSidebar(true);
  target.setAlwaysOnTop(false);
  if (linuxCall?.restore("inactive")) {
    ignoring = false;
    if (livePanel) followPanel();
  }
  target.blur();
}

let localCall:
  | {
      server: string;
      org: string;
      agentId: string;
      sessionId: string;
      app?: string;
      localOnly?: boolean;
      binding?: { scopeId: string; machineId: string };
      pt: boolean;
    }
  | undefined;
let localAudio: { id: string; runner: RunnerAsks; sessionId: string } | undefined;
let siteRevision = 0;
async function openSite(args: Json) {
  const call = localCall;
  const voice = args.voice;
  const revision = siteRevision;
  const sequence = generation;
  const update = cueUpdate;
  const active = () =>
    isMac() &&
    isVisible() &&
    sequence === generation &&
    revision === siteRevision &&
    (voice === undefined ||
      (isRecord(voice) &&
        !!call?.app &&
        call === localCall &&
        update === cueUpdate &&
        voice.sessionId === call.sessionId &&
        cueSession === call.sessionId &&
        voice.app === call.app));
  return reviewSite(str(args.text), call?.pt ?? api().app.getLocale().startsWith("pt"), active);
}
let macVoice: ReturnType<typeof startMacVoice>;
let localRevision = 0;
function endLocalAudio() {
  localRevision++;
  macVoice?.close();
  macVoice = undefined;
  const active = localAudio;
  localAudio = undefined;
  if (active) void active.runner.ask({ type: "apps.localVoice", session: active.id, operation: "stop" });
}
async function localInput(args: Json) {
  const call = localCall;
  if (!call || call.sessionId !== args.sessionId || args.sessionId !== cueSession || !isVisible()) return null;
  if (args.operation === "stop") {
    endLocalAudio();
    return null;
  }
  if (isMac() && call.app === MAC_DESKTOP) {
    if (args.operation === "start" && args.app === MAC_DESKTOP) {
      endLocalAudio();
      const worker = startMacVoice(call.pt, call.localOnly);
      macVoice = worker;
      return worker && (await worker.started) && macVoice === worker && call === localCall && isVisible() ? true : null;
    }
    if (args.operation !== "audio" || !macVoice) return null;
    const worker = macVoice;
    const result = worker.frame(args.pcm);
    if (!result || result === true || result.kind === "partial") return result;
    const destination = requestedMacDestination(result.text);
    const suggestion = !destination && call.localOnly ? suggestedLocalSite(result.text) : undefined;
    if (destination || suggestion || openDownloads(result.text)) {
      const revision = siteRevision;
      const active = () => revision === siteRevision && worker === macVoice && call === localCall && isVisible();
      // This is the on-device recognizer's final input. Remote transcripts never reach this branch.
      void (suggestion ? reviewSite(suggestion, call.pt, active) : openLocalDestination(result.text, call.pt, active))
        .catch(() => null)
        .then((opened) => {
          if (!opened && active() && (opened === null || openDownloads(result.text) || destination?.startsWith("/"))) {
            void api()
              .dialog.showMessageBox({
                type: "warning",
                message: call.pt ? "Não consegui abrir no Mac." : "Couldn’t open on this Mac.",
                detail: result.text,
              })
              .catch(() => {});
          }
        });
      return { kind: "handled", text: result.text };
    }
    return result;
  }
  if (args.operation === "audio") {
    const active = localAudio;
    if (!active || active.sessionId !== args.sessionId || typeof args.pcm !== "string" || args.pcm.length !== 1280)
      return null;
    const reply = await active.runner.ask({
      type: "apps.localVoice",
      session: active.id,
      operation: "audio",
      pcm: args.pcm,
    });
    if (active !== localAudio || !isVisible() || !isRecord(reply) || reply.active !== true) return null;
    return reply.result ?? true;
  }
  if (
    args.operation !== "start" ||
    !call.app ||
    !call.binding ||
    args.app !== call.app ||
    !isLinux() ||
    isWayland() ||
    !existsSync(join(runnerRoot(), "voice", "point.sock"))
  )
    return null;
  endLocalAudio();
  const version = localRevision;
  const binding = call.binding;
  const runner = runners.voiceHome(call.server, call.org, binding.machineId);
  if (!runner) return null;
  const app = call.app;
  const answer = await api().dialog.showMessageBox({
    type: "question",
    message: call.pt
      ? `Permitir controle local de ${app} nesta chamada?`
      : `Allow local control of ${app} for this call?`,
    detail: call.pt
      ? "Enquanto você fala, o Doug pode ler os controles deste app localmente, apontar e clicar em botões de navegação por voz, sem pedir a cada clique. Encerre o automático para parar."
      : "While you speak, Doug can read this app’s controls locally, point and click navigation buttons by voice without asking for each click. Turn off automatic control to stop.",
    buttons: call.pt ? ["Cancelar", "Permitir"] : ["Cancel", "Allow"],
    cancelId: 0,
    defaultId: 0,
  });
  if (answer.response !== 1 || version !== localRevision || call !== localCall || !isVisible())
    throw "local_control_cancelled";
  const id = randomUUID();
  const result = await runner.ask({
    type: "apps.localVoice",
    session: id,
    operation: "start",
    server: call.server,
    org: call.org,
    agentId: call.agentId,
    ...binding,
    app,
  });
  if (!isRecord(result) || result.active !== true || version !== localRevision || call !== localCall || !isVisible()) {
    void runner.ask({ type: "apps.localVoice", session: id, operation: "stop" });
    throw "local_control_unavailable";
  }
  localAudio = { id, runner, sessionId: call.sessionId };
  yieldPointer("click");
  return true;
}

const resetPoint = () => {
  endLocalAudio();
  localCall = undefined;
  generation++;
  restoreLayer?.();
  discardPointCue();
  pointReview.clear();
};

export function usableRect(value: unknown): value is ScreenHitRect {
  return (
    isRecord(value) &&
    [value.x, value.y, value.width, value.height].every(Number.isFinite) &&
    Number(value.width) > 0 &&
    Number(value.height) > 0
  );
}

function followPanel() {
  const target = linuxCall?.window ?? window();
  if (!target?.isVisible() || !livePanel) return setPanel(null);
  const next = outsidePanel(livePanel, currentDisplay, api().screen.getCursorScreenPoint(), liveZones);
  if (next === ignoring) return;
  target.setIgnoreMouseEvents(next, { forward: !floating });
  ignoring = next;
}

function setPanel(rect: ScreenHitRect | null, voice = false, zones?: ScreenHitRect[], sidebar = false) {
  liveZones = voice && rect ? zones : undefined;
  voicePanel = voice;
  if (linuxCall?.wayland) {
    linuxCall.fitWayland(currentDisplay, rect, sidebar);
    return;
  }
  if (ignoring && sidebar && sidebarRegion) {
    window()?.setIgnoreMouseEvents(false);
    ignoring = false;
  }
  const clipped = sidebarRegion?.update(sidebar && !voice ? rect : null);
  linuxCall?.dock(currentDisplay, clipped ? rect : null);
  if (voice) linuxCall?.fit(currentDisplay, rect);
  else if (!clipped && linuxCall?.restore("active")) ignoring = false;
  livePanel = clipped ? null : rect;
  if (!livePanel) {
    if (panelTimer) clearInterval(panelTimer);
    panelTimer = null;
    if (ignoring) (linuxCall?.window ?? window())?.setIgnoreMouseEvents(false);
    ignoring = false;
    return;
  }
  panelTimer ??= setInterval(followPanel, 32);
  followPanel();
}
let setupPending = false;

/** Minimum hold duration (ms) before Right Option / Right Alt activates Point Mode, avoiding accidental AltGr taps. */
export const HOLD_ACTIVATE_MS = 140;

export const window = (): BrowserWindow | null => (win && !win.isDestroyed() ? win : null);
export const isVisible = (): boolean => (linuxCall?.window ?? window())?.isVisible() === true;
export const shortcutsEnabled = (): boolean => shortcuts.settings.on;
export const stopShortcutRegistered = (): boolean => shortcuts.settings.stopRegistered === true;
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
    const isRightHand =
      item.builtin === "right_hand" ||
      (item.builtin === undefined && (item.isRightHand === true || item.rightHand === true));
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
    const control =
      authorType === "agent" &&
      meta?.bodyCode === "approval_request" &&
      str(meta.approvalId) &&
      isRecord(meta.bodyParams)
        ? controlRequest(str(meta.bodyParams.title))
        : null;
    const rawScreen = meta && isRecord(meta.screen) ? meta.screen : null;
    const screen =
      rawScreen && typeof rawScreen.app === "string" && rawScreen.app.trim()
        ? {
            app: rawScreen.app.trim(),
            ...(typeof rawScreen.label === "string" ? { label: rawScreen.label } : {}),
            ...(typeof rawScreen.text === "string" ? { text: rawScreen.text } : {}),
          }
        : null;
    out.push({
      id,
      authorType,
      authorId,
      authorName,
      body: messageBody,
      createdAt,
      screen,
      ...(control ? { control } : {}),
    });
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
  if (existing && linuxCall?.wayland && !existing.isVisible()) {
    existing.destroy();
  } else if (existing) {
    existing.setBounds(bounds, false);
    return existing;
  }
  const { BrowserWindow, WebContentsView } = api();
  const wayland = isWayland();
  const separateView = isLinux() && (!!process.env.DISPLAY || wayland) && !!WebContentsView;
  const webPreferences = {
    preload: join(appRoot(), "out", "preload", "app.cjs"),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: false,
    devTools: inspectorBuild(),
  };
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
    movable: wayland,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: true,
    acceptFirstMouse: true,
    ...(isMac() ? { hiddenInMissionControl: true } : {}),
    webPreferences: separateView ? { sandbox: true, devTools: false } : webPreferences,
  });
  win = made;
  if (!isMac() && !wayland) sidebarRegion = new SidebarRegion(made);
  const view = separateView ? new WebContentsView({ webPreferences }) : null;
  if (view) {
    view.setBackgroundColor("#00000000");
    linuxCall = new LinuxCall(made, view, wayland);
  }
  const contents = view?.webContents ?? made.webContents;
  const sessionWindow = linuxCall;
  registerPage(LABEL, contents);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    if (!isAppPage(url)) event.preventDefault();
  });
  made.on("closed", () => {
    sessionWindow?.dispose();
    unregisterPage(LABEL, contents);
    if (win === made) {
      linuxCall = null;
      win = null;
      sidebarRegion = null;
      review.clear();
      setPanel(null);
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
  await contents.loadURL(appPage("index.html")).catch(() => {});
  return made;
}

/** Opens the floating overlay in either `pointing` (Point at Screen) or `quick` (Option+Space bar) mode. */
export async function open(mode: PointerOpenMode, fromHold = false): Promise<void> {
  resetPoint();
  review.clear();
  setPanel(null);
  const { screen } = api();
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  displayId = display.id;
  currentDisplay = { ...display.bounds };
  lastHitAt = 0;
  const opening = generation;
  floating = mode === "floating";
  automaticOverlay = mode === "automatic";
  openedByHold = fromHold;
  selectionLocked = mode !== "pointing";
  if (mode === "automatic" || mode === "pointing") prepareScreenHitWorker();
  const target = await ensureWindow(currentDisplay);
  if (opening !== generation || target.isDestroyed()) return;
  target.setBounds(currentDisplay, false);
  sidebarRegion?.update(null, true);
  linuxCall?.resize();
  if (!linuxCall?.wayland) target.setIgnoreMouseEvents(false);
  target.setFocusable(true);
  if (floating) {
    target.setIgnoreMouseEvents(true);
    ignoring = true;
    target.showInactive();
  } else {
    target.show();
    target.focus();
    linuxCall?.focus();
  }
  const payload: PointerOpenPayload = {
    mode,
    display: currentDisplay,
    cursor: { x: cursor.x - currentDisplay.x, y: cursor.y - currentDisplay.y },
  };
  emitTo(LABEL, OPEN_EVENT, payload);
}

/** Toggles the overlay: hides if already visible, otherwise opens in `mode`. */
export async function toggle(mode: PointerOpenMode): Promise<void> {
  if (isVisible() && (!floating || localCall)) {
    if (isMac()) return open("floating");
    hide();
    return;
  }
  await open(mode);
}

/** Hides the overlay cleanly without activating DougBot's main window. */
export function hide(): void {
  floating = false;
  resetPoint();
  review.clear();
  linuxCall?.restore("hidden");
  window()?.hide();
  setPanel(null);
  openedByHold = false;
  selectionLocked = false;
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
): "open" | "hide" | null {
  if (pressed) {
    if (state.downSince === null) return null;
    if (!state.visible && now - state.downSince >= HOLD_ACTIVATE_MS) return "open";
    return null;
  }
  if (state.visible && state.openedByHold && !state.locked) return "hide";
  return null;
}

function startHoldWatcher(): void {
  if (holdTimer !== null) return;
  if (!isMac() && process.platform !== "win32") return;
  holdTimer = setInterval(() => {
    if (holdPollInFlight) return;
    holdPollInFlight = true;
    const mac = isMac();
    if (mac && (!isVisible() || floating || !livePanel)) {
      holdPollInFlight = false;
      holdDownSince = null;
      return;
    }
    void isHoldTriggerPressed(mac)
      .then(async (pressed) => {
        if (holdTimer === null) return;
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
        if (mac) {
          if (
            pressed &&
            holdDownSince !== null &&
            now - holdDownSince >= HOLD_ACTIVATE_MS &&
            !floating &&
            livePanel &&
            isVisible()
          ) {
            waitForRelease = true;
            const cursor = api().screen.getCursorScreenPoint();
            emitTo(LABEL, "pointer://aim", { x: cursor.x - currentDisplay.x, y: cursor.y - currentDisplay.y });
          }
          return;
        }
        const action = stepHoldState(pressed, now, {
          downSince: holdDownSince,
          visible: isVisible() && (!floating || !!localCall),
          openedByHold,
          locked: selectionLocked,
        });
        if (action === "open") await open("pointing", true);
        else if (action === "hide") hide();
      })
      .catch(() => {})
      .finally(() => {
        holdPollInFlight = false;
      });
  }, 55);
  holdTimer.unref?.();
}

function stopHoldWatcher(): void {
  if (holdTimer !== null) {
    clearInterval(holdTimer);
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
export async function hitAt(clientX: number, clientY: number, confirm = false): Promise<ScreenHitTarget | null> {
  const now = performance.now();
  const bounds = currentDisplay;
  if (hitInFlight) return null;
  if (!(clientX >= 0 && clientY >= 0 && clientX < bounds.width && clientY < bounds.height)) return null;
  hitInFlight = true;
  try {
    const delay = lastHitAt && (!confirm || lastHitConfirmed) ? lastHitAt + 12 - now : 0;
    if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(delay)));
    if (currentDisplay !== bounds) return null;
    lastHitAt = performance.now();
    lastHitConfirmed = confirm;
    const screenX = Math.round(bounds.x + clientX);
    const screenY = Math.round(bounds.y + clientY);
    const hit = await hitTestScreen(screenX, screenY, process.pid);
    if (!hit || currentDisplay !== bounds) return null;
    // Convert global screen rect into overlay-local coordinates for rendering.
    return {
      ...hit,
      rect: {
        x: hit.rect.x - currentDisplay.x,
        y: hit.rect.y - currentDisplay.y,
        width: hit.rect.width,
        height: hit.rect.height,
      },
    };
  } finally {
    hitInFlight = false;
  }
}

type WorkspaceTarget = Omit<PointerWorkspace, "agents">;
type ChosenTarget = { server: string; orgId: string; agentId: string };

/** Automatic calls need only the chosen workspace. A stale preference still
 * falls back in the same server and workspace order as the full picker. */
export async function resolvePointerTargets(
  places: WorkspaceTarget[],
  chosen: ChosenTarget | null,
  automatic: boolean,
  load: (place: WorkspaceTarget) => Promise<PointerAgent[]>,
): Promise<PointerTargets> {
  const read = async (place: WorkspaceTarget) => {
    const agents = await load(place).catch(() => []);
    return agents.length ? { ...place, agents } : null;
  };
  const preferred = places.find((w) => w.server === chosen?.server && w.orgId === chosen.orgId) ?? places[0];
  const automaticWorkspace = async (target: WorkspaceTarget) => {
    const first = read(target);
    // If the preferred server itself stalls, overlap the remaining requests
    // instead of waiting for two consecutive network timeouts.
    let pending: ReturnType<typeof read>[] | undefined;
    const fallback = () => (pending ??= places.map((place) => (place === target ? first : read(place))));
    const timer = setTimeout(fallback, 100);
    const workspace = await first;
    clearTimeout(timer);
    if (workspace) return workspace;
    // A faster response never overrides the order of the signed-in accounts.
    for (const request of fallback()) {
      const available = await request;
      if (available) return available;
    }
    return null;
  };
  const partial = automatic && preferred && places.length > 1 ? await automaticWorkspace(preferred) : undefined;
  const workspaces =
    partial === undefined ? (await Promise.all(places.map(read))).filter((w) => w !== null) : partial ? [partial] : [];
  // Remember the workspace, never the recipient of an earlier screen capture.
  const defaultWs = workspaces.find((w) => w.server === chosen?.server && w.orgId === chosen.orgId) ?? workspaces[0];
  const defaultAgent = defaultWs?.agents.find((agent) => agent.isRightHand);

  return {
    workspaces,
    ...(partial ? { partial: true } : {}),
    defaultServer: defaultWs?.server ?? null,
    defaultOrgId: defaultWs?.orgId ?? null,
    defaultAgentId: defaultAgent?.id ?? null,
  };
}

/** Lists signed-in workspaces and their agents for the floating bar. */
export async function targets(automatic = false): Promise<PointerTargets> {
  const preferred = servers.current()?.origin ?? null;
  const signed = listWorkspaces().filter((s) => s.signedIn && s.orgs.length > 0);
  signed.sort((a, b) => Number(b.server === preferred) - Number(a.server === preferred));
  const places = signed.flatMap(({ server, orgs }) =>
    orgs.slice(0, 6).map((org) => ({ server, orgId: org.id, orgName: org.name })),
  );
  const legacy = new Set<string>();
  const result = await resolvePointerTargets(places, lastChosen, automatic, async ({ server, orgId }) => {
    const res = await withSession(server, "GET", `/api/app/organizations/${orgId}/agents`, null);
    if (res.status !== 200) return [];
    const body = JSON.parse(res.body);
    if (isMac() && body.pointerControl !== true) legacy.add(JSON.stringify([server, orgId]));
    return parseAgents(body);
  });
  for (const w of result.workspaces)
    if (legacy.has(JSON.stringify([w.server, w.orgId]))) Object.assign(w, { localControlOnly: true });
  return isWayland() ? { ...result, wayland: true } : result;
}

export interface PointerAskInput {
  server: string;
  orgId: string;
  agentId: string;
  channelId?: string | null;
  text: string;
  screen?: ScreenHitTarget | null;
  pins?: ScreenHitTarget[] | null;
  reviewId?: string | null;
}

export interface PointerAskResult {
  server: string;
  orgId: string;
  agentId: string;
  channelId: string;
  messageId: string;
  createdAt: string;
}

export interface PointerTranscribeInput {
  server: string;
  orgId: string;
  agentId: string;
  channelId?: string | null;
  audioBase64: string;
  mimeType: string;
  durationMs: number;
  language?: string;
}

export interface PointerHandoffInput {
  server: string;
  orgId: string;
  orgName?: string;
  agentId: string;
  agentName: string;
  agentLook?: unknown;
  channelId: string;
  text: string;
  label?: string;
}

export interface PointerCreateTaskInput {
  server: string;
  orgId: string;
  agentId?: string | null;
  title: string;
  description?: string;
}

export interface PointerCreateTaskResult {
  id: string;
  number: number;
  title: string;
  path: string;
}

async function resolveDmChannel(
  server: string,
  orgId: string,
  agentId: string,
  existing?: string | null,
): Promise<string> {
  if (existing && goodId(existing)) return existing;
  const dmRes = await withSession(
    server,
    "POST",
    `/api/app/organizations/${orgId}/dms`,
    JSON.stringify({ agentId, surface: "desktop" }),
  );
  if (dmRes.status < 200 || dmRes.status >= 300) throw `dm_failed_${dmRes.status}`;
  const parsed = JSON.parse(dmRes.body) as { channelId?: unknown };
  if (typeof parsed.channelId !== "string" || !goodId(parsed.channelId)) throw "bad_channel";
  return parsed.channelId;
}

export function pointedScreen(pins: ScreenHitTarget[]) {
  if (!Array.isArray(pins) || pins.length > 5) throw "bad_pins";
  const items = pins.map((pin) => {
    if (!pin || typeof pin.app !== "string" || !usableRect(pin.rect)) throw "bad_pin";
    const { app, role, rect } = pin;
    return screenRefFromHit({
      app,
      role,
      ...pointedText(pin),
      rect,
    });
  });
  return items.length ? { ...items[0], ...(items.length > 1 ? { items } : {}) } : null;
}

async function reviewSelection(args: Json) {
  const { rects } = args;
  const target = { server: str(args.server), orgId: str(args.orgId), agentId: str(args.agentId) };
  if (
    !isVisible() ||
    displayId === null ||
    !goodId(target.orgId) ||
    !goodId(target.agentId) ||
    !Array.isArray(rects) ||
    !rects.every(usableRect)
  )
    throw "bad_selection";
  const currentId = displayId;
  return review.capture(target, rects, str(args.previous) || null, () =>
    captureRegions(currentId, currentDisplay, rects),
  );
}

async function liveStart(args: Json) {
  const sequence = generation;
  const since = Date.now();
  const server = str(args.server);
  const orgId = str(args.orgId);
  const agentId = str(args.agentId);
  if (!isVisible() || !goodId(orgId) || !goodId(agentId)) throw "bad_target";
  if (isMac() && args.localOnly === true) {
    endLocalAudio();
    const sessionId = randomUUID();
    localCall = { server, org: orgId, agentId, sessionId, pt: str(args.language).startsWith("pt"), localOnly: true };
    return sessionId;
  }
  const channelId = await resolveDmChannel(server, orgId, agentId);
  if (!isVisible()) throw "cancelled";
  const sdp = typeof args.sdp === "string" ? args.sdp : undefined;
  const response = await voiceWithSession(server, orgId, {
    kind: "agent",
    surface: "pointer",
    agentId,
    channelId,
    language: str(args.language).slice(0, 16),
    transports: sdp ? ["webrtc"] : ["relay", "webrtc"],
    sdp,
  });
  if (response.status !== 200) throw `voice_failed_${response.status}`;
  const session: unknown = JSON.parse(response.body);
  if (!isRecord(session) || (session.transport !== "offer" && !goodId(str(session.id)))) throw "bad_session";
  if (sequence === generation && isVisible() && session.transport !== "offer")
    pointReview.bind({ server, orgId, agentId, channelId }, since);
  if (sequence === generation && isVisible() && session.transport === "relay" && session.engine !== "gemini") {
    endLocalAudio();
    localCall = { server, org: orgId, agentId, sessionId: str(session.id), pt: str(args.language).startsWith("pt") };
  }
  const machineId = isMac() ? runners.voiceMachine(server, orgId) : undefined;
  return { session, channelId, ...(machineId ? { machineId } : {}) };
}

let cueSession = "";
let cueUpdate = 0;
async function liveUpdate(args: Json, kind: "screen" | "end") {
  const sessionId = str(args.sessionId);
  const local = localCall?.sessionId === sessionId && localCall.localOnly && localCall;
  if (local && (args.server !== local.server || args.orgId !== local.org)) throw "bad_session";
  if (kind === "screen" && (!isVisible() || !Array.isArray(args.pins))) throw "bad_pins";
  if (localCall?.sessionId === sessionId) {
    endLocalAudio();
    if (kind === "end") localCall = undefined;
    else {
      localCall.app = undefined;
      localCall.binding = undefined;
    }
  }
  const focusApp = kind === "screen" ? str(args.focusApp) : "";
  const macControl =
    kind === "screen" &&
    isMac() &&
    args.macControl === true &&
    !focusApp &&
    Array.isArray(args.pins) &&
    !args.pins.length;
  if (focusApp && (!Array.isArray(args.pins) || args.pins.length || focusApp.length > 64)) throw "bad_pins";
  const sequence = generation;
  if (kind === "end" && cueSession === sessionId) {
    cueUpdate++;
    cueSession = "";
    discardPointCue();
  }
  const update = kind === "screen" ? ++cueUpdate : cueUpdate;
  const localNavigation =
    focusApp &&
    localCall?.sessionId === sessionId &&
    isLinux() &&
    !isWayland() &&
    existsSync(join(runnerRoot(), "voice", "point.sock"));
  if (kind === "screen") cueSession = sessionId;
  if (local) {
    if (kind === "end") return;
    if (!macControl) throw "local_only";
    local.app = MAC_DESKTOP;
    return;
  }
  const response = await voiceWithSession(
    str(args.server),
    str(args.orgId),
    kind === "end"
      ? { kind, sessionId }
      : {
          kind,
          sessionId,
          screen: pointedScreen(args.pins as ScreenHitTarget[]),
          ...(focusApp ? { focusApp } : {}),
          ...(localNavigation ? { localNavigation: true as const } : {}),
        },
  );
  if (response.status < 200 || response.status >= 300) throw `voice_failed_${response.status}`;
  const confirmed = kind === "screen" ? JSON.parse(response.body) : undefined;
  if (kind === "screen" && confirmed?.ok !== true) throw "focus_not_confirmed";
  if (focusApp && confirmed?.focusApp !== focusApp) throw "focus_not_confirmed";
  if (kind === "screen" && sequence === generation && update === cueUpdate && isVisible()) {
    if (localCall?.sessionId === sessionId && localCall.server === args.server && localCall.org === args.orgId) {
      localCall.app = macControl ? MAC_DESKTOP : focusApp;
      const target = confirmed?.local;
      if (localNavigation && isRecord(target) && goodId(str(target.machineId)) && goodId(str(target.scopeId)))
        localCall.binding = { machineId: str(target.machineId), scopeId: str(target.scopeId) };
    }
    if (focusApp || macControl) void startControlCue().catch(() => {});
    else discardPointCue();
  }
}

/** Sends the question to the agent's DM with `screen` context (single or multi-pin) and an optional cropped screenshot. */
export async function ask(input: PointerAskInput): Promise<PointerAskResult> {
  const sequence = generation;
  const { server, orgId, agentId } = input;
  if (!goodId(orgId) || !goodId(agentId)) throw "bad_target";
  const bodyText = input.text.trim();
  if (!bodyText || Array.from(bodyText).length > ASK_MAX) throw "bad_text";

  lastChosen = { server, orgId, agentId };
  const pins = input.pins ?? (input.screen ? [input.screen] : []);
  const screenPayload = pointedScreen(pins);
  if (pins.some((pin) => pin.role === "region") && !input.reviewId) throw "review_required";
  const channelId = await resolveDmChannel(server, orgId, agentId);
  if (input.channelId && input.channelId !== channelId) throw "bad_channel";
  const images = input.reviewId
    ? review.images(
        input.reviewId,
        input,
        pins.map((pin) => pin.rect),
      )
    : [];
  const attachments = await Promise.all(
    images.map(({ name, bytes }) => uploadArtifactWithSession(server, orgId, channelId, name, "image/png", bytes)),
  );
  if (attachments.some((id) => !id)) throw "image_upload_failed";

  const payload: Json = {
    body: bodyText,
    ...(screenPayload ? { screen: screenPayload } : {}),
    ...(attachments.length ? { attachments } : {}),
  };

  const msgRes = await withSession(
    server,
    "POST",
    `/api/app/organizations/${orgId}/channels/${channelId}/messages`,
    JSON.stringify(payload),
  );
  if (msgRes.status < 200 || msgRes.status >= 300) throw `send_failed_${msgRes.status}`;
  if (input.reviewId) review.clear(input.reviewId);
  const msg = JSON.parse(msgRes.body) as { id?: unknown; createdAt?: unknown };
  const messageId = typeof msg.id === "string" ? msg.id : "";
  const createdAt = typeof msg.createdAt === "string" ? msg.createdAt : new Date().toISOString();
  if (sequence === generation && isVisible() && goodId(messageId))
    pointReview.bind({ server, orgId, agentId, channelId }, Date.parse(createdAt));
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
  mode?: "voice" | "point",
): Promise<PointerPollResult> {
  if (!goodId(orgId) || !goodId(channelId)) throw "bad_conversation";
  const revision = ++latestPoll;
  const sequence = generation;
  const control =
    mode &&
    localCall?.app === MAC_DESKTOP &&
    localCall.server === server &&
    localCall.org === orgId &&
    localCall.agentId === agentId
      ? localCall
      : undefined;
  const [msgRes, statusRes] = await Promise.all([
    (mode === "point" || control
      ? pointCardsWithSession(server, orgId, channelId, pointReview.pageSince(sinceIso))
      : withSession(server, "GET", `/api/app/organizations/${orgId}/channels/${channelId}/messages`, null)
    ).catch(() => null),
    !mode && goodId(agentId)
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
  const conversation = { server, orgId, agentId, channelId };
  const [point, outcome] =
    revision === latestPoll && sequence === generation && isVisible()
      ? await Promise.all([
          pointReview.inspect(conversation, parsedMsgs),
          mode === "point" ? pointReview.outcome(conversation, parsedMsgs) : undefined,
        ])
      : [];
  if (point) {
    try {
      preparePointCue(point.until);
    } catch {}
  }
  return {
    messages,
    working: status.working || activeReceipt,
    statusText: status.statusText,
    ...(control &&
    control === localCall &&
    !point &&
    sinceIso &&
    needsMacReview(parsedMsgs, channelId, agentId, runners.voiceMachine(server, orgId) ?? "", Date.parse(sinceIso))
      ? { macReview: true }
      : {}),
    ...(point ? { point } : {}),
    ...(outcome ? { outcome } : {}),
  };
}

function activateShortcut(mode: PointerOpenMode) {
  waitForRelease = true;
  if (mode === "pointing" && openedByHold) {
    openedByHold = false;
    return;
  }
  if (mode === "automatic" && isVisible() && !automaticOverlay && !voicePanel && !localCall) {
    void open(mode).catch(() => {});
    return;
  }
  void toggle(mode).catch(() => {});
}

export function showFloatingDoug() {
  if (isMac() && shortcutsEnabled() && !needsSetup() && !isVisible() && servers.current())
    void open("floating").catch(() => {});
}

export function installShortcuts(): void {
  shortcuts.load();
  shortcuts.install();
  if (!shortcutsEnabled()) return;
  prepareScreenHitWorker();
  if (isMac() || shortcuts.settings.holdToPoint) startHoldWatcher();
}

/** Releases the pointing shortcuts and emergency stop on quit. */
export function uninstallShortcuts(): void {
  stopHoldWatcher();
  disposeScreenHitWorkers();
  shortcuts.uninstall();
}

/** Updates pointer shortcut settings from Preferences or first-run setup. */
export function setShortcuts(update: PointerShortcutUpdate) {
  const firstSetup = needsSetup();
  const wasOn = shortcutsEnabled();
  const settings = shortcuts.save(update);
  if (settings.on && !wasOn) prepareScreenHitWorker();
  if (settings.on && (firstSetup || !wasOn)) showFloatingDoug();
  if (settings.on && (isMac() || settings.holdToPoint)) startHoldWatcher();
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
  register(
    "pointer_hit",
    (args) => hitAt(Number(args.x ?? 0), Number(args.y ?? 0), args.confirm === true),
    pointerOnly,
  );
  register(
    "pointer_hide",
    (args) => {
      if (args.menu !== true) return hide();
      if (!isMac() || !floating || !isVisible()) return;
      const sequence = generation;
      api()
        .Menu.buildFromTemplate([
          {
            label: api().app.getLocale().startsWith("pt") ? "Fechar Doug" : "Close Doug",
            click: () => {
              if (sequence === generation && floating) hide();
            },
          },
        ])
        .popup({ window: window() ?? undefined });
    },
    pointerOnly,
  );
  register("pointer_visible", () => isVisible(), pointerOnly);
  register(
    "pointer_focus",
    () => {
      if (isMac() && isVisible()) window()?.focus();
      else linuxCall?.activateSidebar();
    },
    pointerOnly,
  );
  register("pointer_locked", (args) => markSelectionLocked(args.locked === true), pointerOnly);
  register("pointer_targets", (args) => targets(args.automatic === true), pointerOnly);
  register("pointer_review", reviewSelection, pointerOnly);
  register(
    "pointer_discard",
    (args) => {
      if (typeof args.id === "string" && args.id) review.clear(args.id);
    },
    pointerOnly,
  );
  register("pointer_open_site", openSite, pointerOnly);
  register(
    "pointer_cancel_decision",
    () => {
      siteRevision++;
      return pointReview.cancelDecision();
    },
    pointerOnly,
  );
  register("pointer_local_input", localInput, pointerOnly);
  register("pointer_live_start", liveStart, pointerOnly);
  register("pointer_live_screen", (args) => liveUpdate(args, "screen"), pointerOnly);
  register(
    "pointer_live_command",
    async (args) => {
      if (!isVisible()) throw "hidden";
      if (localCall?.localOnly) return false;
      const response = await voiceWithSession(str(args.server), str(args.orgId), {
        kind: "command",
        sessionId: str(args.sessionId),
        requestId: str(args.requestId),
        focusApp: str(args.focusApp),
        text: str(args.text),
      });
      if (response.status === 422 || response.status === 400) return false;
      if (response.status !== 200 || JSON.parse(response.body)?.ok !== true) throw "command_failed";
      return true;
    },
    pointerOnly,
  );
  register("pointer_live_end", (args) => liveUpdate(args, "end"), pointerOnly);
  register(
    "pointer_decide_click",
    (args) => pointReview.decideClick(str(args.token), args.decision, isVisible, () => yieldPointer("click")),
    pointerOnly,
  );
  register(
    "pointer_decide_point",
    async (args) => {
      try {
        await pointReview.decide(str(args.token), args.decision, isVisible, () => yieldPointer("point"));
      } finally {
        if (args.decision === "refuse") cancelPointCue();
      }
    },
    pointerOnly,
  );
  register(
    "pointer_panel",
    (args) => {
      if (isMac() && typeof args.floating === "boolean") floating = args.floating;
      setPanel(
        usableRect(args.rect) ? args.rect : null,
        args.voice === true,
        Array.isArray(args.zones) && args.zones.length <= 12 && args.zones.every(usableRect) ? args.zones : undefined,
        args.sidebar === true,
      );
    },
    pointerOnly,
  );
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
        reviewId: str(args.reviewId) || null,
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
        args.mode === "voice" || args.mode === "point" ? args.mode : undefined,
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
      if (!voicePanel || localCall?.app !== MAC_DESKTOP || localCall.sessionId !== cueSession) hide();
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
  floating = false;
  resetPoint();
  setPanel(null);
  stopHoldWatcher();
  setupPending = false;
  win = null;
  shortcuts.uninstall();
  shortcuts = new PointerShortcuts(activateShortcut, stopPersonalControl);
  currentDisplay = { x: 0, y: 0, width: 1440, height: 900 };
  hitInFlight = false;
  lastHitAt = 0;
  lastChosen = null;
}
