/**
 * The server windows that are open, for the modules that act on them without owning them (the covers over them, the
 * menus, the Dock's badge, the island, the links). Several may be open at once, each on its own server, side by side
 * (docs/adr/doug-0156-desktop-multi-server-windows.md); `main-window.ts` makes each one and says so here, and nothing
 * else adds or removes one. A window is known by its own web contents' id, never by anything its page says.
 */
import type { BrowserWindow } from "electron";

/** The part of an Electron `BrowserWindow` this registry reads. */
export type ServerWindowLike = Pick<BrowserWindow, "isDestroyed" | "isFocused">;

/** One server window: the window, its page's id and label, the server it shows and the session it loads in. */
export interface ServerWindowEntry<W extends ServerWindowLike = BrowserWindow> {
  readonly window: W;
  readonly webContentsId: number;
  /** `main:<webContentsId>` (shared/commands.ts `mainLabelFor`). */
  readonly label: string;
  /** The origin of the server this window is on (`https://dougbot.app`, `http://127.0.0.1:4310`). */
  serverOrigin: string;
  /** The session partition its pages load in: `""` for the default session (sessions.ts `partitionFor`). */
  partition: string;
  /** When it last came to the front (ms), to tell which one the menus and the badge speak to. */
  focusedAt: number;
  /** When it was made (ms), the order the menus list them in. */
  readonly madeAt: number;
}

const registry = new Map<number, ServerWindowEntry<ServerWindowLike>>();
let clock = 0;
/** A strictly increasing stamp, so two events in the same millisecond still have an order. */
const stamp = (): number => {
  clock = Math.max(clock + 1, Date.now());
  return clock;
};

const live = (entry: ServerWindowEntry<ServerWindowLike> | undefined): entry is ServerWindowEntry<ServerWindowLike> =>
  entry !== undefined && !entry.window.isDestroyed();

/** A server window was made: it is one of the open ones now, the latest to come forward. */
export function addServerWindow<W extends ServerWindowLike>(
  entry: Omit<ServerWindowEntry<W>, "focusedAt" | "madeAt">,
): ServerWindowEntry<W> {
  const now = stamp();
  const made: ServerWindowEntry<W> = { ...entry, focusedAt: now, madeAt: now };
  // Delete before set so Map iteration order always stays strictly sorted by `madeAt`.
  registry.delete(entry.webContentsId);
  registry.set(entry.webContentsId, made as unknown as ServerWindowEntry<ServerWindowLike>);
  return made;
}

/** A server window closed for good. */
export function removeServerWindow(webContentsId: number): void {
  registry.delete(webContentsId);
}

/** A server window came to the front: the menus, the badge and the links speak to it now. */
export function noteFocused(webContentsId: number): void {
  const entry = registry.get(webContentsId);
  if (entry) entry.focusedAt = stamp();
}

/** A server window moved to another server (a link, a workspace of another server chosen in it). */
export function setServerOrigin(webContentsId: number, origin: string): void {
  const entry = registry.get(webContentsId);
  if (entry) entry.serverOrigin = origin;
}

/** Every open server window, in the order they were made. */
export function allServerWindows(): ServerWindowEntry[] {
  const out: ServerWindowEntry[] = [];
  for (const entry of registry.values()) {
    if (!entry.window.isDestroyed()) out.push(entry as unknown as ServerWindowEntry);
  }
  return out;
}

/** The server window a page belongs to (its web contents), or null for any other page. */
export function serverWindowFor(contents: { readonly id: number } | null | undefined): ServerWindowEntry | null {
  if (!contents) return null;
  const entry = registry.get(contents.id);
  return live(entry) ? (entry as unknown as ServerWindowEntry) : null;
}

/** The window open on `origin` (the latest to come forward, when there are several), or null. */
export function serverWindowForOrigin(origin: string): ServerWindowEntry | null {
  let best: ServerWindowEntry<ServerWindowLike> | null = null;
  for (const entry of registry.values()) {
    if (entry.window.isDestroyed() || entry.serverOrigin !== origin) continue;
    if (!best || entry.focusedAt > best.focusedAt) best = entry;
  }
  return best as unknown as ServerWindowEntry | null;
}

/** The server window that has the system's focus now, or null when none has. */
export function focusedServerWindow(): ServerWindowEntry | null {
  for (const entry of registry.values()) {
    if (!entry.window.isDestroyed() && entry.window.isFocused()) return entry as unknown as ServerWindowEntry;
  }
  return null;
}

/** The server window the app speaks to when nothing names one: the focused one, else the last to come forward. */
export function currentServerWindow(): ServerWindowEntry | null {
  let best: ServerWindowEntry<ServerWindowLike> | null = null;
  for (const entry of registry.values()) {
    if (entry.window.isDestroyed()) continue;
    if (entry.window.isFocused()) return entry as unknown as ServerWindowEntry;
    if (!best || entry.focusedAt > best.focusedAt) best = entry;
  }
  return best as unknown as ServerWindowEntry | null;
}

/** The window of `currentServerWindow`, or null while none is open (not made yet, or every one closed). */
export const mainWindow = (): BrowserWindow | null => currentServerWindow()?.window ?? null;

/** Whether any server window is the one in front (focus moves only inside them, never brings one forward). */
export const mainFocused = (): boolean => focusedServerWindow() !== null;

/** The servers some window shows now. */
export function openServerOrigins(): Set<string> {
  const out = new Set<string>();
  for (const entry of registry.values()) {
    if (!entry.window.isDestroyed()) out.add(entry.serverOrigin);
  }
  return out;
}

/** For tests: no window open. */
export function resetServerWindows(): void {
  registry.clear();
  clock = 0;
}
