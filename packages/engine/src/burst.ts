import { type PubSub, typingTopic } from "@dougbot/adapters";
import { and, type Database, eq, gte, isNull, schema, sql } from "@dougbot/db";
import type { Message } from "./messages";
import { suppliedTextTask } from "./tool-loading";

const { messages } = schema;

/** However long a person keeps writing, a run started on their message waits at most this many quiet windows. */
export const BURST_MAX_WINDOWS = 4;

/** Safety margin above the local clock so app/DB clock skew never skips an open burst window. */
export const CLOCK_SKEW_MARGIN_MS = 2_000;

/**
 * Without a sign of more coming (a `user.typing` from the person here, or another message of theirs), the wait ends
 * this long after their message instead of the whole window: long enough for the typing frame the apps send the
 * moment a new message starts to arrive, so "oi" then "preciso de uma coisa" is still read as one (ADR 0112), and
 * short enough that one message alone starts its answer at once. What comes later still reaches the run (its inbox).
 */
export const TYPING_GRACE_MS = 500;
// People often omit the final question mark in chat. Keep the pause for trailing joiners,
// e.g. "qual o prazo para a entrega do" or "what do you think about".
const questionStart =
  /^(?:qual|quais|quem|como|onde|quando|quant[oa]s?|por que|o que|what|which|who|why|when|where|how)\s/iu;
// A punctuated imperative can be just three words ("Rode os testes.").
// Leave prompts for a second message ("Confira o seguinte.") the whole window.
const commandStart =
  /^(?:rode|execute|teste|revise|compare|corrija|atualize|leia|resuma|traduza|verifique|confira|consulte|calcule|liste|run|test|review|fix|update|read|summarize|translate|check|calculate|list)\s/iu;
const openEnding =
  /\s(?:[ao]s?|um|uma|[dn][ao]s?|para|pra|com|de|e|ou|mas|que|se|por|sobre|and|or|but|the|of|to|for|in|with|on|about|if|is|are)$/iu;

/** A complete request can start as soon as context is ready. A follow-up already in the
 * inbox or a typing/recording frame heard during preparation still gets the full window. */
