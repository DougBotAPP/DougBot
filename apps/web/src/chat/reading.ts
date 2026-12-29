import type { Message } from "@dougbot/client";
import { NEAR_BOTTOM_PX } from "@dougbot/client/lib/chat";
import { firstUnreadRow } from "@dougbot/client/lib/chat-look";
import type { timelineIndex } from "./run-slots";

/** An empty cached page can still gain an unread line when the request finishes. */
export function openingLine(
  index: ReturnType<typeof timelineIndex>,
  at: string | null | undefined,
  me: string,
  fetching: boolean,
) {
  const line = firstUnreadRow(index.items, at, me);
  return { line, done: !!line || !fetching };
}

/** An upward gesture interrupts even a glide. Only a downward gesture can restore a released pin. */
export function scrollAction(
  previous: number | null,
  top: number,
  gap: number,
  pinned: boolean,
  gesture: boolean,
  up: boolean,
  gliding: boolean,
) {
  if (up && previous !== null && top < previous) return "release";
  if (gap >= NEAR_BOTTOM_PX) return gesture && !gliding ? "release" : "keep";
  return pinned || (gesture && previous !== null && top > previous) ? "pin" : "keep";
}

/** An agent's live row and saved answer share one landing. A teammate's post has its own. */
export function readId(m: Pick<Message, "local" | "author" | "id">, replyRun: string | null, me: string) {
  if (m.local) return;
  if (m.author.type === "agent") return replyRun ?? m.id;
  if (m.author.type === "person" && m.author.id !== me) return m.id;
}

/**
 * Long answers open at their start.
 *
 * While the person follows the bottom of the conversation, a new agent answer
 * (or a streamed one growing) that is taller than the list lands with its
 * first line at the top, a little air above it, instead of showing only its
 * last paragraph. Short answers keep sticking to the bottom.
 */

/** Air above the first line of a long answer. */
export const READING_TOP_PAD = 12;

export interface ReadingGeometry {
  /** The list's current scroll position, visible height and content height. */
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  /** The answer's top, in the list's content coordinates (0 = top of the content). */
  rowTop: number;
  rowHeight: number;
}

/**
 * Where to scroll for the newest answer: `held` when it is taller than the
 * list (its start at the top, the rest below the fold), else the bottom.
 * Never past the bottom nor above the top.
 */
export function readingLanding(g: ReadingGeometry, pad = READING_TOP_PAD): { top: number; held: boolean } {
  const bottom = Math.max(0, g.scrollHeight - g.clientHeight);
  if (g.rowHeight + pad <= g.clientHeight) return { top: bottom, held: false };
  const start = Math.max(0, Math.min(bottom, g.rowTop - pad));
  return start < bottom ? { top: start, held: true } : { top: bottom, held: false };
}

/**
 * How far past one screen a conversation may run after the person's own last message and still open with that message
 * in view: a third of a screen, so the newest rows stay mostly on it too. Further than that, what came after it is the
 * news, and the list opens at its end.
 */
export const OWN_REACH = 1 / 3;

/**
 * Opening a conversation at its end: where to land so the person's own last message (its "Você" line) is not cut at
 * the top when what others said after it runs a little past one screen (a group's answers, their covers, a card).
 * `ownTop` is that message's top in content coordinates. Null when the end already shows it, or when it is too far up.
 */
export function ownLanding(
  g: { clientHeight: number; scrollHeight: number; ownTop: number },
  pad = READING_TOP_PAD,
): number | null {
  const bottom = Math.max(0, g.scrollHeight - g.clientHeight);
  const start = Math.max(0, g.ownTop - pad);
  if (start >= bottom) return null;
  return bottom - start <= g.clientHeight * OWN_REACH ? start : null;
}
