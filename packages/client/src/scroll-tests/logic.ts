import type { ScrollTestMedia, ScrollTestSummary } from "./types";

/**
 * The rules both apps and the respondent's page share for scroll tests (docs/adr/doug-0191-scroll-test.md). Pure:
 * no network, no clock of their own.
 */

/** What a feed can show, by the file's type: the server's own rule (`scrollTestMediaOf`). */
export function scrollTestMediaOf(contentType: string | null | undefined): ScrollTestMedia | null {
  const type = (contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (type === "image/svg+xml") return null;
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  return null;
}

/** How many plain posts the feed holds around the piece, and where the piece stands among them (0-based). */
export const SCROLL_FEED_POSTS = 8;
export const SCROLL_FEED_PIECE_AT = 4;

/** The feed's order: filler indexes and the piece (`"piece"`) at its place. */
export function scrollFeedOrder(): (number | "piece")[] {
  const out: (number | "piece")[] = [];
  for (let i = 0; i < SCROLL_FEED_POSTS; i++) {
    if (i === SCROLL_FEED_PIECE_AT) out.push("piece");
    out.push(i);
  }
  return out;
}

/** The respondent page's steps, in order. */
export type ScrollTestStep = "intro" | "feed" | "recall" | "seen" | "understood" | "done";
export const SCROLL_TEST_STEPS: readonly ScrollTestStep[] = ["intro", "feed", "recall", "seen", "understood", "done"];

export function nextScrollStep(step: ScrollTestStep): ScrollTestStep {
  const at = SCROLL_TEST_STEPS.indexOf(step);
  return SCROLL_TEST_STEPS[Math.min(at + 1, SCROLL_TEST_STEPS.length - 1)] ?? "done";
}

/**
 * How long the piece stood at least half on screen, added up across every time it came into view. `show` and `hide`
 * take the time of the change; `total` the time of the reading, so a piece still on screen counts until now.
 */
export interface DwellClock {
  show(now: number): void;
  hide(now: number): void;
  total(now: number): number;
}

export function createDwellClock(): DwellClock {
  let sum = 0;
  let since: number | null = null;
  return {
    show(now) {
      if (since === null) since = now;
    },
    hide(now) {
      if (since !== null) sum += Math.max(0, now - since);
      since = null;
    },
    total(now) {
      return sum + (since === null ? 0 : Math.max(0, now - since));
    },
  };
}

/** A random id for this browser's answer: kept by the page so one browser answers once. */
export function newRespondentId(
  random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b),
): string {
  const bytes = random(new Uint8Array(18));
  let out = "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const b of bytes) out += alphabet[b & 63];
  return out;
}

/** Where a browser keeps its respondent id and whether it answered, per link. */
export const scrollTestStoreKey = (token: string) => `doug.scrollTest.${token.slice(0, 16)}`;

/** `n` of `total` as a whole percent; null when nobody answered. */
export function shareOf(n: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((n / total) * 100);
}

/** A dwell in seconds with one decimal under ten seconds, whole seconds past it. */
export function dwellSeconds(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? s.toFixed(1) : String(Math.round(s));
}

/**
 * The results' headline numbers, each only from what people answered: the share who remembered something unprompted,
 * the share who said they saw it, the share who wrote what it offers. Null shares while nobody answered.
 */
export function scrollTestHeadline(summary: ScrollTestSummary) {
  return {
    answers: summary.answers,
    recalled: shareOf(summary.recalled, summary.answers),
    seen: shareOf(summary.seen.yes, summary.answers),
    understood: shareOf(summary.understood, summary.answers),
    medianDwellMs: summary.medianDwellMs,
  };
}

/** Fewer answers than this, and the results say they are too few to read much into. */
export const SCROLL_TEST_FEW_ANSWERS = 5;

/** The words for a maker's error, by the server's code (`scrollTest.errors.*`); `fallback` for anything else. */
export function scrollTestErrorKey(
  code: string | undefined,
  fallback: "failed" | "revokeFailed" | "load",
): `scrollTest.errors.${"offerRequired" | "notMedia" | "tooMany" | typeof fallback}` {
  if (code === "scroll_test.offer_required") return "scrollTest.errors.offerRequired";
  if (code === "scroll_test.not_media") return "scrollTest.errors.notMedia";
  if (code === "scroll_test.too_many") return "scrollTest.errors.tooMany";
  return `scrollTest.errors.${fallback}`;
}
