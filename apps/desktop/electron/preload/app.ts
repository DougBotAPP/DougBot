/**
 * The preload of the app's own windows (the popover, welcome, Preferences and the notch): pages of the app itself, not
 * the server's. Each gets the label the main process gave its window, the calls its window may make (the same table
 * the main process checks again), the events the main process sends, and the popover's resize.
 * Sandboxed: it requires nothing but `electron`.
 */
import { contextBridge, ipcRenderer } from "electron";
import { APP_EVENTS, CHANNELS, WINDOW_COMMANDS, type WindowLabel } from "../shared/commands";

type Answer = { ok: true; value: unknown } | { ok: false; error: string };
type Listener = (payload: unknown) => void;

const WINDOW_LABEL_ARG = "--dougbot-window=";

function isOwnAppLocation(): boolean {
  const loc =
    typeof window !== "undefined"
      ? (window as { location?: { protocol?: string; host?: string; hostname?: string } }).location
      : undefined;
  if (!loc || typeof loc.protocol !== "string") return true;
  if (loc.protocol === "dougbot-desktop:") return loc.host === "app";
  return loc.protocol === "http:" && (loc.hostname === "127.0.0.1" || loc.hostname === "localhost");
}

function readLabelFromArgs(): WindowLabel | null {
  const argv = typeof process !== "undefined" && Array.isArray(process.argv) ? process.argv : null;
  if (!argv) return null;
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const arg = argv[i];
    if (typeof arg === "string" && arg.startsWith(WINDOW_LABEL_ARG)) {
      const candidate = arg.slice(WINDOW_LABEL_ARG.length);
      return Object.hasOwn(WINDOW_COMMANDS, candidate) ? (candidate as WindowLabel) : null;
    }
  }
  return null;
}

function resolveLabel(): WindowLabel | null {
  if (typeof process !== "undefined" && (process as { isMainFrame?: boolean }).isMainFrame === false) return null;
  if (!isOwnAppLocation()) return null;
  return readLabelFromArgs() ?? (ipcRenderer.sendSync(CHANNELS.windowLabel) as WindowLabel | null);
}

const label = resolveLabel();

if (label && Object.hasOwn(WINDOW_COMMANDS, label)) {
  const allowed = WINDOW_COMMANDS[label];

  const invoke = async (cmd: unknown, args?: unknown): Promise<unknown> => {
    if (typeof cmd !== "string" || !allowed.includes(cmd)) throw new Error("forbidden_command");
    const given = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
    const answer = (await ipcRenderer.invoke(CHANNELS.invoke, cmd, given)) as Answer;
    if (answer && answer.ok === true) return answer.value;
    throw answer && typeof answer.error === "string" ? answer.error : "failed";
  };

  /** One listener on the one channel the events come on, each subscription asking for its own event. */
  const on = (event: unknown, listener: unknown): (() => void) => {
    if (typeof event !== "string" || !APP_EVENTS.includes(event) || typeof listener !== "function") {
      throw new Error("forbidden_event");
    }
    const handle = (_: unknown, message: { event?: unknown; payload?: unknown }) => {
      if (message && message.event === event) (listener as Listener)(message.payload ?? null);
    };
    ipcRenderer.on(CHANNELS.event, handle);
    return () => {
      ipcRenderer.removeListener(CHANNELS.event, handle);
    };
  };

  const resize = (width: unknown, height: unknown): void => {
    if (typeof width === "number" && typeof height === "number") ipcRenderer.send(CHANNELS.resize, width, height);
  };

  contextBridge.exposeInMainWorld("__dougbotElectron", Object.freeze({ window: label, invoke, on, resize }));
}
