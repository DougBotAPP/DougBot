import { afterEach, describe, expect, it } from "bun:test";
import { openLive } from "../src/live";
import { armSound, disarmSound, takeSound } from "../src/sound-scripts";

describe("live socket lifecycle", () => {
  const origWindow = globalThis.window;
  const origWebSocket = globalThis.WebSocket;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "WebSocket", { value: origWebSocket, configurable: true, writable: true });
    Object.defineProperty(globalThis, "fetch", { value: origFetch, configurable: true, writable: true });
  });

  it("removes online listener, cancels retries, prevents overlapping sockets, and drops post-close events", async () => {
    const onlineListeners = new Set<() => void>();
    const fakeWindow = {
      addEventListener(type: string, fn: () => void) {
        if (type === "online") onlineListeners.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        if (type === "online") onlineListeners.delete(fn);
      },
    };
    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });

    const ticket = { release: () => {} };
    const fakeApi = {
      origin: "https://chat.example.com",
      get: async <T>() => ({}) as T,
      send: <T>() =>
        new Promise<T>((resolve) => {
          ticket.release = () => resolve({ ticket: "tk-1" } as T);
        }),
    };

    const created: FakeWs[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        created.push(this);
      }
      send() {}
      close() {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        this.onclose?.();
      }
    }
    Object.defineProperty(globalThis, "WebSocket", { value: FakeWs, configurable: true, writable: true });

    const events: unknown[] = [];
    const live = openLive(fakeApi, "org-1", {
      channel: (_id, ev) => events.push(ev),
      user: (ev) => events.push(ev),
      state: () => {},
      reopened: () => {},
    });

    expect(onlineListeners.size).toBe(1);
    // Fire online while ticket fetch is still in-flight: must NOT start a second overlapping socket.
    for (const fn of onlineListeners) fn();
    ticket.release();
    await new Promise((r) => setTimeout(r, 10));
    expect(created).toHaveLength(1);

    const ws = created[0];
    if (!ws) throw new Error("expected WebSocket instance");
    ws.onopen?.();
    ws.onmessage?.({ data: JSON.stringify({ type: "event", scope: "user", event: { type: "ping.ok" } }) });
    expect(events).toHaveLength(1);

    live.close();
    expect(onlineListeners.size).toBe(0);
    expect(ws.closed).toBe(true);

    // Late message after close must be ignored.
    ws.onmessage?.({ data: JSON.stringify({ type: "event", scope: "user", event: { type: "zombie" } }) });
    expect(events).toHaveLength(1);
  });
});

describe("sound-scripts event-driven waiter", () => {
  const origWindow = globalThis.window;
  const origMedia = (globalThis as Record<string, unknown>).HTMLMediaElement;
  const origFetch = globalThis.fetch;
  const origFileReader = globalThis.FileReader;

  afterEach(() => {
    disarmSound();
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "HTMLMediaElement", { value: origMedia, configurable: true, writable: true });
    Object.defineProperty(globalThis, "fetch", { value: origFetch, configurable: true, writable: true });
    Object.defineProperty(globalThis, "FileReader", { value: origFileReader, configurable: true, writable: true });
  });

  it("wakes immediately on HTMLMediaElement.prototype.play() without 40ms polling lag", async () => {
    const fakeWindow: Record<PropertyKey, unknown> = {};
    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });

    class FakeMedia {
      muted = false;
      src = "https://cdn.example.com/voice.ogg";
      currentSrc = "https://cdn.example.com/voice.ogg";
      getAttribute(name: string) {
        return name === "src" ? this.src : null;
      }
      play() {
        return Promise.resolve();
      }
    }
    Object.defineProperty(globalThis, "HTMLMediaElement", { value: FakeMedia, configurable: true, writable: true });
    // Simulate cross-origin fetch rejection so takeSound returns `{ url }` immediately once woken.
    Object.defineProperty(globalThis, "fetch", {
      value: () => Promise.reject(new TypeError("CORS")),
      configurable: true,
      writable: true,
    });

    expect(armSound()).toBe(true);
    const pending = takeSound(null, 2000, 1_000_000);
    let firedAt = 0;
    setTimeout(() => {
      firedAt = performance.now();
      void new FakeMedia().play().catch(() => {});
    }, 15);
    const result = await pending;
    const pickupLagMs = performance.now() - firedAt;
    expect(result).toEqual({ url: "https://cdn.example.com/voice.ogg" });
    expect(pickupLagMs).toBeLessThan(20);
  });

  it("wakes with null promptly when disarmed", async () => {
    const fakeWindow: Record<PropertyKey, unknown> = {};
    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });
    class FakeMedia {
      play() {
        return Promise.resolve();
      }
    }
    Object.defineProperty(globalThis, "HTMLMediaElement", { value: FakeMedia, configurable: true, writable: true });
    armSound();
    const pending = takeSound(null, 5000, 1_000_000);
    setTimeout(() => disarmSound(), 10);
    const t0 = performance.now();
    expect(await pending).toBeNull();
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
