import { type Breadcrumb, pathPattern, scrubText } from "@dougbot/adapters/error-scrub";

/**
 * What a person was doing just before the app died (ADR 0104 addendum of 2026-11-29): a small ring of the screens
 * they opened, the parts of them that drew and the actions they took, kept in memory so a crash report (or the file
 * a crashed build leaves behind) says where it happened, never who or what they typed.
 *
 * The same three fields go two ways: into a report as a breadcrumb (through `scrubBreadcrumb`, which masks them again)
 * and into `last-crash.txt`. Both are built here and both are already scrubbed, so nothing a person wrote leaves.
 */

export type BreadcrumbCategory = "screen" | "action" | "render";

export interface BreadcrumbEntry {
  /** Milliseconds since the epoch, when it happened. */
  timestamp: number;
  category: BreadcrumbCategory;
  /** The route as a pattern (`/chat/:id`), never the address with an id or a workspace's name in it. */
  screen: string;
  /** The part of the screen (a component's name), when the entry is about one. */
  component?: string;
  /** What the person did, a kind of thing (`pull_refresh`, `tab:chats`, `menu:pick`): never words they wrote. */
  action?: string;
}

/** How many the trail keeps: enough to see the way into a screen, short enough to read and send. */
export const MAX_BREADCRUMBS = 50;

interface RawBreadcrumb {
  timestamp: number;
  category: BreadcrumbCategory;
  rawScreen: string;
  rawComponent: string | undefined;
  rawAction: string | undefined;
}

/**
 * Fixed-capacity circular ring buffer per JavaScript engine: `recordScreen` and `recordAction` run in O(1) with zero
 * regex passes or array shifts on user taps; PII scrubbing runs lazily when crash reports or logs read the trail.
 */
const ring = new Array<RawBreadcrumb | undefined>(MAX_BREADCRUMBS);
let head = 0;
let count = 0;
let totalWrites = 0;
let lastScreenSeq = -1;
let lastRawScreen: string | null = null;

/** A segment with a digit, 24 characters or more (a token, a hash), or the one after a collection of named things. */
const NAMED_COLLECTION = new Set(["wiki", "pages", "files", "secrets"]);

const CLEAN_SCREEN_CACHE_LIMIT = 128;
const cleanScreenCache = new Map<string, string>();

/**
 * The route's pattern, cleaned as a path in a report is (`pathPattern`): ids, tokens and the names people chose are
 * `:id`, and free text is masked as everywhere. A pattern alone would leave a token-shaped segment (a session, a
 * signed link) as it is, so that rule is applied here too, then the mask.
 */
