import { afterEach, expect, spyOn, test } from "bun:test";
import { DEFAULT_SOUND_STYLE, SOUNDS } from "@dougbot/ui/sfx";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

let origAudioContext: unknown;
let origFetch: typeof fetch;
let origSetTimeout: typeof setTimeout;
let origClearTimeout: typeof clearTimeout;
let clock: { mockRestore(): void } | undefined;

afterEach(() => {
  clock?.mockRestore();
  if (origAudioContext !== undefined) (globalThis as { AudioContext?: unknown }).AudioContext = origAudioContext;
  if (origFetch) globalThis.fetch = origFetch;
  if (origSetTimeout) globalThis.setTimeout = origSetTimeout;
  if (origClearTimeout) globalThis.clearTimeout = origClearTimeout;
});

test("sounds suspend AudioContext after release delay, resume to play cues, and drop late cues", async () => {
  origAudioContext = (globalThis as { AudioContext?: unknown }).AudioContext;
  origSetTimeout = globalThis.setTimeout;
  origClearTimeout = globalThis.clearTimeout;

  let state: "suspended" | "running" = "suspended";
  let suspends = 0;
  let resumes = 0;
  let starts = 0;

  class FakeAudioContext {
    currentTime = 10;
    destination = {};
    get state() {
      return state;
    }
    createGain() {
      return { gain: { value: 0 }, connect: () => {} };
    }
    async decodeAudioData(_bytes: ArrayBuffer) {
      return { duration: 0.05 };
    }
    createBufferSource() {
      return {
        buffer: null,
        connect: () => {},
        start: () => {
          starts++;
        },
      };
    }
    async resume() {
      resumes++;
      state = "running";
    }
    async suspend() {
      suspends++;
      state = "suspended";
    }
  }
  (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;

  origFetch = globalThis.fetch;
  const asked: string[] = [];
  let online = true;
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    if (!online) throw new TypeError("offline");
    return new Response(new Uint8Array(8));
  }) as unknown as typeof fetch;

  const { installSounds, setSoundChoice } = await import("@/lib/sounds");
  installSounds();

  const currentState = (): "suspended" | "running" => state;

  // The module's timers and its clock are moved by hand.
  let now = performance.now();
  clock = spyOn(performance, "now").mockImplementation(() => now);
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextTimer = 1;
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    timers.set(nextTimer, { at: now + ms, run });
    return nextTimer++;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout;
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of timers) {
      if (t.at > now) continue;
      timers.delete(id);
      t.run();
    }
  };
  /** Lets the fetch, decode and resume promises run. */
  const flush = () => new Promise((r) => origSetTimeout(r, 20));

  // First gesture unlocks and schedules suspend after 1500 ms.
  window.dispatchEvent(new Event("pointerdown"));
  await flush();
  expect(resumes).toBe(1);
  expect(currentState()).toBe("running");
  // The style in use is read ahead, each sound once.
  expect(asked.length).toBe(SOUNDS.length);
  expect(asked.every((url) => url.includes(`/${DEFAULT_SOUND_STYLE}-`))).toBe(true);

  // Playing a cue resumes when suspended and schedules auto-suspend again.
  setSoundChoice(DEFAULT_SOUND_STYLE);
  await flush();
  expect(starts).toBe(1);
  expect(asked.length).toBe(SOUNDS.length);

  // A style whose files don't come stays quiet, and they are asked for again the next time.
  advance(160);
  online = false;
  setSoundChoice("harp");
  await flush();
  advance(160);
  expect(starts).toBe(1);
  online = true;
  setSoundChoice("harp");
  await flush();
  expect(starts).toBe(2);

  // Wait past RELEASE_MS (1500ms + margin) and verify AudioContext suspended automatically.
  advance(1650);
  await flush();
  expect(suspends).toBeGreaterThanOrEqual(1);
  expect(currentState()).toBe("suspended");
});
