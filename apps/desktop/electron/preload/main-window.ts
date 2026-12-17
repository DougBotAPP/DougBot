/**
 * The main window's preload: the one page that is the server's own (a remote page), so it gets almost nothing. It
 * learns, once and synchronously, what the app is (`window.__agentesDesktop`: version, system, how it draws, and which
 * of the app's abilities the site may use), and it gets the six calls the site has always made of the app, by the name
 * the site already uses (`__TAURI_INTERNALS__.invoke`): `this_mac`, `page_ready`, `context_menu` and the window's own
 * minimize, maximize and close. Anything else is refused here, before it leaves the page, and again by the main
 * process, which answers only the window it made.
 *
 * Sandboxed: it requires nothing but `electron` (bundled, with no dynamic import).
 */
import { contextBridge, ipcRenderer } from "electron";
import { CHANNELS, MAIN_COMMANDS } from "../shared/commands";

interface BootInfo {
  version: string;
  platform: "mac" | "windows" | "linux";
  renderer: "gpu" | "cpu";
  system: Record<string, string> | null;
}

type Answer = { ok: true; value: unknown } | { ok: false; error: string };

const info = ipcRenderer.sendSync(CHANNELS.bootInfo) as BootInfo | null;

/** What the main process answered, as the page reads it: the value, or a rejection with the plain string. */
async function answered(channel: string, payload?: unknown): Promise<unknown> {
  const answer = (await ipcRenderer.invoke(channel, payload)) as Answer;
  if (answer && answer.ok === true) return answer.value;
  throw answer && typeof answer.error === "string" ? answer.error : "failed";
}

/** What each call sends: the field the site's call names, never the whole of what the page gave. */
function payloadOf(cmd: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "this_mac":
      return args.request;
    case "page_ready":
      return args.theme;
    case "context_menu":
      return { token: args.token, items: args.items };
    default:
      return undefined;
  }
}

function invoke(cmd: unknown, args?: unknown): Promise<unknown> {
  const channel = typeof cmd === "string" && Object.hasOwn(MAIN_COMMANDS, cmd) ? MAIN_COMMANDS[cmd] : undefined;
  if (typeof cmd !== "string" || channel === undefined) return Promise.reject(new Error("forbidden_command"));
  const given =
    args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  return answered(channel, payloadOf(cmd, given));
}

if (info) {
  contextBridge.exposeInMainWorld(
    "__agentesDesktop",
    Object.freeze({
      version: info.version,
      platform: info.platform,
      servers: true,
      files: true,
      connectorReturn: true,
      workspaces: true,
      appIcon: true,
      localApps: true,
      homeWidgets: true,
      // Each server in a window of its own, side by side (docs/adr/doug-0156-desktop-multi-server-windows.md):
      // another server's workspace opens in its own window, and the page may ask for a new window.
      serverWindows: true,
      renderer: info.renderer,
      system: info.system,
      engine: "electron",
    }),
  );
  contextBridge.exposeInMainWorld(
    "__TAURI_INTERNALS__",
    Object.freeze({
      metadata: Object.freeze({ currentWindow: Object.freeze({ label: "main" }) }),
      invoke,
    }),
  );
  // A widget on the desktop changed (state, edit, delete): the page hears it and reloads at once.
  if (typeof ipcRenderer.on === "function") {
    ipcRenderer.on(CHANNELS.homeWidgetsChanged, () => {
      try {
        window.postMessage({ __dougbotDesktop: true, type: "home-widgets-changed" }, "*");
      } catch {
        // A page that is going away hears nothing.
      }
    });
  }
  // The page's copy of each is frozen too: nothing the page runs can add to them or change them.
  try {
    contextBridge.executeInMainWorld({
      func: (names: string[]) => {
        for (const name of names) {
          const value = (window as unknown as Record<string, unknown>)[name];
          if (value && typeof value === "object") {
            for (const inner of Object.values(value)) if (inner && typeof inner === "object") Object.freeze(inner);
            Object.freeze(value);
          }
        }
      },
      args: [["__agentesDesktop", "__TAURI_INTERNALS__"]],
    });
  } catch {
    // The exposed properties are read-only already; freezing their contents is the extra.
  }
}
