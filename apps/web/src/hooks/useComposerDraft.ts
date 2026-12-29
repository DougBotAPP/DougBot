import {
  ATTACHMENT_TTL_MS,
  type ComposerDraft,
  DRAFT_TTL_MS,
  type DraftAttachment,
  type DraftBook,
  readDraftBook,
  withDraft,
  withDraftAttachments,
} from "@dougbot/client/lib/composer-drafts";
import { joinDrafts } from "@dougbot/client/lib/message-length";
import { useCallback, useEffect, useRef, useState } from "react";
import { STORAGE_KEYS, storage } from "@/lib/storage";

export { forgetComposerDrafts, withComposerDraftsSignOut } from "@/lib/composer-draft-signout";

/** How long typing settles before the text is written down (the last change is also written when leaving). */
const SAVE_DELAY_MS = 400;
const EMPTY_BOOK: DraftBook = {};
const MAX_CACHED_BOOKS = 8;

interface CachedBook {
  raw: string | null;
  book: DraftBook;
  earliestExpiry: number;
  parsedAt: number;
}

const bookCache = new Map<string, CachedBook>();
let storageListenerInstalled = false;

const bookKey = (userId: string) => `${STORAGE_KEYS.composerDrafts}.${userId}`;

function ensureStorageInvalidation() {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  const prefix = `${STORAGE_KEYS.composerDrafts}.`;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null) bookCache.clear();
    else if (event.key.startsWith(prefix)) bookCache.delete(event.key);
  });
}

function isEmptyBook(book: DraftBook): boolean {
  for (const _ in book) return false;
  return true;
}

function earliestExpiryOf(book: DraftBook): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const key in book) {
    const item = book[key];
    if (!item) continue;
    if (item.text !== "") {
      const textExpiry = item.at + DRAFT_TTL_MS;
      if (textExpiry < earliest) earliest = textExpiry;
    }
    if (item.attachments) {
      for (const file of item.attachments) {
        const fileExpiry = file.at + ATTACHMENT_TTL_MS;
        if (fileExpiry < earliest) earliest = fileExpiry;
      }
    }
  }
  return earliest;
}

function cacheBook(name: string, entry: CachedBook) {
  if (!bookCache.has(name) && bookCache.size >= MAX_CACHED_BOOKS) {
    const oldest = bookCache.keys().next().value;
    if (oldest !== undefined) bookCache.delete(oldest);
  }
  bookCache.set(name, entry);
}

/**
 * Reads and caches the parsed book keyed by its raw serialized value and earliest TTL expiry.
 * Comparing against the current raw string guarantees immediate invalidation on sign-out,
 * cross-tab updates, or direct storage clears without re-parsing unchanged books.
 */
function readCachedBook(name: string, now: number): { raw: string | null; book: DraftBook } {
  ensureStorageInvalidation();
  const raw = storage.get(name);
  const cached = bookCache.get(name);
  if (cached && cached.raw === raw && now >= cached.parsedAt && now <= cached.earliestExpiry) {
    return { raw, book: cached.book };
  }
  if (!raw) {
    cacheBook(name, { raw: null, book: EMPTY_BOOK, earliestExpiry: Number.POSITIVE_INFINITY, parsedAt: now });
    return { raw: null, book: EMPTY_BOOK };
  }
  const book = readDraftBook(raw, now);
  cacheBook(name, { raw, book, earliestExpiry: earliestExpiryOf(book), parsedAt: now });
  return { raw, book };
}

function persistBook(name: string, prevRaw: string | null, next: DraftBook, now: number) {
  if (isEmptyBook(next)) {
    if (prevRaw !== null) storage.remove(name);
    cacheBook(name, { raw: null, book: EMPTY_BOOK, earliestExpiry: Number.POSITIVE_INFINITY, parsedAt: now });
    return;
  }
  const serialized = JSON.stringify(next);
  if (serialized === prevRaw) return;
  storage.set(name, serialized);
  cacheBook(name, { raw: serialized, book: next, earliestExpiry: earliestExpiryOf(next), parsedAt: now });
}

/** The text this person left unsent in a conversation, from this browser's storage. */
export function readComposerDraft(userId: string, key: string): ComposerDraft | undefined {
  return readCachedBook(bookKey(userId), Date.now()).book[key];
}

/** Writes (or, blank, removes) one entry of this person's book of unsent texts. */
export function writeComposerDraft(userId: string, key: string, text: string) {
  const name = bookKey(userId);
  const now = Date.now();
  const { raw, book } = readCachedBook(name, now);
  const existing = book[key];
  const blank = text.trim() === "";
  if (blank && !existing) return;
  if (existing && (blank ? existing.text === "" : existing.text === text) && raw !== null) return;
  const next = withDraft(book, key, text, now);
  persistBook(name, raw, next, now);
}

/** The files left attached and unsent in a conversation (in the Drive already), for a day. */
export function readDraftAttachments(userId: string, key: string): DraftAttachment[] {
  return readComposerDraft(userId, key)?.attachments ?? [];
}

/** Writes this conversation's unsent files (none: removed, the text stays). */
export function writeDraftAttachments(userId: string, key: string, files: Omit<DraftAttachment, "at">[]) {
  const name = bookKey(userId);
  const now = Date.now();
  const { raw, book } = readCachedBook(name, now);
  const next = withDraftAttachments(book, key, files, now);
  if (next === book) return;
  persistBook(name, raw, next, now);
}

/**
 * A composer's text that survives switching conversations and reloading: it starts from `handed` (text another
 * screen gave it, like ⌘K "Pedir a um agente") or what was left unsent here, and every change is written down
 * shortly after typing settles, at once when the conversation closes or the page goes away. Sending clears it the
 * same way, with the text set to "".
 */
export function useComposerDraft(userId: string, key: string, handed?: string, options: { join?: boolean } = {}) {
  // What the box starts with: the text handed over (after the draft left here, with `join`), or the draft left here.
  const [start] = useState(() =>
    handed === undefined
      ? (readComposerDraft(userId, key)?.text ?? "")
      : options.join
        ? joinDrafts(handed, readComposerDraft(userId, key)?.text ?? "")
        : handed,
  );
  const [text, setText] = useState(start);
  const pending = useRef<string | null>(handed === undefined ? null : start);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (pending.current === null) return;
    writeComposerDraft(userId, key, pending.current);
    pending.current = null;
  }, [userId, key]);

  const set = useCallback(
    (next: string | ((old: string) => string)) => {
      setText((old) => {
        const value = typeof next === "function" ? next(old) : next;
        pending.current = value;
        return value;
      });
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, SAVE_DELAY_MS);
    },
    [flush],
  );

  // Handed text replaces what was left here: written down at once, like any change.
  useEffect(() => {
    if (pending.current !== null) flush();
  }, [flush]);

  useEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [flush]);

  return [text, set] as const;
}
