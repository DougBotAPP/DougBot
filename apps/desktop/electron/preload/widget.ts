/**
 * The preload of a desktop widget surface (`widget.html`): only its own frozen bridge, the commands the surface may
 * send to the main process and the state pushes it receives back. Sandboxed: it requires nothing but `electron`.
 */
import { contextBridge, ipcRenderer } from "electron";
import { WIDGET_BRIDGE_COMMANDS, WIDGET_CHANNELS } from "../shared/home-widgets";

type Answer = { ok: true; value: unknown } | { ok: false; error: string };

const allowed = new Set<string>(WIDGET_BRIDGE_COMMANDS);

const invoke = async (cmd: unknown, args?: unknown): Promise<unknown> => {
  if (typeof cmd !== "string" || !allowed.has(cmd)) throw new Error("forbidden_command");
  const given = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
  const answer = (await ipcRenderer.invoke(WIDGET_CHANNELS.invoke, cmd, given)) as Answer;
  if (answer && answer.ok === true) return answer.value;
  throw new Error(answer && typeof answer.error === "string" ? answer.error : "failed");
};

const onState = (listener: unknown): (() => void) => {
  if (typeof listener !== "function") throw new Error("forbidden_listener");
  const handle = (_event: unknown, state: unknown) => {
    (listener as (value: unknown) => void)(state);
  };
  ipcRenderer.on(WIDGET_CHANNELS.state, handle);
  return () => {
    ipcRenderer.removeListener(WIDGET_CHANNELS.state, handle);
  };
};

contextBridge.exposeInMainWorld("__dougbotWidget", Object.freeze({ invoke, onState }));
try {
  contextBridge.executeInMainWorld({
    func: (name: string) => {
      const value = (window as unknown as Record<string, unknown>)[name];
      if (value && typeof value === "object") Object.freeze(value);
    },
    args: ["__dougbotWidget"],
  });
} catch {
  // Already read-only across contextIsolation.
}
