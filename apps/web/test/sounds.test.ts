import { afterEach, expect, test } from "bun:test";
import { DEFAULT_SOUND_STYLE, SOUNDS } from "@dougbot/ui/sfx";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

let origAudioContext: unknown;
let origFetch: typeof fetch;
let origSetTimeout: typeof setTimeout;
let origClearTimeout: typeof clearTimeout;

afterEach(() => {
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

  let created = 0;

  class FakeAudioContext {
    constructor() {
      created++;
    }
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

  // First gesture defers AudioContext construction off the synchronous event frame, then unlocks and schedules suspend.
  window.dispatchEvent(new Event("pointerdown"));
  expect(created).toBe(0);
  expect(resumes).toBe(0);
  await new Promise((r) => setTimeout(r, 20));
  expect(created).toBe(1);
  expect(resumes).toBe(1);
  expect(currentState()).toBe("running");
  // The style in use is read ahead, each sound once.
  expect(asked.length).toBe(SOUNDS.length);
  expect(asked.every((url) => url.includes(`/${DEFAULT_SOUND_STYLE}-`))).toBe(true);

  // Playing a cue resumes when suspended and schedules auto-suspend again.
  setSoundChoice(DEFAULT_SOUND_STYLE);
  await new Promise((r) => setTimeout(r, 20));
  expect(starts).toBe(1);
  expect(asked.length).toBe(SOUNDS.length);

  // A style whose files don't come stays quiet, and they are asked for again the next time.
  await new Promise((r) => setTimeout(r, 160));
  online = false;
  setSoundChoice("harp");
  await new Promise((r) => setTimeout(r, 160));
  expect(starts).toBe(1);
  online = true;
  setSoundChoice("harp");
  await new Promise((r) => setTimeout(r, 20));
  expect(starts).toBe(2);

  // Wait past RELEASE_MS (1500ms + margin) and verify AudioContext suspended automatically.
  await new Promise((r) => setTimeout(r, 1650));
  expect(suspends).toBeGreaterThanOrEqual(1);
  expect(currentState()).toBe("suspended");
});
