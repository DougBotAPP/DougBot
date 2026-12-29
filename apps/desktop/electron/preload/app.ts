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

const label = ipcRenderer.sendSync(CHANNELS.windowLabel) as WindowLabel | null;

if (label && Object.hasOwn(WINDOW_COMMANDS, label)) {
  const allowed: ReadonlySet<string> = new Set(WINDOW_COMMANDS[label]);
  const allowedEvents: ReadonlySet<string> = new Set(APP_EVENTS);
  const byEvent = new Map<string, Set<Listener>>();
  let totalListeners = 0;

  const dispatchEvent = (_: unknown, message: { event?: unknown; payload?: unknown }) => {
    if (!message || typeof message.event !== "string") return;
    const listeners = byEvent.get(message.event);
    if (!listeners) return;
    const payload = message.payload ?? null;
    for (const fn of [...listeners]) fn(payload);
  };

  const invoke = async (cmd: unknown, args?: unknown): Promise<unknown> => {
    if (typeof cmd !== "string" || !allowed.has(cmd)) throw new Error("forbidden_command");
    const given = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
    const answer = (await ipcRenderer.invoke(CHANNELS.invoke, cmd, given)) as Answer;
    if (answer && answer.ok === true) return answer.value;
    throw answer && typeof answer.error === "string" ? answer.error : "failed";
  };

  /** Single multiplexed listener on `CHANNELS.event` routed by event name via `Map<string, Set>`. */
  const on = (event: unknown, listener: unknown): (() => void) => {
    if (typeof event !== "string" || !allowedEvents.has(event) || typeof listener !== "function") {
      throw new Error("forbidden_event");
    }
    const fn = listener as Listener;
    let set = byEvent.get(event);
    if (!set) {
      set = new Set();
      byEvent.set(event, set);
    }
    const had = set.has(fn);
    if (!had) {
      if (totalListeners === 0) ipcRenderer.on(CHANNELS.event, dispatchEvent);
      set.add(fn);
      totalListeners += 1;
    }
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const cur = byEvent.get(event);
      if (!cur?.delete(fn)) return;
      if (cur.size === 0) byEvent.delete(event);
      totalListeners -= 1;
      if (totalListeners === 0) ipcRenderer.removeListener(CHANNELS.event, dispatchEvent);
    };
  };

  const resize = (width: unknown, height: unknown): void => {
    if (typeof width === "number" && typeof height === "number") ipcRenderer.send(CHANNELS.resize, width, height);
  };

  contextBridge.exposeInMainWorld("__dougbotElectron", Object.freeze({ window: label, invoke, on, resize }));
}
