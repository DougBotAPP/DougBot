import { isChronoOrdered } from "./message-order";

/**
 * The clip that goes back in time: a tap on the composer's "+" attaches as always; holding it opens what this
 * conversation already has (photos, videos, texts, documents and earlier messages), newest first, and sliding the
 * finger up goes further back. Letting go on an item brings it into the message being written: a file as an
 * attachment that is already on the server (nothing is uploaded again), a message's words added to the draft, never
 * in its place. Shared by the web and the phone; the rules here are numbers and pure functions.
 */

/** What an earlier item of the conversation is. */
export type RecallKind = "photo" | "video" | "text" | "document" | "message";

/** A file of this conversation, as the apps attach it: already uploaded. */
export interface RecallFileRef {
  id: string;
  version: number;
  title: string;
}

export interface RecallItem {
  key: string;
  kind: RecallKind;
  /** What the row shows: a file's name, the start of a message. */
  label: string;
  /** When it came (ISO), the newest first. */
  at: string;
  /** A file: attached as it is. */
  file?: RecallFileRef;
  /** A message: its words, added to the draft. */
  text?: string;
  /** Who wrote the message, when known. */
  author?: string;
}

/** How long the "+" is held before the conversation's past opens (a shorter press is the usual tap). */
export const RECALL_HOLD_MS = 380;
/** How far the finger moves up for each step back in time. */
export const RECALL_STEP_PX = 36;
/** Up to here the finger still rests: nothing is chosen yet. */
export const RECALL_REST_PX = 12;
/** Down past here, the hold is called off. */
export const RECALL_CANCEL_PX = 28;
/** At most this many items, newest first. */
export const RECALL_MAX = 30;
/** A message's words shown in its row. */
export const RECALL_LABEL_CHARS = 90;

const PHOTO = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i;
const TEXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|log|rtf)$/i;

/** A file's kind, by its type when known, else by its name. */
export function recallKindOfFile(name: string, contentType?: string | null): Exclude<RecallKind, "message"> {
  const type = (contentType ?? "").toLowerCase();
  if (type.startsWith("image/") || PHOTO.test(name)) return "photo";
  if (type.startsWith("video/") || VIDEO.test(name)) return "video";
  if (type.startsWith("text/") || type === "application/json" || TEXT.test(name)) return "text";
  return "document";
}

/** A message's words on one line, cut for its row. */
export function recallLabel(text: string, max = RECALL_LABEL_CHARS): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export interface RecallFileSource {
  id: string;
  version: number;
  title: string;
  kind?: string;
  createdAt: string;
  updatedAt?: string;
  contentType?: string | null;
}

export interface RecallMessageLike {
  id: string;
  body: string;
  createdAt: string;
  /** Still on its way (or failed): not something to bring back. */
  local?: unknown;
}

export interface RecallMessageSource extends RecallMessageLike {
  author?: string;
}

const compareRecall = (a: { at: string; key: string }, b: { at: string; key: string }) =>
  a.at === b.at ? a.key.localeCompare(b.key) : a.at < b.at ? 1 : -1;

const compareMessagesNewestFirst = (a: RecallMessageLike, b: RecallMessageLike) =>
  a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? 1 : -1;

/**
 * The conversation's past, newest first: its files (only `file` artifacts: pictures, clips, documents) and its
 * messages with words. A message that is only an attachment has nothing to add; the same words twice keep the newest.
 */
