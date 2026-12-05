import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFfmpegSpeechAudio, maxSecondsOfBytes, secondsOfSamples } from "../src/audio-length";

// A recording as the wallet relay bills and sends it (docs/adr/doug-0135-doug-wallet.md §8.6): the samples of one
// stream are counted and those same samples, encoded, are what the engine hears. Never what the sender says.

const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");

/** A file made with this machine's ffmpeg. */
async function made(dir: string, name: string, args: string[]): Promise<Uint8Array> {
  const path = join(dir, name);
  const run = Bun.spawnSync([ffmpeg as string, "-hide_banner", "-loglevel", "error", "-y", ...args, path]);
  if (run.exitCode !== 0) throw new Error(`this ffmpeg can't make ${name}: ${run.stderr.toString().slice(0, 200)}`);
  return new Uint8Array(await readFile(path));
}

/** The audio streams a file holds, by ffprobe, and each one's length in seconds. */
async function streamsOf(dir: string, bytes: Uint8Array) {
  const path = join(dir, `probe-${crypto.randomUUID()}`);
  await Bun.write(path, bytes);
  const run = Bun.spawnSync([
    ffprobe as string,
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,codec_name,channels,duration_ts",
    "-of",
    "json",
    path,
  ]);
  const streams = (JSON.parse(run.stdout.toString()) as { streams: Record<string, unknown>[] }).streams;
  // Opus counts at 48 kHz whatever it was given.
  return streams.map((s) => ({ ...s, seconds: Number(s.duration_ts) / 48_000 }));
}

/** The speech-audio files left in the temporary folder: none once a call is over. */
const leftovers = async () => (await readdir(tmpdir())).filter((f) => f.startsWith("speech-audio-"));

