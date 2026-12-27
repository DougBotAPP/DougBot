/**
 * The door the app's pages knock on. Every command is a function registered here under the name the page calls
 * (`invoke("servers_get")`), and every call is checked twice before it runs, as Tauri's capabilities and each
 * command's own check of its caller did: the window's label must list the command (`shared/commands.ts`), and the
 * command itself may name the windows it answers. The caller's label comes from the registry of pages the app made,
 * never from anything the page says.
 *
 * An answer is `{ ok, value }` or `{ ok: false, error }` with `error` a plain string, which the preload rethrows as
 * it is: the pages compare a rejection with `"cancelled"`, `"held"`, `"link_expired"`…
 */
import {
  baseLabel,
  CHANNELS,
  COVER_COMMANDS,
  COVER_LABEL,
  isCoverLabel,
  isMainLabel,
  MAIN_LABEL,
  type PageLabel,
  WINDOW_COMMANDS,
  type WindowLabel,
} from "../shared/commands";
import type { BootInfo } from "../shared/types";
import { isAppPage } from "./protocol";
import { labelOf } from "./windows";

export interface CommandContext {
  /** The window the call came from (a cover's own numbered label names the server window it covers). */
  label: PageLabel;
}

export type Handler = (args: Record<string, unknown>, context: CommandContext) => unknown | Promise<unknown>;

interface Entry {
  handler: Handler;
  /** The windows this command answers, when it checks (the others answer any window its capability lists). */
  only: readonly PageLabel[] | null;
  onlySet: ReadonlySet<PageLabel> | null;
}

const COVER_COMMAND_SET: ReadonlySet<string> = new Set(COVER_COMMANDS);
const windowCommandSets = new WeakMap<readonly string[], ReadonlySet<string>>();

function commandSetOf(list: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (!list) return undefined;
  let set = windowCommandSets.get(list);
  if (!set) {
    set = new Set(list);
    windowCommandSets.set(list, set);
  }
  return set;
}

const commands = new Map<string, Entry>();

export type Answer = { ok: true; value: unknown } | { ok: false; error: string };

/** Registers `name`. `only`: the windows it answers beyond what the capability lists. */
export function register(name: string, handler: Handler, only?: readonly PageLabel[]): void {
  commands.set(name, { handler, only: only ?? null, onlySet: only ? new Set(only) : null });
}

/** The windows a command answers beyond its table, when it checks its caller. */
export const onlyOf = (name: string): readonly PageLabel[] | null => commands.get(name)?.only ?? null;

/** The names registered (tests read them against the capabilities). */
export const registeredCommands = (): string[] => [...commands.keys()];

/** Whether `label`'s capability lists `name` (a server window has none: it speaks on channels of its own). */
export function capabilityAllows(label: PageLabel, name: string): boolean {
  const kind = baseLabel(label);
  if (kind === COVER_LABEL) return COVER_COMMAND_SET.has(name);
  if (kind === MAIN_LABEL) return false;
  return commandSetOf(WINDOW_COMMANDS[kind as WindowLabel])?.has(name) ?? false;
}

/** What a thrown value says, as the plain string a page reads. */
export function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Runs one command for `label`. Rejects with a string. */
export async function dispatch(name: string, args: unknown, label: PageLabel | null): Promise<unknown> {
  if (!label) throw "unknown window";
  const entry = commands.get(name);
  if (!entry) throw `unknown command: ${name}`;
  if (!capabilityAllows(label, name)) throw `${name} not allowed for ${label}`;
  if (entry.onlySet && !entry.onlySet.has(label) && !entry.onlySet.has(baseLabel(label)))
    throw "only the app's own windows ask this";
  const given = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  return entry.handler(given, { label });
}

/** `dispatch`, as the answer the preload takes apart. */
export async function answerFor(name: string, args: unknown, label: PageLabel | null): Promise<Answer> {
  try {
    return { ok: true, value: (await dispatch(name, args, label)) ?? null };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

/** Wraps a handler of the main window's own channels (`main:*`) in the same answer. */
export async function respond(run: () => unknown | Promise<unknown>): Promise<Answer> {
  try {
    return { ok: true, value: (await run()) ?? null };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

/** The part of Electron's `ipcMain` this uses. */
interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void;
  on(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => void): void;
}

export interface IpcEventLike {
  sender: { id: number; mainFrame?: unknown; setSize?: (width: number, height: number) => void };
  /** The frame that sent the message (null once it is gone); Electron's own `WebFrameMain`. */
  senderFrame?: { url: string } | null;
  returnValue?: unknown;
}

/** The address of the page that sent `event`, when it came from its window's top frame; null from a subframe, a frame already gone or one nothing says. */
export function topFrameUrl(event: IpcEventLike): string | null {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return null;
  return typeof frame.url === "string" ? frame.url : null;
}

/** The app's own pages (the packed ones, or the development server's) in their window's top frame: what the `app:*` and `cover:*` channels answer. */
export const fromAppPage = (event: IpcEventLike): boolean => {
  const url = topFrameUrl(event);
  return url !== null && isAppPage(url);
};

/** The main window's remote page, in its top frame: a web page with an origin (the server's own; which one is `main-window.ts`'s to check). */
export function fromWebPage(event: IpcEventLike): boolean {
  const url = topFrameUrl(event);
  if (url === null) return false;
  try {
    const page = new URL(url);
    return (page.protocol === "http:" || page.protocol === "https:") && page.origin !== "" && page.origin !== "null";
  } catch {
    return false;
  }
}

export type { BootInfo };

/**
 * Installs the app's channels: `invoke` for the app windows and the cover, the window's label and the boot facts the
 * preloads read at once (`sendSync`), and the resize the popover asks for. `bootInfo` answers only the main window.
 */
export function installIpc(
  ipcMain: IpcMainLike,
  bootInfo: () => BootInfo,
  resize: (label: PageLabel, w: number, h: number) => void,
): void {
  // Every channel answers the top frame of a window's own page only (never a subframe, never a page the window
  // navigated to that isn't the app's), whatever label the window has.
  ipcMain.handle(CHANNELS.invoke, (event, name, args) =>
    fromAppPage(event) ? answerFor(String(name), args, labelOf(event.sender)) : { ok: false, error: "unknown window" },
  );
  ipcMain.handle(CHANNELS.coverInvoke, (event, name, args) => {
    const label = labelOf(event.sender);
    return isCoverLabel(label) && fromAppPage(event)
      ? answerFor(String(name), args, label)
      : { ok: false, error: "unknown window" };
  });
  ipcMain.on(CHANNELS.windowLabel, (event) => {
    event.returnValue = fromAppPage(event) ? labelOf(event.sender) : null;
  });
  ipcMain.on(CHANNELS.bootInfo, (event) => {
    // The facts are for the main window's page only (a server's page, in its top frame); no other window reads them.
    event.returnValue = isMainLabel(labelOf(event.sender)) && fromWebPage(event) ? bootInfo() : null;
  });
  ipcMain.on(CHANNELS.resize, (event, width, height) => {
    if (!fromAppPage(event)) return;
    const label = labelOf(event.sender);
    // Numbers, as the preload sends them: never what a page could make of a string.
    const w = typeof width === "number" ? width : Number.NaN;
    const h = typeof height === "number" ? height : Number.NaN;
    // Only the popover follows its content (`core:window:allow-set-size`, capabilities/popover.json).
    if (label !== "popover") return;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1 || w > 4000 || h > 4000) return;
    resize(label, Math.round(w), Math.round(h));
  });
}