export function recallItems<M extends RecallMessageLike = RecallMessageSource>({
  files = [],
  messages = [],
  authorOf,
  limit = RECALL_MAX,
}: {
  files?: readonly RecallFileSource[];
  messages?: readonly M[];
  /** Resolves a message's author name only for the messages selected into the result. */
  authorOf?: (message: M) => string | undefined;
  limit?: number;
}): RecallItem[] {
  const cap = Math.max(0, limit);
  if (cap === 0) return [];

  const items: RecallItem[] = [];
  const seenFiles = new Set<string>();
  for (const f of files) {
    if ((f.kind && f.kind !== "file") || seenFiles.has(f.id)) continue;
    seenFiles.add(f.id);
    items.push({
      key: `file:${f.id}`,
      kind: recallKindOfFile(f.title, f.contentType),
      label: f.title,
      at: f.createdAt,
      file: { id: f.id, version: f.version, title: f.title },
    });
  }

  if (messages.length > 0) {
    // Verify whether non-local messages are ordered by `createdAt` (ascending or descending) so we can walk
    // newest-first and stop after collecting `cap` unique messages instead of normalizing and sorting all N.
    let isAsc = true;
    let isDesc = false;
    if (!isChronoOrdered(messages)) {
      isDesc = true;
      let prevAt = "";
      let hasPrev = false;
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i] as M;
        if (m.local || typeof m.body !== "string") continue;
        const at = m.createdAt;
        if (hasPrev) {
          if (isAsc && at < prevAt) isAsc = false;
          if (isDesc && at > prevAt) isDesc = false;
          if (!isAsc && !isDesc) break;
        } else {
          hasPrev = true;
        }
        prevAt = at;
      }
    }

    const seenWords = new Set<string>();
    let msgCount = 0;

    const addMessage = (m: M) => {
      const text = m.body.trim();
      if (!text) return;
      const singleLine = text.replace(/\s+/g, " ");
      const words = singleLine.toLowerCase();
      if (seenWords.has(words)) return;
      seenWords.add(words);
      const label =
        singleLine.length > RECALL_LABEL_CHARS
          ? `${singleLine.slice(0, RECALL_LABEL_CHARS - 1).trimEnd()}…`
          : singleLine;
      const author = authorOf ? authorOf(m) : (m as RecallMessageSource).author;
      items.push({
        key: `message:${m.id}`,
        kind: "message",
        label,
        at: m.createdAt,
        text,
        ...(author ? { author } : {}),
      });
      msgCount++;
    };

    if (isAsc || isDesc) {
      const step = isAsc ? -1 : 1;
      let i = isAsc ? messages.length - 1 : 0;
      const inBounds = (idx: number) => (isAsc ? idx >= 0 : idx < messages.length);
      const tieGroup: M[] = [];
      while (inBounds(i) && msgCount < cap) {
        const m = messages[i] as M;
        i += step;
        if (m.local || typeof m.body !== "string") continue;
        // Equal-timestamp ties are processed in ascending `id` order to match `compareRecall` deterministically.
        let j = i;
        let hasTie = false;
        while (inBounds(j)) {
          const next = messages[j] as M;
          if (next.local || typeof next.body !== "string") {
            j += step;
            continue;
          }
          if (next.createdAt === m.createdAt) hasTie = true;
          break;
        }
        if (!hasTie) {
          addMessage(m);
        } else {
          tieGroup.length = 0;
          tieGroup.push(m);
          while (inBounds(i)) {
            const next = messages[i] as M;
            if (next.local || typeof next.body !== "string") {
              i += step;
              continue;
            }
            if (next.createdAt !== m.createdAt) break;
            tieGroup.push(next);
            i += step;
          }
          tieGroup.sort((a, b) => a.id.localeCompare(b.id));
          for (let k = 0; k < tieGroup.length && msgCount < cap; k++) {
            addMessage(tieGroup[k] as M);
          }
        }
      }
    } else {
      // Unsorted fallback: sort references newest-first before running any regex or object allocations.
      const valid: M[] = [];
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i] as M;
        if (!m.local && typeof m.body === "string") valid.push(m);
      }
      valid.sort(compareMessagesNewestFirst);
      for (let i = 0; i < valid.length && msgCount < cap; i++) {
        addMessage(valid[i] as M);
      }
    }
  }

  return items.sort(compareRecall).slice(0, cap);
}

/**
 * Which item the finger is on while holding: the further up from where the hold began, the older. `null` while it
 * still rests (nothing chosen) and `"cancel"` once it went down past `RECALL_CANCEL_PX`.
 */
export function recallIndexAt(
  start: { y: number },
  now: { y: number },
  count: number,
  step = RECALL_STEP_PX,
): number | null | "cancel" {
  const up = start.y - now.y;
  if (-up > RECALL_CANCEL_PX) return "cancel";
  if (count <= 0 || up < RECALL_REST_PX) return null;
  return Math.min(count - 1, Math.floor((up - RECALL_REST_PX) / step));
}

/** What the arrow keys do in the open list: up goes back in time (older), down comes forward. */
export function recallStep(index: number | null, key: string, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowUp") return index === null ? 0 : Math.min(count - 1, index + 1);
  if (key === "ArrowDown") return index === null || index <= 0 ? 0 : index - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return index;
}

/** A message brought back joins the draft after what is already there, never in its place. */
export function draftWithRecalled(draft: string, recalled: string): string {
  const now = draft.replace(/\s+$/, "");
  return now ? `${now}\n\n${recalled}` : recalled;
}
