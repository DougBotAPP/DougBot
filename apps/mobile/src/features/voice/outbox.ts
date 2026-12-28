import { type ArtifactRef, keys, type Message } from "@dougbot/client";
import { upsertMessage } from "@dougbot/client/lib/timeline";
import type { VoiceFix } from "@dougbot/ui/voice-facts";
import type { QueryClient } from "@tanstack/react-query";
import { Directory, File, Paths } from "expo-file-system";
import { authedFetch } from "@/lib/auth";
import { placeKey } from "@/lib/server";
import { serverOf } from "@/lib/server-choice";
import { localVoiceMessage, retryDelayMs, uploadVerdict, voiceFields } from "./logic";

/**
 * Recordings on their way to the server. A recording lands in the app's documents the moment it is sent and stays
 * there, across restarts, until the server took it: no signal only delays it. Its bubble is an optimistic message
 * that the real one replaces by `clientId`.
 */
export interface VoiceSend {
  clientId: string;
  orgId: string;
  channelId: string;
  threadId: string | null;
  replyTo: string | null;
  authorId: string;
  /** File name in the folder (a path would go stale: iOS moves the app's container on updates). */
  file: string;
  durationMs: number;
  peaks: number[];
  language: string | null;
  /** What was typed beside the take: above the player in the same message. */
  text?: string;
  /** Files sent with it, already uploaded. */
  artifacts?: ArtifactRef[];
  /**
   * The voice eraser (ADR 0100, addendum 2026-12-15): the words read back and the facts put right; the corrected words
   * become the message's text, with no second transcription.
   */
  review?: { said: string; fixes: VoiceFix[] };
  createdAt: string;
  /** The server it was recorded on: it goes there, with that server's session, whichever is open (ADR 0154). */
  server?: string;
  /** Why the last try didn't go (an HTTP status or the network's error), kept with the recording to tell it apart. */
  lastError?: string;
  tries?: number;
  /** The server took it: what's left is its own (the words, then the message). */
  accepted?: boolean;
}

export type VoiceRefusal = "limit" | "refused";
/** The server refused a recording for good: why, and what it carried (its typed text goes back to the field). */
export type OnVoiceRefused = (reason: VoiceRefusal, item: VoiceSend) => void;

const folder = () => new Directory(Paths.document, "voice-outbox");
const index = () => new File(folder(), "index.json");
let queue: VoiceSend[] | null = null;
let loadPromise: Promise<VoiceSend[]> | null = null;
let writeRunning = false;
let writeDirty = false;
let writeDone: Promise<void> = Promise.resolve();
const pendingMoves = new Map<string, Promise<void>>();
let attempts = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
/** The cache the bubbles live in, once a flush ran (a failed try redraws its bubble there). */
let bubbles: QueryClient | null = null;
/** A flush asked for while one runs (a new recording): run once more when it ends, so nothing waits for the timer. */
let again = false;

/** Loads the persisted voice queue asynchronously, coalescing concurrent callers and merging in-flight items. */
async function readAsync(): Promise<VoiceSend[]> {
  if (queue !== null && !loadPromise) return queue;
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const f = index();
        if (!f.exists) {
          if (queue === null) queue = [];
          return queue;
        }
        const raw = await f.text();
        const disk = JSON.parse(raw) as VoiceSend[];
        if (queue === null) {
          queue = disk;
        } else if (disk.length > 0) {
          const ids = new Set(queue.map((q) => q.clientId));
          queue = [...disk.filter((q) => !ids.has(q.clientId)), ...queue];
        }
      } catch {
        if (queue === null) queue = [];
      } finally {
        loadPromise = null;
      }
      return queue ?? [];
    })();
  }
  return loadPromise;
}

/** Schedules an async coalesced write of `index.json`, waiting for any cold-start read so nothing is clobbered. */
function write() {
  writeDirty = true;
  if (writeRunning) return;
  writeRunning = true;
  writeDone = (async () => {
    try {
      while (writeDirty) {
        writeDirty = false;
        if (loadPromise) await loadPromise;
        try {
          const dir = folder();
          if (!dir.exists) dir.create({ intermediates: true });
          await index().write(JSON.stringify(queue ?? []));
        } catch {
          // Not kept across a restart; it still goes while the app stays open.
        }
      }
    } finally {
      writeRunning = false;
    }
  })();
}