describe("createFfmpegSpeechAudio", () => {
  test("without ffmpeg nothing is measured or sent", async () => {
    expect(await createFfmpegSpeechAudio(null)(new Uint8Array(4000))).toEqual({ ok: false, why: "unavailable" });
  });

  test("ffmpeg runs on one thread: the decoder, the filters and each output", async () => {
    // A decode is the relay host's own work before anything is paid (third review): it never takes more than a core.
    const dir = await mkdtemp(join(tmpdir(), "speech-args-test-"));
    try {
      const said = join(dir, "args");
      const fake = join(dir, "ffmpeg");
      await Bun.write(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${said}'\nexit 1\n`);
      Bun.spawnSync(["chmod", "+x", fake]);
      expect(await createFfmpegSpeechAudio(fake)(new Uint8Array(4000))).toEqual({ ok: false, why: "unreadable" });
      const args = (await readFile(said, "utf8")).trim().split("\n");
      const pairs = args.flatMap((a, i) =>
        a === "-threads" || a === "-filter_complex_threads" ? [`${a} ${args[i + 1]}`] : [],
      );
      expect(pairs).toEqual(["-threads 1", "-filter_complex_threads 1", "-threads 1", "-threads 1"]);
      // Before the input, and before each of the two outputs.
      expect(args.indexOf("-threads")).toBeLessThan(args.indexOf("-i"));
      expect(args.lastIndexOf("-threads")).toBeLessThan(args.lastIndexOf("-f"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("samples counted at 16 kHz mono 16-bit", () => {
    expect(secondsOfSamples(32_000 * 7.5)).toBe(7.5);
  });

  test.skipIf(!ffmpeg || !ffprobe)(
    "a real recording: its length, and the same samples as one Opus stream",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "speech-audio-test-"));
      try {
        const note = await made(dir, "t.webm", [
          "-f",
          "lavfi",
          "-i",
          "sine=d=3.5:r=48000",
          "-ac",
          "2",
          "-c:a",
          "libopus",
        ]);
        const before = await leftovers();
        const prepared = await createFfmpegSpeechAudio()(note);
        if (!prepared.ok) throw new Error(prepared.why);
        expect(Math.abs(prepared.seconds - 3.5)).toBeLessThan(0.05);
        expect(prepared.contentType).toBe("audio/ogg");
        const streams = await streamsOf(dir, prepared.audio);
        expect(streams).toMatchObject([{ codec_type: "audio", codec_name: "opus", channels: 1 }]);
        expect(Math.abs((streams[0]?.seconds ?? 0) - prepared.seconds)).toBeLessThan(0.05);
        // Its files are gone.
        expect(await leftovers()).toEqual(before);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!ffmpeg || !ffprobe)(
    "two audio streams and a container that understates: billed and heard as the first stream's samples",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "speech-audio-test-"));
      try {
        // The second review's file: stream 0 holds 120 s (not default), stream 1 holds 2 s (default), and the
        // segment's Duration element is rewritten to 2,000 ms.
        const path = join(dir, "two.mkv");
        const two = Bun.spawnSync([
          ffmpeg as string,
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=f=300:d=120:r=16000",
          "-f",
          "lavfi",
          "-i",
          "sine=f=500:d=2:r=48000",
          "-filter_complex",
          "[1:a]pan=stereo|c0=c0|c1=c0[s]",
          "-map",
          "0:a",
          "-map",
          "[s]",
          "-c:a",
          "libopus",
          "-b:a:0",
          "8k",
          "-b:a:1",
          "64k",
          "-disposition:a:0",
          "0",
          "-disposition:a:1",
          "default",
          path,
        ]);
        expect(two.exitCode).toBe(0);
        const view = Buffer.from(await readFile(path));
        const at = view.indexOf(Buffer.from([0x44, 0x89, 0x88]));
        expect(at).toBeGreaterThan(0);
        view.writeDoubleBE(2000, at + 3);
        const prepared = await createFfmpegSpeechAudio()(new Uint8Array(view));
        if (!prepared.ok) throw new Error(prepared.why);
        expect(prepared.seconds).toBeGreaterThan(119.9);
        expect(prepared.seconds).toBeLessThan(120.1);
        // What the engine is sent holds exactly that: one stream, the same length. The original never goes.
        const streams = await streamsOf(dir, prepared.audio);
        expect(streams).toHaveLength(1);
        expect(Math.abs((streams[0]?.seconds ?? 0) - prepared.seconds)).toBeLessThan(0.1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!ffmpeg)("timestamps the sender squeezed never shrink the length: the samples are counted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "speech-audio-test-"));
    try {
      // The first review's file: 120 s of sound whose timestamps say about 4 s.
      const slow = await made(dir, "slow.webm", [
        "-f",
        "lavfi",
        "-i",
        "sine=d=120:r=16000",
        "-af",
        "asetpts=N/SR/30/TB",
        "-c:a",
        "libopus",
        "-b:a",
        "16k",
      ]);
      const prepared = await createFfmpegSpeechAudio()(slow);
      expect(prepared.ok && prepared.seconds).toBeGreaterThan(119);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!ffmpeg)("bytes that aren't sound, a playlist and a video without sound are refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "speech-audio-test-"));
    try {
      await made(dir, "long.wav", ["-f", "lavfi", "-i", "sine=d=30:r=16000"]);
      const list = new TextEncoder().encode(`ffconcat version 1.0\nfile '${join(dir, "long.wav")}'\n`);
      const silentVideo = await made(dir, "v.mp4", ["-f", "lavfi", "-i", "color=c=black:s=64x64:d=2", "-an"]);
      const prepare = createFfmpegSpeechAudio();
      for (const bytes of [new Uint8Array([1, 2, 3]), list, silentVideo]) {
        expect(await prepare(bytes)).toEqual({ ok: false, why: "unreadable" });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!ffmpeg)("a recording that can't be read within the deadline is refused, its files removed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "speech-audio-test-"));
    try {
      const wav = await made(dir, "t.wav", ["-f", "lavfi", "-i", "sine=d=5:r=16000"]);
      const before = await leftovers();
      expect(await createFfmpegSpeechAudio(ffmpeg, { deadlineMs: 1 })(wav)).toEqual({ ok: false, why: "late" });
      expect(await leftovers()).toEqual(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the length a file's size allows (addendum 2026-12-05)", () => {
  test("6 kbit/s at the least, never under a second", () => {
    expect(maxSecondsOfBytes(0)).toBe(1);
    expect(maxSecondsOfBytes(32 * 1024)).toBe(44);
    expect(maxSecondsOfBytes(750 * 60)).toBe(60);
  });

  test.skipIf(!ffmpeg)("decoding stops a second past the most the caller paid for", async () => {
    const dir = await mkdtemp(join(tmpdir(), "speech-cut-"));
    try {
      const long = await made(dir, "long.ogg", ["-f", "lavfi", "-i", "sine=d=20:r=16000", "-c:a", "libopus"]);
      const cut = await createFfmpegSpeechAudio()(long, { maxSeconds: 5 });
      expect(cut.ok && cut.seconds).toBeGreaterThan(5);
      expect(cut.ok && cut.seconds).toBeLessThanOrEqual(6.05);
      const whole = await createFfmpegSpeechAudio()(long);
      expect(whole.ok && Math.round(whole.seconds)).toBe(20);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
