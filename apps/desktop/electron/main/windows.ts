/**
 * The pages the app has, by label, and the ways to tell them something. The windows themselves are made elsewhere
 * (each one registers its page here when it is made and takes it back when it goes); the modules of the main process
 * only speak through `emit` and `emitTo` and ask `labelOf` who is calling, so none of them holds a window.
 */
import { CHANNELS, isCoverLabel, isMainLabel, type PageLabel } from "../shared/commands";

/** The part of an Electron `WebContents` this registry uses. */
export interface PageContents {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

const pages = new Map<PageLabel, PageContents>();
const idToLabel = new Map<number, PageLabel>();

/** A window made its page: commands from it are answered as that window's. */
export function registerPage(label: PageLabel, contents: PageContents): void {
  const prev = pages.get(label);
  if (prev && idToLabel.get(prev.id) === label) idToLabel.delete(prev.id);
  pages.set(label, contents);
  idToLabel.set(contents.id, label);
}

/** The window went (closed, destroyed). */
export function unregisterPage(label: PageLabel, contents?: PageContents): void {
  const cur = pages.get(label);
  if (!cur) return;
  if (!contents || cur === contents) {
    pages.delete(label);
    if (idToLabel.get(cur.id) === label) idToLabel.delete(cur.id);
  }
}

/** Tests: the registry outlives a test file; forget every page between cases. */
export const resetPages = () => {
  pages.clear();
  idToLabel.clear();
};

export function pageOf(label: PageLabel): PageContents | null {
  const contents = pages.get(label);
  return contents && !contents.isDestroyed() ? contents : null;
}

/** Which window a page belongs to; null for one the app doesn't know (a frame it never made). */
export function labelOf(contents: { readonly id: number }): PageLabel | null {
  const label = idToLabel.get(contents.id);
  if (!label) return null;
  const page = pages.get(label);
  return page && page.id === contents.id && !page.isDestroyed() ? label : null;
}

/** Every app window hears `event` (the server windows' remote pages and their covers hear nothing). */
export function emit(event: string, payload?: unknown): void {
  for (const [label, page] of pages) {
    if (isMainLabel(label) || isCoverLabel(label) || page.isDestroyed()) continue;
    page.send(CHANNELS.event, { event, payload: payload ?? null });
  }
}

/** One window hears `event`, if it exists. */
export function emitTo(label: PageLabel, event: string, payload?: unknown): void {
  const page = pageOf(label);
  if (page) page.send(CHANNELS.event, { event, payload: payload ?? null });
}

/** Whether a window of the app exists now. */
export const hasPage = (label: PageLabel): boolean => pageOf(label) !== null;
