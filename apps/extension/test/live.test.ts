import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Api } from "../src/api";
import { openLive } from "../src/live";

/** The panel's socket: one at a time, however the network comes and goes. */

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send() {}
  up() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const before = { WebSocket: globalThis.WebSocket, window: (globalThis as { window?: unknown }).window };
let page: EventTarget;
beforeEach(() => {
  FakeSocket.all = [];
  page = new EventTarget();
  Object.assign(globalThis, { WebSocket: FakeSocket, window: page });
});
afterEach(() => {
  Object.assign(globalThis, before);
});

const api = {
  origin: "https://app.example",
  send: async () => ({ ticket: "t" }),
} as unknown as Api;
const online = () => page.dispatchEvent(new Event("online"));

test("back online during the wait to open again: one socket, and none after closing", async () => {
  const ups: boolean[] = [];
  const live = openLive(api, "org", { channel() {}, user() {}, reopened() {}, state: (up) => ups.push(up) });
  await Bun.sleep(5);
  expect(FakeSocket.all).toHaveLength(1);
  FakeSocket.all[0]?.up();
  FakeSocket.all[0]?.close();
  online();
  online();
  await Bun.sleep(600); // past the first wait (400 ms), which would open a second one
  expect(FakeSocket.all).toHaveLength(2);
  FakeSocket.all[1]?.up();
  expect(ups).toEqual([true, false, true]);
  live.close();
  online();
  await Bun.sleep(20);
  expect(FakeSocket.all).toHaveLength(2);
});