function cleanScreen(pathname: string): string {
  if (!pathname) return "";
  const cached = cleanScreenCache.get(pathname);
  if (cached !== undefined) return cached;
  const path = (pathname.split(/[?#]/)[0] ?? "")
    .split("/")
    .map((segment, i, all) =>
      /\d/.test(segment) || segment.length >= 24 || (segment && NAMED_COLLECTION.has(all[i - 1] ?? ""))
        ? ":id"
        : segment,
    )
    .join("/");
  const cleaned = scrubText(pathPattern(path));
  if (cleanScreenCache.size >= CLEAN_SCREEN_CACHE_LIMIT) {
    const oldest = cleanScreenCache.keys().next().value;
    if (oldest !== undefined) cleanScreenCache.delete(oldest);
  }
  cleanScreenCache.set(pathname, cleaned);
  return cleaned;
}

/** A component's or an action's words: a name of ours, masked the same as any other free text. */
function cleanWord(word: string | undefined): string | undefined {
  if (word === undefined) return undefined;
  const clean = scrubText(word.trim()).slice(0, 120);
  return clean === "" ? undefined : clean;
}

function materialize(raw: RawBreadcrumb): BreadcrumbEntry {
  const entry: BreadcrumbEntry = {
    timestamp: raw.timestamp,
    category: raw.category,
    screen: cleanScreen(raw.rawScreen),
  };
  const component = cleanWord(raw.rawComponent);
  if (component !== undefined) entry.component = component;
  const action = cleanWord(raw.rawAction);
  if (action !== undefined) entry.action = action;
  return entry;
}

function activeRawScreen(): string | null {
  return lastScreenSeq >= 0 && totalWrites - lastScreenSeq < MAX_BREADCRUMBS ? lastRawScreen : null;
}

function pushRaw(category: BreadcrumbCategory, rawScreen: string, rawComponent?: string, rawAction?: string): void {
  const slot = ring[head];
  const timestamp = Date.now();
  if (slot) {
    slot.timestamp = timestamp;
    slot.category = category;
    slot.rawScreen = rawScreen;
    slot.rawComponent = rawComponent;
    slot.rawAction = rawAction;
  } else {
    ring[head] = { timestamp, category, rawScreen, rawComponent, rawAction };
  }
  if (category === "screen") {
    lastScreenSeq = totalWrites;
    lastRawScreen = rawScreen;
  }
  totalWrites += 1;
  head = (head + 1) % MAX_BREADCRUMBS;
  if (count < MAX_BREADCRUMBS) count += 1;
}

/** A screen opened: the route's pattern. */
export function recordScreen(pathname: string): void {
  if (!pathname) return;
  pushRaw("screen", pathname);
}

/** Something a person did on a screen, or a part of it drew: what, never with what. */
export function recordAction(component: string, action: string, screen?: string): void {
  pushRaw("action", screen ?? activeRawScreen() ?? "", component, action);
}

/** Where the person is now, as `recordScreen` last saw it (null before any screen). */
export function lastScreen(): string | null {
  const raw = activeRawScreen();
  return raw !== null ? cleanScreen(raw) : null;
}

/** The trail as it is, oldest first. A copy: a caller may keep or send it. */
export function getBreadcrumbs(): BreadcrumbEntry[] {
  const out: BreadcrumbEntry[] = [];
  const start = count === MAX_BREADCRUMBS ? head : 0;
  for (let i = 0; i < count; i++) {
    const raw = ring[(start + i) % MAX_BREADCRUMBS];
    if (raw) out.push(materialize(raw));
  }
  return out;
}

/** Forgets the trail (a test, or a signed-out app). */
export function clearBreadcrumbs(): void {
  ring.fill(undefined);
  head = 0;
  count = 0;
  totalWrites = 0;
  lastScreenSeq = -1;
  lastRawScreen = null;
}

/** One entry as the line `last-crash.txt` carries. */
function lineOf(entry: BreadcrumbEntry): string {
  const parts = [entry.category, entry.screen || "-"];
  if (entry.component) parts.push(entry.component);
  if (entry.action) parts.push(entry.action);
  return `${new Date(entry.timestamp).toISOString()} ${parts.join(" ")}`;
}

/** The trail to read off the phone: one line per entry, the newest last. Empty when nothing happened yet. */
export function formatBreadcrumbTrail(entries?: BreadcrumbEntry[]): string {
  const list = entries ?? getBreadcrumbs();
  return list.map(lineOf).join("\n");
}

/**
 * The trail as a report takes it: Sentry breadcrumbs with the three fields in `data`, scrubbed once more by the
 * reporter's own `beforeBreadcrumb` (`scrubBreadcrumb`, which knows these three keys).
 */
export function breadcrumbsForReport(entries?: BreadcrumbEntry[]): Breadcrumb[] {
  const list = entries ?? getBreadcrumbs();
  return list.map((entry) => ({
    timestamp: entry.timestamp / 1000,
    category: `ui.${entry.category}`,
    level: "info" as const,
    data: {
      screen: entry.screen || undefined,
      ...(entry.component ? { component: entry.component } : {}),
      ...(entry.action ? { action: entry.action } : {}),
    },
  }));
}

/**
 * The screen, component and last action a report should be tagged with, from the trail: what a crash report is
 * searched by when its stack says nothing (a native crash, a frozen frame).
 */
export function lastContext(entries?: BreadcrumbEntry[]): {
  screen?: string;
  component?: string;
  action?: string;
} {
  let screen: string | undefined;
  let component: string | undefined;
  let action: string | undefined;
  if (entries) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry) continue;
      if (screen === undefined && entry.category === "screen") screen = entry.screen || undefined;
      if (component === undefined && entry.component) component = entry.component;
      if (action === undefined && entry.category === "action" && entry.action) action = entry.action;
      if (screen !== undefined && component !== undefined && action !== undefined) break;
    }
  } else {
    for (let offset = 1; offset <= count; offset++) {
      const raw = ring[(head - offset + MAX_BREADCRUMBS) % MAX_BREADCRUMBS];
      if (!raw) continue;
      if (screen === undefined && raw.category === "screen") screen = cleanScreen(raw.rawScreen) || undefined;
      if (component === undefined && raw.rawComponent !== undefined) component = cleanWord(raw.rawComponent);
      if (action === undefined && raw.category === "action" && raw.rawAction !== undefined)
        action = cleanWord(raw.rawAction);
      if (screen !== undefined && component !== undefined && action !== undefined) break;
    }
  }
  return {
    ...(screen ? { screen } : {}),
    ...(component ? { component } : {}),
    ...(action ? { action } : {}),
  };
}
