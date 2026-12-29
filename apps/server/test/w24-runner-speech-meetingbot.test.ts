import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const python = Bun.which("python3") ?? (process.env.CI ? "python3" : null);
const nodeBin = Bun.which("node");

type MeetingChromeModule = {
  FORBIDDEN_CHROME_FLAGS: readonly string[];
  buildMeetingChromeFlags: (opts: {
    userDataDir: string;
    debugPort: number;
    proxyUrl: string;
    logoY4mPath?: string | null;
    silenceWavPath?: string | null;
    interactive?: boolean;
    lang?: string;
    allowLocalUdpForTest?: boolean;
  }) => string[];
};

type MediaPreloadModule = {
  MEDIA_PRELOAD: string;
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("meeting-bot low-vCPU optimizations", () => {
  test("media-preload uses captureStream(0), explicit requestFrame, 300ms 4B settle, and 5s keepalive", async () => {
    const { MEDIA_PRELOAD } = (await import(
      pathToFileURL(path.join(ROOT, "deploy", "meeting-bot", "media-preload.ts")).href
    )) as MediaPreloadModule;

    const captureRates: number[] = [];
    const drawImageCalls: unknown[][] = [];
    let requestFrameCount = 0;
    const timeouts: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
    const intervals: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
    let nextTimer = 1;

    const fakeVideoTrack = {
      kind: "video",
      readyState: "live",
      contentHint: "",
      requestFrame() {
        requestFrameCount++;
      },
      getSettings() {
        return { width: 1280, height: 720, frameRate: 0 };
      },
      applyConstraints: async () => {},
      addEventListener() {},
      dispatchEvent() {},
      stop() {
        this.readyState = "ended";
      },
    };

    const fakeStream = {
      getVideoTracks: () => [fakeVideoTrack],
      getAudioTracks: () => [],
      getTracks: () => [fakeVideoTrack],
      addTrack() {},
    };

    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext() {
        return {
          fillStyle: "",
          font: "",
          textAlign: "",
          fillRect() {},
          fillText() {},
          drawImage(...args: unknown[]) {
            drawImageCalls.push(args);
          },
        };
      },
      captureStream(rate?: number) {
        captureRates.push(rate ?? -1);
        return fakeStream;
      },
    };

    class FakeMediaDevices {
      async getUserMedia() {
        return fakeStream;
      }
      async getDisplayMedia(): Promise<typeof fakeStream> {
        throw new Error("not patched");
      }
    }
    const mediaDevices = new FakeMediaDevices();

    class FakeAudioContext {
      state = "running";
      currentTime = 0;
      async resume() {}
      createGain() {
        return {
          gain: {
            value: 0,
            setValueAtTime() {},
            cancelScheduledValues() {},
            linearRampToValueAtTime() {},
          },
          connect() {},
          disconnect() {},
        };
      }
      createAnalyser() {
        return {
          fftSize: 256,
          connect() {},
          disconnect() {},
          getByteTimeDomainData() {},
        };
      }
      createBuffer(_channels: number, length: number) {
        return { duration: length / 24000, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() {
        return { buffer: null, onended: null, connect() {}, start() {}, stop() {}, disconnect() {} };
      }
    }

    const fakeWindow: Record<string, unknown> = {
      addEventListener() {},
      setTimeout(fn: () => void, ms: number) {
        const entry = { id: nextTimer++, fn, ms, cleared: false };
        timeouts.push(entry);
        return entry.id;
      },
      setInterval(fn: () => void, ms: number) {
        const entry = { id: nextTimer++, fn, ms, cleared: false };
        intervals.push(entry);
        return entry.id;
      },
    };

    const clearTimeoutFake = (id: number) => {
      const hit = timeouts.find((t) => t.id === id);
      if (hit) hit.cleared = true;
    };
    const clearIntervalFake = (id: number) => {
      const hit = intervals.find((t) => t.id === id);
      if (hit) hit.cleared = true;
    };

    const runner = new Function(
      "window",
      "location",
      "navigator",
      "document",
      "crypto",
      "performance",
      "AudioContext",
      "MediaStreamAudioDestinationNode",
      "ConstantSourceNode",
      "MediaDevices",
      "MediaStream",
      "DOMException",
      "Event",
      "Blob",
      "createImageBitmap",
      "setTimeout",
      "clearTimeout",
      "clearInterval",
      "atob",
      MEDIA_PRELOAD,
    );

    runner(
      fakeWindow,
      { hostname: "meet.google.com", protocol: "https:" },
      { mediaDevices },
      { createElement: () => fakeCanvas },
      { randomUUID: () => "doc-1" },
      { now: () => 0 },
      FakeAudioContext,
      class {
        stream = {
          getAudioTracks: () => [{ clone: () => ({}), stop() {}, applyConstraints: async () => {} }],
          getTracks: () => [{ stop() {} }],
        };
      },
      class {
        connect() {}
        start() {}
        stop() {}
        disconnect() {}
      },
      FakeMediaDevices,
      class {
        addTrack() {}
      },
      DOMException,
      Event,
      Blob,
      async () => ({ width: 1280, height: 720, close() {} }),
      fakeWindow.setTimeout,
      clearTimeoutFake,
      clearIntervalFake,
      atob,
    );

    const api = fakeWindow.__dougMedia as {
      armScreen(id: string, w?: number, h?: number, fps?: number, audio?: boolean): boolean;
      swapScreen(oldId: string, newId: string): boolean;
      pushScreenFrame(id: string, base64: string): Promise<boolean>;
      stopScreen(id: string): boolean;
    };

    expect(api.armScreen("s1", 1280, 720, 10, false)).toBe(true);
    const stream = await mediaDevices.getDisplayMedia();
    const video = stream.getVideoTracks()[0];
    expect(video).toBeDefined();

    // On-demand captureStream(0), while getSettings() still reports frameRate: 30 and displaySurface: "monitor".
    expect(captureRates).toEqual([0]);
    expect(video?.getSettings()).toMatchObject({
      frameRate: 30,
      displaySurface: "monitor",
      width: 1280,
      height: 720,
    });
    expect(requestFrameCount).toBe(1);
    // Initial touch is 1x1 pixel (4 B), never full-canvas 3-arg drawImage(canvas, 0, 0).
    expect(drawImageCalls).toEqual([[fakeCanvas, 0, 0, 1, 1, 0, 0, 1, 1]]);
    // Sparse 5 s keepalive (never 1 s) and 300 ms debounced settle timer.
    expect(intervals.map((i) => i.ms)).toEqual([5000]);
    expect(timeouts.map((t) => t.ms)).toEqual([300]);

    // Rapid frames debounce the 300 ms settle refresh and push immediately via requestFrame().
    const tinyBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
    expect(await api.pushScreenFrame("s1", tinyBase64)).toBe(true);
    expect(await api.pushScreenFrame("s1", tinyBase64)).toBe(true);
    expect(requestFrameCount).toBe(3);
    expect(timeouts[0]?.cleared).toBe(true);
    expect(timeouts[1]?.cleared).toBe(true);
    expect(timeouts[2]?.cleared).toBe(false);

    // Firing the 300 ms settle refresh performs a single 1x1-pixel (4 B) touch + requestFrame().
    drawImageCalls.length = 0;
    timeouts[2]?.fn();
    expect(drawImageCalls).toEqual([[fakeCanvas, 0, 0, 1, 1, 0, 0, 1, 1]]);
    expect(requestFrameCount).toBe(4);

    // Firing the 5 s idle keepalive performs a single 1x1-pixel (4 B) touch + requestFrame().
    drawImageCalls.length = 0;
    intervals[0]?.fn();
    expect(drawImageCalls).toEqual([[fakeCanvas, 0, 0, 1, 1, 0, 0, 1, 1]]);
    expect(requestFrameCount).toBe(5);

    // swapScreen blanks, emits immediately, and arms a fresh 300 ms settle timer.
    expect(api.swapScreen("s1", "s2")).toBe(true);
    expect(requestFrameCount).toBe(6);
    expect(timeouts.at(-1)?.ms).toBe(300);
    expect(timeouts.at(-1)?.cleared).toBe(false);

    // stopScreen clears both the 5 s keepalive interval and any pending 300 ms settle timer.
    expect(api.stopScreen("s2")).toBe(true);
    expect(intervals[0]?.cleared).toBe(true);
    expect(timeouts.at(-1)?.cleared).toBe(true);
  });

  test("buildMeetingChromeFlags adds background-suppression flags with zero duplicates and zero stealth flags", async () => {
    const { buildMeetingChromeFlags, FORBIDDEN_CHROME_FLAGS } = (await import(
      pathToFileURL(path.join(ROOT, "deploy", "meeting-bot", "chrome.ts")).href
    )) as MeetingChromeModule;

    const flags = buildMeetingChromeFlags({
      userDataDir: "/tmp/profile",
      debugPort: 19222,
      proxyUrl: "http://127.0.0.1:8091",
    });
    const expected = [
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-domain-reliability",
      "--disable-sync",
      "--metrics-recording-only",
      "--disable-default-apps",
      "--disable-features=Translate,OptimizationHints,MediaRouter",
    ];
    for (const flag of expected) expect(flags).toContain(flag);
    // Zero duplicates (including --no-default-browser-check).
    expect(new Set(flags).size).toBe(flags.length);
    for (const forbidden of FORBIDDEN_CHROME_FLAGS) {
      expect(flags.some((f) => f.includes(forbidden))).toBe(false);
    }
  });
});

describe("speech service performance suite", () => {
  test.skipIf(!python)(
    "deploy/speech unit tests pass (micro-batch, pipe:0 decode, parallel load, HTTP/1.1)",
    () => {
      const py = python ?? "python3";
      const run = Bun.spawnSync([py, "-m", "unittest", "discover", "-s", path.join(ROOT, "deploy", "speech")], {
        cwd: ROOT,
        env: { ...process.env, PYTHONPATH: path.join(ROOT, "deploy", "speech") },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (run.exitCode !== 0) {
        throw new Error(`speech unittest failed:\n${run.stdout.toString()}\n${run.stderr.toString()}`);
      }
      expect(run.stderr.toString()).toMatch(/\nOK(?: \(skipped=\d+\))?\r?\n/);
    },
    60_000,
  );
});

describe("runner Linux desktop capture fast-path", () => {
  test.skipIf(!python)(
    "desktop-helper GdkPixbuf capture and scrot fallback pass",
    () => {
      const py = python ?? "python3";
      const run = Bun.spawnSync(
        [py, "-I", path.join(ROOT, "apps", "server", "test", "runner", "test_w24_desktop_capture.py")],
        {
          cwd: ROOT,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      if (run.exitCode !== 0) {
        throw new Error(`desktop capture unittest failed:\n${run.stdout.toString()}\n${run.stderr.toString()}`);
      }
      expect(run.stderr.toString()).toMatch(/\nOK(?: \(skipped=\d+\))?\r?\n/);
    },
    30_000,
  );
});

describe("V8 bytecode compile cache in runner and CLI", () => {
  test("runner/main.ts and cli/src/index.ts guard enableCompileCache with per-UID fallback and env overrides", () => {
    for (const rel of ["apps/server/runner/main.ts", "packages/cli/src/index.ts"]) {
      const src = readFileSync(path.join(ROOT, rel), "utf8");
      expect(src).toContain("node:module");
      expect(src).toContain("enableCompileCache?.()");
      expect(src).toContain("NODE_DISABLE_COMPILE_CACHE");
      expect(src).toContain("NODE_COMPILE_CACHE");
      expect(src).toContain("status === 0");
      expect(src).toContain("process.getuid");
    }
  });

  test.skipIf(!nodeBin)(
    "bundled CLI and runner respect NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE=1, and handle default EACCES fallback",
    async () => {
      const node = nodeBin ?? "node";
      const dir = mkdtempSync(path.join(tmpdir(), "w24-cc-"));
      tempDirs.push(dir);
      const cliOut = path.join(dir, "doug.mjs");
      const runnerOut = path.join(dir, "runner.mjs");

      const b1 = Bun.spawnSync(
        ["bun", "build", path.join(ROOT, "packages/cli/src/index.ts"), "--target=node", "--outfile", cliOut],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(b1.exitCode).toBe(0);
      const b2 = Bun.spawnSync(
        ["bun", "build", path.join(ROOT, "apps/server/runner/main.ts"), "--target=node", "--outfile", runnerOut],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(b2.exitCode).toBe(0);

      const cleanEnv = (extra: Record<string, string>) => {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined && k !== "NODE_COMPILE_CACHE" && k !== "NODE_DISABLE_COMPILE_CACHE") env[k] = v;
        }
        return { ...env, ...extra };
      };

      const customCache = path.join(dir, "custom-cache");
      for (const bin of [cliOut, runnerOut]) {
        // 1) Explicit NODE_COMPILE_CACHE
        const r1 = Bun.spawnSync([node, bin, "--version"], {
          env: cleanEnv({ NODE_COMPILE_CACHE: customCache }),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(r1.exitCode).toBe(0);
        expect(r1.stderr.toString()).toBe("");

        // 2) NODE_DISABLE_COMPILE_CACHE=1
        const r2 = Bun.spawnSync([node, bin, "--version"], {
          env: cleanEnv({ NODE_DISABLE_COMPILE_CACHE: "1" }),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(r2.exitCode).toBe(0);
        expect(r2.stderr.toString()).toBe("");

        // 3) Default (triggers per-UID fallback on multi-user /tmp EACCES)
        const r3 = Bun.spawnSync([node, bin, "--version"], {
          env: cleanEnv({}),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(r3.exitCode).toBe(0);
        expect(r3.stderr.toString()).toBe("");
      }
    },
    30_000,
  );
});
