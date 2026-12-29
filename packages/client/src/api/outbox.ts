import { hashKey, type QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { withLocalCopies } from "../lib/message-order";
import type { ConnectionStatus } from "../realtime/connection";
import { keys, ME_HASH } from "./keys";
import type { Me, Message } from "./types";

interface Waiting {
  orgId: string;
  message: Message;
}

/** Where the outbox is kept between loads: the tab's session storage on the web, a file on the phone. Never throws. */
export interface OutboxStorage {
  read(): string | null;
  write(value: string): void;
}

const waiting = new Map<string, Waiting>();
let active: { client: QueryClient; store: OutboxStorage } | undefined;
const listeners = new Set<() => void>();

function publish() {
  active?.store.write(JSON.stringify([...waiting.values()]));
  for (const l of listeners) l();
}

/**
 * My messages that wait for the connection (`sendWaits`): "sai quando a conexão voltar" instead of "Não enviada".
 * One outbox for the whole app, each message its local copy as it was sent, so they go out again from whatever
 * screen is open (`flushOutbox`), with the same `clientId`, which the server writes once.
 */
export const outbox = {
  /** My message (its local copy) waits, in `orgId`. */
  add(orgId: string, message: Message) {
    if (!message.clientId || outbox.has(message.clientId)) return;
    waiting.set(message.clientId, { orgId, message: { ...message, local: "failed" } });
    publish();
  },
  remove(clientId: string) {
    if (waiting.delete(clientId)) publish();
  },
  has: (clientId: string | null | undefined) => !!clientId && waiting.has(clientId),
  belongsTo: (client: QueryClient) => !active || active.client === client,
  /** A send in flight may have outlived its account or been replaced by a retry. */
  includes: (message: Message) => waiting.get(message.clientId ?? "")?.message === message,
  of: (orgId: string) => [...waiting.values()].filter((w) => w.orgId === orgId).map((w) => w.message),
  get size() {
    return waiting.size;
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /**
   * Keeps the outbox in `store` from now on, with what waited there before (a reload, the app's restart). Mine
   * alone: it empties when the signed-in person leaves `qc` (sign-out, another sign-in, a 401). Returns the stop.
   */
  keep(qc: QueryClient, store: OutboxStorage) {
    // A server switch detaches the old queue without erasing its file.
    if (active) waiting.clear();
    const session = { client: qc, store };
    active = session;
    let saved: unknown;
    try {
      saved = JSON.parse(store.read() ?? "[]");
    } catch {
      saved = [];
    }
    // Only what `flushOutbox` can send: one it can't read would stop every message behind it, and a file saved by
    // another version of the app may hold anything.
    for (const entry of Array.isArray(saved) ? saved : []) {
      const { orgId, message: m } = (entry ?? {}) as Partial<Waiting>;
      if (
        typeof orgId !== "string" ||
        !orgId ||
        typeof m?.clientId !== "string" ||
        !m.clientId ||
        typeof m.channelId !== "string" ||
        !m.channelId ||
        typeof m.body !== "string" ||
        typeof m.author?.id !== "string" ||
        !m.author.id ||
        waiting.has(m.clientId)
      )
        continue;
      // A sendable entry from an older app may be missing its local row fields.
      const id = typeof m.id === "string" && m.id ? m.id : `local-${m.clientId}`;
      const createdAt =
        typeof m.createdAt === "string" && Number.isFinite(Date.parse(m.createdAt))
          ? m.createdAt
          : new Date().toISOString();
      waiting.set(m.clientId, { orgId, message: { ...m, id, createdAt, local: "failed" } });
    }
    publish();
    const off = qc.getQueryCache().subscribe((event) => {
      if (active === session && event.type === "removed" && event.query.queryHash === ME_HASH) {
        waiting.clear();
        publish();
      }
    });
    return () => {
      off();
      if (active !== session) return;
      active = undefined;
      waiting.clear();
      publish();
    };
  },
  /** Puts what waits back in its conversation's list when that list is there (restored from the device's snapshot). */
  show(qc: QueryClient) {
    if (!waiting.size || !outbox.belongsTo(qc)) return;
    const me = qc.getQueryData<Me | null>(keys.me)?.user.id;
    const groups = new Map<string, { key: ReturnType<typeof keys.messages>; locals: Message[] }>();
    for (const { orgId, message } of waiting.values()) {
      if (me && message.author.id !== me) continue;
      const key = keys.messages(orgId, message.channelId);
      const hash = hashKey(key);
      const group = groups.get(hash);
      if (group) group.locals.push(message);
      else groups.set(hash, { key, locals: [message] });
    }
    for (const { key, locals } of groups.values()) {
      qc.setQueryData<Message[]>(key, (list) => {
        if (!list) return;
        const next = withLocalCopies(list, locals, () => true, locals);
        if (next !== list) return next;
      });
    }
  },
};

/** This message (its `clientId`) waits for the connection. */
export function useWaiting(clientId: string | null | undefined) {
  return useSyncExternalStore(
    outbox.subscribe,
    () => outbox.has(clientId),
    () => false,
  );
}

/** Between tries while the connection stays open and only the proxy in front of the server answers. */
export const OUTBOX_RETRY_MS = 10_000;

/**
 * Runs `send` (true while something still waits) each time the connection opens, and again every `every` ms while
 * it stays open and something waits: the server may answer only through its proxy for a while without the socket
 * dropping (stuck, or restarting behind a proxy that holds the socket). Returns the stop.
 */
export function keepSending(
  connection: { readonly status: ConnectionStatus; onStatus(listener: (status: ConnectionStatus) => void): () => void },
  send: () => Promise<boolean>,
  every = OUTBOX_RETRY_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const later = () => {
    if (timer === null && !stopped && connection.status === "open" && outbox.size > 0) timer = setTimeout(run, every);
  };
  function run() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (stopped || connection.status !== "open") return;
    void send().then((waits) => {
      if (waits) later();
    });
  }
  const offStatus = connection.onStatus((status) => {
    if (status === "open") run();
  });
  // A send that failed again with the socket still open: another try in a while.
  const offOutbox = outbox.subscribe(later);
  run();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    offStatus();
    offOutbox();
  };
}