/** Groups queued voice recordings into per-conversation lanes in O(N) while preserving FIFO order in each lane. */
export function buildVoiceLanes(items: readonly VoiceSend[]): Map<string, VoiceSend[]> {
  const lanes = new Map<string, VoiceSend[]>();
  for (const item of items) {
    const lane = laneOf(item);
    let list = lanes.get(lane);
    if (!list) {
      list = [];
      lanes.set(lane, list);
    }
    list.push(item);
  }
  return lanes;
}

const listKeys = (item: Pick<VoiceSend, "orgId" | "channelId" | "threadId">) => [
  keys.messages(item.orgId, item.channelId),
  ...(item.threadId ? [keys.thread(item.orgId, item.channelId, item.threadId)] : []),
];

export function showBubble(qc: QueryClient, item: VoiceSend) {
  const local = localVoiceMessage(item);
  for (const key of listKeys(item)) {
    qc.setQueryData<Message[]>(key, (list) => (list ? upsertMessage(list, local) : list));
  }
}

export function removeBubble(qc: QueryClient, item: Pick<VoiceSend, "orgId" | "channelId" | "threadId" | "clientId">) {
  for (const key of listKeys(item)) {
    qc.setQueryData<Message[]>(key, (list) => list?.filter((m) => !(m.local && m.clientId === item.clientId)));
  }
}

/** Keeps why a try failed with the recording, and how many tries it took so far; its bubble says so. */
function note(item: VoiceSend, why: string) {
  const current = queue ?? [];
  let updated: VoiceSend | undefined;
  queue = current.map((q) => {
    if (q.clientId !== item.clientId) return q;
    updated = { ...q, lastError: why.slice(0, 200), tries: (q.tries ?? 0) + 1 };
    return updated;
  });
  write();
  if (updated && bubbles) showBubble(bubbles, updated);
}

function forget(item: VoiceSend) {
  queue = (queue ?? []).filter((q) => q.clientId !== item.clientId);
  write();
  try {
    const f = new File(folder(), item.file);
    if (f.exists) f.delete();
  } catch {}
}

async function upload(item: VoiceSend) {
  const moving = pendingMoves.get(item.clientId);
  if (moving) await moving;
  const form = new FormData();
  // The app's fetch is Expo's, whose FormData takes a part that has `bytes()` (its filename and type from `name` and
  // `type`) and refuses React Native's `{ uri }` part: with one, every upload threw "Unsupported FormDataPart
  // implementation" and the recording waited on "Enviando…" for good.
  const recording = new File(folder(), item.file);
  form.append("file", {
    name: "voice.m4a",
    type: "audio/mp4",
    bytes: () => recording.bytes(),
  } as unknown as Blob);
  for (const [name, value] of voiceFields(item)) form.append(name, value);
  // The place it was recorded on (a server, or one of its accounts: ADR 0183): it goes out as that account.
  const place = item.server ?? placeKey();
  const res = await authedFetch(
    `${serverOf(place)}/api/app/organizations/${item.orgId}/channels/${item.channelId}/voice`,
    { method: "POST", body: form },
    place,
  );
  if (res.status >= 400 && res.status < 500) {
    const body = (await res.json().catch(() => null)) as { code?: string } | null;
    if (body?.code === "voice_limit" || body?.code === "voice.limit") return "limit" as const;
  }
  const verdict = uploadVerdict(res.status);
  if (verdict === "retry") note(item, `HTTP ${res.status}`);
  return verdict;
}

/**
 * The words of a finished take, read before it goes (the voice eraser, ADR 0100's addendum of 2026-12-15): the
 * server's dictation, which stores and posts nothing. Rejected when it couldn't read them.
 */
