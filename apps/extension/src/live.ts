import { type Api, socketTicket } from "./api";

/*
 * The panel's realtime socket (`/api/ws`), opened with a one-use ticket since Chrome sends no cookie with an
 * extension's WebSocket handshake: the conversation's events and the person's own (an agent's call to this browser,
 * `tab.call`). It pings, notices a dead line and opens again with a fresh ticket, quietly: the panel shows a line only
 * after a few seconds without it.
 */

export interface LiveEvent {
  type: string;
  [key: string]: unknown;
}

export interface Live {
  /** The socket's first opening (or a few seconds' wait for it): what a first message waits on, so a call is heard. */
  ready: Promise<void>;
  watch(channelId: string): void;
  close(): void;
}

const BACKOFF_MS = [400, 1000, 2000, 4000, 8000];
const PING_MS = 20_000;
const PONG_MS = 8_000;

export function openLive(
  api: Api,
  orgId: string,
  handlers: {
    channel(channelId: string, event: LiveEvent): void;
    user(event: LiveEvent): void;
    state(up: boolean): void;
    /** The socket opened again after a gap: what happened meanwhile is read again. */
    reopened(): void;
  },
): Live {
  let socket: WebSocket | null = null;
  let closed = false;
  let opening = false;
  let attempt = 0;
  let everOpen = false;
  let ping: ReturnType<typeof setInterval> | undefined;
  let pong: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  const watched = new Set<string>();
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => {
    opened = () => {
      clearTimeout(readyTimer);
      readyTimer = undefined;
      resolve();
    };
    readyTimer = setTimeout(opened, 5000);
  });

  const clearHeartbeat = () => {
    clearInterval(ping);
    ping = undefined;
    clearTimeout(pong);
    pong = undefined;
  };

  const clearRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const send = (frame: unknown) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  };

  async function open() {
    if (closed || opening || socket) return;
    clearRetry();
    opening = true;
    let ticket: string;
    try {
      ticket = await socketTicket(api, orgId);
    } catch {
      opening = false;
      return retry();
    }
    opening = false;
    if (closed || socket) return;
    const url = new URL(api.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/api/ws";
    url.search = new URLSearchParams({ orgId, ticket }).toString();
    const ws = new WebSocket(url.toString());
    socket = ws;
    ws.onopen = () => {
      if (closed || socket !== ws) {
        ws.close(1000, "stale");
        return;
      }
      attempt = 0;
      for (const id of watched) send({ type: "subscribe", channelId: id });
      handlers.state(true);
      if (everOpen) handlers.reopened();
      everOpen = true;
      opened();
      clearHeartbeat();
      ping = setInterval(() => {
        if (closed || socket !== ws) {
          clearHeartbeat();
          return;
        }
        send({ type: "ping" });
        clearTimeout(pong);
        pong = setTimeout(() => ws.close(4000, "no pong"), PONG_MS);
      }, PING_MS);
    };
    ws.onmessage = (e) => {
      if (closed || socket !== ws) return;
      let frame: { type?: string; channelId?: string; scope?: string; event?: LiveEvent };
      try {
        frame = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (frame.type === "pong") {
        clearTimeout(pong);
        pong = undefined;
        return;
      }
      if (frame.type !== "event" || !frame.event) return;
      if (frame.scope === "user") handlers.user(frame.event);
      else if (frame.channelId) handlers.channel(frame.channelId, frame.event);
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      clearHeartbeat();
      if (!closed) {
        handlers.state(false);
        retry();
      }
    };
  }

  function retry() {
    if (closed || retryTimer !== undefined) return;
    const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 8000;
    attempt++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void open();
    }, wait);
  }

  // Back from sleep or a network change: check the line now instead of at the next ping.
  const onOnline = () => {
    if (!closed && !socket && !opening) void open();
  };
  window.addEventListener("online", onOnline);

  void open();
  return {
    ready,
    watch(channelId) {
      for (const id of watched) if (id !== channelId) send({ type: "unsubscribe", channelId: id });
      watched.clear();
      watched.add(channelId);
      send({ type: "subscribe", channelId });
    },
    close() {
      if (closed) return;
      closed = true;
      clearHeartbeat();
      clearRetry();
      clearTimeout(readyTimer);
      readyTimer = undefined;
      window.removeEventListener("online", onOnline);
      const active = socket;
      socket = null;
      active?.close(1000, "bye");
    },
  };
}