export function typingGraceMs({ body, meta }: Pick<Message, "body" | "meta">): number {
  if (
    meta?.artifacts ||
    meta?.voice ||
    meta?.media ||
    meta?.via ||
    meta?.liveRef ||
    meta?.page ||
    meta?.googleFile ||
    meta?.screen
  )
    return TYPING_GRACE_MS;
  const text = body.trim().replace(/^@\S+\s+/, "");
  // A complete quoted or fenced passage closes a text request even when
  // its last punctuation is inside the quote. waitQuiet still checks typing.
  if (/["”»`]$/.test(text) && suppliedTextTask(body)) return 0;
  const question = text.search(/[?？](?:\s|$)/);
  if (text.endsWith("...")) return TYPING_GRACE_MS;
  if (question >= 0) {
    const head = text.slice(0, question).trim();
    // “Qual o prazo?” is complete. A greeting, a trailing preposition or the start of another thought still waits.
    const short = question === text.length - 1 && questionStart.test(head) && !openEnding.test(head);
    return /[?？.!]$/u.test(text) && (short || head.split(/\s+/, 4).length >= 4) ? 0 : TYPING_GRACE_MS;
  }
  const words = text.split(/\s+/, 6).length;
  if (words >= 6 && /[.!]$/u.test(text)) return 0;
  if (words >= 3 && commandStart.test(text) && /[\p{L}\p{N}][.!]$/u.test(text)) {
    const command = text.slice(0, -1);
    if (!openEnding.test(command) && !/\s(?:seguintes?|abaixo|following|below|this|these)$/iu.test(command)) return 0;
  }
  return words >= 5 && questionStart.test(text) && /[\p{L}\p{N}]$/u.test(text) && !openEnding.test(text)
    ? 0
    : TYPING_GRACE_MS;
}

type TypingWhere = { channelId: string; threadId: string | null; userId: string };

/** When each person last typed in each conversation, as this process heard it (`user.typing` on `typingTopic`). */
export interface TypingLog {
  /** The last typing frame's time on this process's clock, or null when none was heard. */
  lastTyped(where: TypingWhere): number | null;
}

const typingKey = (w: TypingWhere) => `${w.channelId}:${w.threadId ?? ""}:${w.userId}`;
const TYPING_KEEP_MS = 60_000;
const logs = new WeakMap<PubSub, TypingLog>();

/**
 * The typing log of a pub/sub, listening from the first call on: called when the handlers are made, so a frame sent
 * while a run reads its context (before its wait starts) still counts.
 */
export function typingLogFor(pubsub: PubSub): TypingLog {
  const known = logs.get(pubsub);
  if (known) return known;
  const last = new Map<string, number>();
  pubsub.subscribe(typingTopic, (e) => {
    if (e.type !== "user.typing" || typeof e.channelId !== "string" || typeof e.userId !== "string") return;
    const now = Date.now();
    if (last.size > 10_000) for (const [k, at] of last) if (at < now - TYPING_KEEP_MS) last.delete(k);
    const threadId = typeof e.threadId === "string" ? e.threadId : null;
    last.set(typingKey({ channelId: e.channelId, threadId, userId: e.userId }), now);
  });
  const log: TypingLog = { lastTyped: (w) => last.get(typingKey(w)) ?? null };
  logs.set(pubsub, log);
  return log;
}

/**
 * Whether a message's author can send typing frames: one posted from the web, desktop or phone apps, not through a
 * connected AI app (`meta.via`, ADR 0119), whose next message comes with no typing first.
 */
export const typesInApp = (m: Pick<Message, "meta">) => !m.meta?.via;

/**
 * People split one request over a few messages ("oi" / "preciso de uma coisa" / "olha o relatório de ontem"):
 * before its first model call, a run started on a person's message waits until that person has been quiet for
 * `quietMs` in the conversation (capped at `BURST_MAX_WINDOWS` windows from the trigger), so the messages that
 * joined its inbox meanwhile are read with the first one (ADR 0112). Measured from the messages' own times: a
 * run that starts late (a busy worker, the router's own wait) waits only what is left, usually nothing.
 */
export async function waitForBurst(
  db: Database,
  trigger: Pick<Message, "orgId" | "channelId" | "threadId" | "authorUserId" | "createdAt" | "meta" | "body">,
  quietMs: number,
  signal?: AbortSignal,
  /** With it, the wait ends after `typingGraceMs` when the person hasn't typed since their message (`typingLogFor`). */
  typing?: TypingLog,
  /** Called once right before the first real sleep (never when the window is already over). */
  onSleep?: () => void,
): Promise<void> {
  const author = trigger.authorUserId;
  if (!author || quietMs <= 0) return;
  const where = { channelId: trigger.channelId, threadId: trigger.threadId ?? null, userId: author };
  const typed =
    typing && typesInApp(trigger)
      ? (offset: number) =>
          (typing.lastTyped(where) ?? Number.NEGATIVE_INFINITY) + offset >= trigger.createdAt.getTime()
      : null;
  await waitQuiet(db, { ...trigger, authorUserId: author }, quietMs, signal, typed, typingGraceMs(trigger), onSleep);
}

async function waitQuiet(
  db: Database,
  trigger: Pick<Message, "orgId" | "channelId" | "threadId" | "createdAt"> & { authorUserId: string },
  quietMs: number,
  signal: AbortSignal | undefined,
  /** Whether the person typed after their message, given the database clock minus this process's. */
  typed: ((offset: number) => boolean) | null,
  graceMs: number,
  onSleep?: () => void,
): Promise<void> {
  const author = trigger.authorUserId;
  const from = trigger.createdAt.getTime();
  // Once the hard cap plus a clock-skew margin has already elapsed, no burst window can remain open.
  if (Date.now() - from >= quietMs * BURST_MAX_WINDOWS + CLOCK_SKEW_MARGIN_MS) return;
  // Parar or a shutdown drain ends the wait at once: the run frees its slot instead of sitting out the window.
  const aborted = signal
    ? new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
    : null;
  const cap = from + quietMs * BURST_MAX_WINDOWS;
  let notifiedSleep = false;
  for (;;) {
    if (signal?.aborted) return;
    // Message times come from the database's clock: the wait is measured on it too, never the app's.
    const [row] = await db
      .select({
        latest: sql<number>`extract(epoch from max(${messages.createdAt})) * 1000`.mapWith(Number),
        now: sql<number>`extract(epoch from clock_timestamp()) * 1000`.mapWith(Number),
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, trigger.orgId),
          eq(messages.channelId, trigger.channelId),
          trigger.threadId ? eq(messages.threadId, trigger.threadId) : isNull(messages.threadId),
          eq(messages.authorUserId, author),
          isNull(messages.deletedAt),
          gte(messages.createdAt, trigger.createdAt),
        ),
      );
    if (!row) return;
    const last = Math.max(from, row.latest || 0);
    // Nothing more on its way (no typing, no second message): only the grace, not the whole window.
    const quiet = typed && !typed(row.now - Date.now()) && last - from < 1;
    const wait = Math.min(quiet ? from + Math.min(graceMs, quietMs) : last + quietMs, cap) - row.now;
    if (wait <= 0) return;
    if (!notifiedSleep) {
      notifiedSleep = true;
      onSleep?.();
    }
    const nap = Bun.sleep(Math.min(wait, quietMs));
    await (aborted ? Promise.race([nap, aborted]) : nap);
  }
}