export async function dictateRecording(
  uri: string,
  input: { orgId: string; channelId: string; durationMs: number; language: string | null },
): Promise<string> {
  const form = new FormData();
  const recording = new File(uri);
  // Expo's FormData takes a part with `bytes()`, as `upload` sends it.
  form.append("file", { name: "voice.m4a", type: "audio/mp4", bytes: () => recording.bytes() } as unknown as Blob);
  form.append("durationMs", String(Math.max(1, Math.round(input.durationMs))));
  if (input.language) form.append("language", input.language);
  const place = placeKey();
  const res = await authedFetch(
    `${serverOf(place)}/api/app/organizations/${input.orgId}/channels/${input.channelId}/voice/dictate`,
    { method: "POST", body: form },
    place,
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { text?: unknown };
  return typeof body.text === "string" ? body.text : "";
}

/** Where an item's order matters: its conversation on its server (two conversations never wait on each other). */
const laneOf = (item: VoiceSend) => `${item.server ?? ""}|${item.orgId}|${item.channelId}|${item.threadId ?? ""}`;

/**
 * Sends what waits. Each conversation on each server is its own lane, sent oldest first and side by side with the
 * others: one that can't go now holds back only the ones after it in its lane, which must keep their order. (A
 * recording for a server out of reach, such as a team's own one behind a private network, used to hold back every
 * recording queued after it on every server, the network's timeout included: they all sat on "Enviando…".)
 */
export async function flushVoice(qc: QueryClient, onRefused: OnVoiceRefused) {
  // Fast path: once loaded, an empty queue does zero work on foreground resumes or reconnects.
  if (queue !== null && queue.length === 0 && !loadPromise) return;
  if (flushing) {
    again = true;
    return;
  }
  flushing = true;
  again = false;
  bubbles = qc;
  if (timer) clearTimeout(timer);
  timer = null;
  let held = false;
  try {
    const items = await readAsync();
    if (items.length === 0) return;
    const lanes = buildVoiceLanes(items);
    await Promise.all(
      [...lanes.values()].map(async (laneItems) => {
        for (const item of laneItems) {
          const verdict = await upload(item).catch((error: unknown) => {
            note(item, error instanceof Error ? error.message : String(error));
            return "retry" as const;
          });
          if (verdict === "retry") {
            held = true;
            return;
          }
          forget(item);
          if (verdict === "done") {
            showBubble(qc, { ...item, accepted: true, lastError: undefined, tries: 0 });
            continue;
          }
          removeBubble(qc, item);
          onRefused(verdict === "limit" ? "limit" : "refused", item);
        }
      }),
    );
  } finally {
    flushing = false;
  }
  if (again) {
    void flushVoice(qc, onRefused);
    return;
  }
  if (held) {
    timer = setTimeout(() => void flushVoice(qc, onRefused), retryDelayMs(attempts));
    attempts++;
  } else {
    attempts = 0;
  }
}

/** "Tentar de novo" on a voice note that didn't go: back to "Enviando…" and tried now, not at the next timer. */
export function retryVoice(qc: QueryClient, clientId: string | null | undefined, onRefused: OnVoiceRefused) {
  if (!clientId) return;
  void readAsync().then((current) => {
    let item: VoiceSend | undefined;
    queue = current.map((q) => {
      if (q.clientId !== clientId) return q;
      item = { ...q, tries: 0 };
      return item;
    });
    write();
    if (item) showBubble(qc, item);
    attempts = 0;
    void flushVoice(qc, onRefused);
  });
}

/** Takes a finished recording: moved to the app's documents and queued. */
export function queueVoice(
  qc: QueryClient,
  uri: string,
  item: Omit<VoiceSend, "file" | "createdAt">,
  onRefused: OnVoiceRefused,
) {
  const dir = folder();
  if (!dir.exists) dir.create({ intermediates: true });
  const file = `${item.clientId}.m4a`;
  const moving = Promise.resolve(new File(uri).move(new File(dir, file))).finally(() => {
    if (pendingMoves.get(item.clientId) === moving) pendingMoves.delete(item.clientId);
  });
  pendingMoves.set(item.clientId, moving);
  const full: VoiceSend = { ...item, file, createdAt: new Date().toISOString(), server: placeKey() };
  queue = queue ? [...queue, full] : [full];
  write();
  showBubble(qc, full);
  void flushVoice(qc, onRefused);
}

/** What was still waiting when the app last closed: its bubbles back in the lists. */
export async function restoreVoice(qc: QueryClient, orgId: string): Promise<void> {
  const items = await readAsync();
  for (const item of items) if (item.orgId === orgId) showBubble(qc, item);
}

/** Waits for any queued async disk writes to settle (used by tests). */
export function flushVoiceDiskWrites(): Promise<void> {
  return writeDone;
}
