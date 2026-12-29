import type { WhatsAppFileInput, WhatsAppFileSent } from "@dougbot/client";
import type { OutgoingFile } from "./media-rules";

/**
 * Files on their way from this phone to a WhatsApp conversation (docs/adr/doug-0034-whatsapp-files.md, addendum
 * 2026-11-21): each shows at the bottom of its conversation as WhatsApp's own does, with how much went and an × that
 * cancels it, then turns into the message once the server answers. The list lives outside the screens, so a video
 * keeps going when the person goes back to the list or into another conversation; a failed one stays with Retry.
 */

export type UploadState = "sending" | "failed";

export interface Upload {
  id: string;
  accountId: string;
  chatId: string;
  file: OutgoingFile;
  caption: string;
  replyToId: string | null;
  asDocument: boolean;
  voice: boolean;
  /** 0 to 1 of the bytes sent. */
  sent: number;
  state: UploadState;
  /** The server's refusal, in the person's words, when it failed. */
  error: string | null;
  at: string;
}

/** Sends one file with its progress and cancel: the screen's `useWhatsAppUpload` and the phone's file part. */
export type UploadSend = (
  input: Omit<WhatsAppFileInput, "file"> & { file: OutgoingFile },
  upload: { signal: AbortSignal; onProgress: (sent: number) => void },
) => Promise<WhatsAppFileSent>;

/** Each upload sends a message. Keep one selection in order even when a small photo follows a long video. */
export function orderedUploads(send: UploadSend): UploadSend {
  let tail = Promise.resolve();
  return (input, options) => {
    const job = tail.then(() => {
      if (options.signal.aborted) throw new Error("Canceled");
      return send(input, options);
    });
    // A canceled or failed item leaves the rest of the selection free to go.
    tail = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  };
}

const EMPTY: Upload[] = Object.freeze([]) as unknown as Upload[];
const uploads = new Map<string, Upload>();
const byChat = new Map<string, Map<string, Upload>>();
const controllers = new Map<string, AbortController>();
const sends = new Map<string, UploadSend>();
const listeners = new Set<() => void>();
const chatListeners = new Map<string, Set<() => void>>();
/** Each conversation's list as last read, kept while nothing changes (`useSyncExternalStore` compares by identity). */
const snapshots = new Map<string, Upload[]>();
let made = 0;

const keyOf = (accountId: string, chatId: string) => `${accountId}\0${chatId}`;

function changed(chatKey: string) {
  snapshots.delete(chatKey);
  const scoped = chatListeners.get(chatKey);
  if (scoped) {
    for (const listener of scoped) listener();
  }
  for (const listener of listeners) listener();
}

function putUpload(item: Upload): string {
  const key = keyOf(item.accountId, item.chatId);
  uploads.set(item.id, item);
  let bucket = byChat.get(key);
  if (!bucket) {
    bucket = new Map();
    byChat.set(key, bucket);
  }
  bucket.set(item.id, item);
  return key;
}

function removeUpload(id: string): string | null {
  const existing = uploads.get(id);
  if (!existing) return null;
  uploads.delete(id);
  const key = keyOf(existing.accountId, existing.chatId);
  const bucket = byChat.get(key);
  if (bucket) {
    bucket.delete(id);
    if (bucket.size === 0) byChat.delete(key);
  }
  return key;
}

export function subscribeUploads(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Subscribes to upload changes for one WhatsApp conversation only. */
export function subscribeUploadsIn(accountId: string, chatId: string, listener: () => void) {
  const key = keyOf(accountId, chatId);
  let bucket = chatListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    chatListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0 && chatListeners.get(key) === bucket) {
      chatListeners.delete(key);
    }
  };
}

/** The files on their way into one conversation, the first sent first. */
export function uploadsIn(accountId: string, chatId: string): Upload[] {
  const key = keyOf(accountId, chatId);
  const bucket = byChat.get(key);
  if (!bucket || bucket.size === 0) return EMPTY;
  const kept = snapshots.get(key);
  if (kept) return kept;
  const list = [...bucket.values()];
  snapshots.set(key, list);
  return list;
}

function update(id: string, patch: Partial<Upload>) {
  const now = uploads.get(id);
  if (!now) return;
  const prevKey = keyOf(now.accountId, now.chatId);
  const next = { ...now, ...patch };
  const nextKey = putUpload(next);
  if (prevKey !== nextKey) {
    const prevBucket = byChat.get(prevKey);
    if (prevBucket) {
      prevBucket.delete(id);
      if (prevBucket.size === 0) byChat.delete(prevKey);
    }
    changed(prevKey);
  }
  changed(nextKey);
}

/** Progress comes many times a second: only a step of a percent redraws the bubble. */
const step = (before: number, after: number) => Math.floor(after * 100) !== Math.floor(before * 100);

async function run(id: string, onSent?: (sent: WhatsAppFileSent) => void, onFailed?: (error: unknown) => void) {
  const item = uploads.get(id);
  const send = sends.get(id);
  if (!item || !send) return;
  const controller = new AbortController();
  controllers.set(id, controller);
  if (item.state !== "sending" || item.sent !== 0 || item.error !== null) {
    update(id, { state: "sending", sent: 0, error: null });
  }
  try {
    const sent = await send(
      {
        chatId: item.chatId,
        file: item.file,
        fileName: item.file.name,
        caption: item.caption || undefined,
        voice: item.voice,
        asDocument: item.asDocument,
        replyToId: item.replyToId,
      },
      {
        signal: controller.signal,
        onProgress: (sentShare) => {
          const now = uploads.get(id);
          if (now && step(now.sent, sentShare)) update(id, { sent: sentShare });
        },
      },
    );
    const chatKey = removeUpload(id);
    sends.delete(id);
    if (chatKey !== null) changed(chatKey);
    onSent?.(sent);
  } catch (error) {
    // Canceled: it was already taken off the list.
    if (controller.signal.aborted || !uploads.has(id)) return;
    update(id, { state: "failed", error: null });
    onFailed?.(error);
  } finally {
    controllers.delete(id);
  }
}

/**
 * Starts sending a file into a conversation. `onSent` hears what it went as (a video too large for WhatsApp as a
 * video went as a document); `onFailed` hears why it didn't go, and the bubble stays with Retry.
 */
export function startUpload(
  item: Omit<Upload, "id" | "sent" | "state" | "error" | "at">,
  send: UploadSend,
  handlers: { onSent?: (sent: WhatsAppFileSent) => void; onFailed?: (error: unknown) => void } = {},
): string {
  made += 1;
  const id = `upload-${Date.now()}-${made}`;
  const chatKey = putUpload({ ...item, id, sent: 0, state: "sending", error: null, at: new Date().toISOString() });
  sends.set(id, send);
  changed(chatKey);
  void run(id, handlers.onSent, handlers.onFailed);
  return id;
}

/** Stops a file on its way (the bubble's ×) or drops a failed one: nothing of it reaches the conversation. */
export function cancelUpload(id: string) {
  controllers.get(id)?.abort();
  controllers.delete(id);
  sends.delete(id);
  const chatKey = removeUpload(id);
  if (chatKey !== null) changed(chatKey);
}

/** Sends a failed one again. */
export function retryUpload(
  id: string,
  handlers: { onSent?: (sent: WhatsAppFileSent) => void; onFailed?: (error: unknown) => void } = {},
) {
  if (!uploads.has(id) || controllers.has(id)) return;
  void run(id, handlers.onSent, handlers.onFailed);
}
