import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderStudioVideo, studioDurationMs } from "../src/studio-render";
import { testFfmpeg, testFfprobe } from "./video-clips";

const badPath = "https://example.invalid/upload";
const clip = { path: badPath, label: "Shot" };
const request = { aspect: "16:9" as const, output: "unused.mp4", clips: [clip] };

test("refuses protocols, collisions, empty and oversized assemblies before running any tools", async () => {
  for (const path of [badPath, "file:/tmp/movie", "concat:a|b", "pipe:0", "//server/file"]) {
    await expect(studioDurationMs(path)).rejects.toThrow("local");
    await expect(renderStudioVideo({ ...request, clips: [{ ...clip, path }] })).rejects.toThrow("local");
  }
  await expect(renderStudioVideo({ ...request, clips: [] })).rejects.toThrow("assembly");
  await expect(renderStudioVideo({ ...request, clips: Array(201).fill(clip) })).rejects.toThrow("assembly");
  await expect(renderStudioVideo({ ...request, clips: [{ ...clip, path: request.output }] })).rejects.toThrow(
    "separate",
  );
  await expect(renderStudioVideo({ ...request, signal: AbortSignal.abort() })).rejects.toThrow();
});

function tool(binary: string | null, args: string[]) {
  if (!binary) throw new Error("Missing test tool");
  const done = Bun.spawnSync([binary, "-v", "error", "-threads", "1", ...args], { timeout: 15_000 });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout;
}

const ffmpeg = (...args: string[]) => tool(testFfmpeg, ["-filter_threads", "1", ...args]);
const lavfi = (input: string) => ["-f", "lavfi", "-i", input];

function video(path: string, picture: string, audio?: string) {
  ffmpeg(
    ...lavfi(picture),
    ...(audio ? lavfi(audio) : []),
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-c:a",
    "pcm_s16le",
    path,
  );
  return path;
}

function streams(file: string) {
  const keys = "stream=codec_name,width,height,nb_frames,duration,sample_rate,channels";
  return JSON.parse(tool(testFfprobe, ["-show_entries", keys, "-of", "json", file]).toString()).streams;
}

function frame(file: string, at: number) {
  return ffmpeg(
    "-ss",
    String(at),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    "scale=180:180,format=gray",
    "-f",
    "rawvideo",
    "-",
  );
}

function sound(file: string) {
  const data = ffmpeg("-i", file, "-map", "0:a", "-ac", "1", "-ar", "8000", "-f", "s16le", "-");
  const samples = new Int16Array(data.buffer, data.byteOffset, data.length / 2);
  return (at: number) => {
    const slice = samples.subarray(Math.round(at * 8000), Math.round(at * 8000) + 400);
    expect(slice.length).toBe(400);
    return slice.reduce((sum, s) => sum + Math.abs(s), 0) / slice.length;
  };
}

describe.skipIf(!testFfmpeg || !testFfprobe)("Studio with real media", () => {
  let dir: string;
  let output: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "studio ' [x] "));
    output = join(dir, "film.mp4");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("cuts the leading, middle and trailing silence on both tracks and keeps speech handles", async () => {
    const path = video(
      join(dir, "two takes.mov"),
      "color=black:s=160x90:r=30:d=4,drawbox=c=white:t=fill:enable='gte(t,2)'",
      "aevalsrc='if(between(t,1,1.5)+between(t,2.5,3),0.2*sin(2*PI*440*t),0)':s=48000:d=4",
    );
    expect(await studioDurationMs(path)).toBe(4000);
    const result = await renderStudioVideo({
      output,
      aspect: "16:9",
      clips: [{ path, label: "Both", trimSilence: true }],
    });
    expect(result).toEqual({ durationMs: 1800, scenes: [{ startMs: 0, endMs: 1800, label: "Both", approved: false }] });
    const [picture, audio] = streams(output);
    expect(picture).toMatchObject({ codec_name: "h264", width: 1280, height: 720, nb_frames: "54" });
    expect(audio).toMatchObject({ codec_name: "aac", channels: 2, sample_rate: "48000" });
    expect(Number(audio.duration)).toBeCloseTo(1.8, 3);
    expect(frame(output, 0.4)[0]).toBeLessThan(12);
    expect(frame(output, 1.4)[0]).toBeGreaterThan(240);
    const level = sound(output);
    for (const time of [0.05, 0.85, 1.7]) expect(level(time)).toBeLessThan(20);
    for (const time of [0.4, 1.4]) expect(level(time)).toBeGreaterThan(500);
  }, 20_000);

  test("keeps all three speech spans in order when the longest pause comes last", async () => {
    const path = video(
      join(dir, "three takes.mov"),
      "color=black:s=160x90:r=30:d=3.8",
      "aevalsrc='if(lt(t,0.5)+between(t,1.3,1.8)+gte(t,3.3),0.2*sin(2*PI*440*t),0)':s=48000:d=3.8",
    );
    const edit = await renderStudioVideo({
      output,
      aspect: "16:9",
      clips: [{ path, label: "Three", trimSilence: true }],
    });
    expect(edit.durationMs).toBe(2300);
    const level = sound(output);
    for (const at of [0.2, 1.1, 2.0]) expect(level(at)).toBeGreaterThan(500);
    for (const at of [0.7, 1.6]) expect(level(at)).toBeLessThan(20);
  }, 20_000);

  test("a voice starts on the edited timeline and the source remains audible after it ends", async () => {
    const path = video(
      join(dir, "source.mov"),
      "color=black:s=160x90:r=30:d=4",
      "aevalsrc='if(gte(t,3),0.2*sin(2*PI*440*t),0)':s=48000:d=4",
    );
    const narrationPath = join(dir, "voice.wav");
    ffmpeg(...lavfi("sine=f=800:r=24000:d=0.5"), narrationPath);
    await expect(studioDurationMs(narrationPath)).rejects.toThrow("picture");
    const result = await renderStudioVideo({
      output,
      aspect: "1:1",
      clips: [{ path, label: "With voice", startMs: 2000, trimSilence: true, narrationPath }],
    });
    expect(result.durationMs).toBe(1200);
    const level = sound(output);
    expect(level(0.05)).toBeGreaterThan(500);
    expect(level(0.8)).toBeGreaterThan(100);
    expect(level(0.05)).toBeGreaterThan(level(0.8));
  }, 20_000);

  test("keeps silent footage, overlays narration, burns literal text and draws a JPEG", async () => {
    const path = video(join(dir, "a';[bad].mov"), "color=black:s=160x90:r=24:d=2");
    const silent = video(join(dir, "silent.mov"), "color=white:s=120x160:r=25:d=1", "anullsrc=r=44100:cl=mono:d=1");
    const narrationPath = join(dir, "voice.wav");
    ffmpeg(...lavfi("sine=f=780:r=24000:d=0.6"), narrationPath);
    const cover = join(dir, "image.jpg");
    const caption = "D'água: 100% %{bad}, [v]; \\";
    const result = await renderStudioVideo({
      output,
      cover,
      aspect: "9:16",
      clips: [
        { path, label: "Narration", startMs: 1000, endMs: 2000, trimSilence: true, narrationPath, caption },
        { path: silent, label: "Quiet", trimSilence: true },
        { path, label: "No sound", endMs: 500, trimSilence: true },
      ],
    });
    expect(result.scenes).toEqual([
      { startMs: 0, endMs: 1000, label: "Narration", approved: false },
      { startMs: 1000, endMs: 2000, label: "Quiet", approved: false },
      { startMs: 2000, endMs: 2500, label: "No sound", approved: false },
    ]);
    expect(await studioDurationMs(output)).toBe(2500);
    expect(streams(output)[0]).toMatchObject({ width: 720, height: 1280 });
    expect(streams(cover)[0]).toMatchObject({ codec_name: "mjpeg", width: 720, height: 1280 });
    const first = frame(output, 0.25);
    expect(first.subarray(0, 180 * 80).every((p) => p < 15)).toBe(true);
    expect(first.subarray(180 * 95).filter((p) => p > 90).length).toBeGreaterThan(15);
    const level = sound(output);
    expect(level(0.25)).toBeGreaterThan(500);
    for (const t of [0.85, 1.25, 2.25]) expect(level(t)).toBeLessThan(20);
  }, 20_000);

  test("reassembles selected intervals around a replacement and preserves their order in a square derivative", async () => {
    const path = video(
      join(dir, "old.mov"),
      "color=black:s=160x90:r=30:d=3,drawbox=c=white:t=fill:enable='gte(t,1.5)'",
    );
    const alt = video(join(dir, "new.mov"), "color=gray:s=90x160:r=24:d=1");
    const result = await renderStudioVideo({
      output,
      aspect: "1:1",
      clips: [
        { path, label: "Keep", startMs: 2000, endMs: 2500 },
        { path: alt, label: "Replace", endMs: 500 },
        { path, label: "End", startMs: 500, endMs: 1000 },
      ],
    });
    expect(result.durationMs).toBe(1500);
    expect(streams(output)[0]).toMatchObject({ width: 720, height: 720 });
    const center = (t: number) => frame(output, t)[90 * 180 + 90] ?? -1;
    expect(center(0.25)).toBeGreaterThan(240);
    expect(center(0.75)).toBeCloseTo(128, -1);
    expect(center(1.25)).toBeLessThan(12);
  }, 20_000);

  test("200 single-frame cuts at 24 fps EOF stay contiguous without accumulating AAC delay or ms rounding", async () => {
    const path = video(join(dir, "tail.mov"), "color=white:s=160x90:r=24:d=2");
    const clips = Array.from({ length: 200 }, (_, i) => ({ path, label: String(i), startMs: 1995, endMs: 2000 }));
    const result = await renderStudioVideo({ output, aspect: "1:1", clips });
    expect(result.durationMs).toBe(6667);
    expect(result.scenes).toEqual(
      clips.map(({ label }, i) => ({
        label,
        startMs: Math.round((i * 1000) / 30),
        endMs: Math.round(((i + 1) * 1000) / 30),
        approved: false,
      })),
    );
    const [picture, audio] = streams(output);
    expect(picture.nb_frames).toBe("200");
    expect(Number(audio.duration)).toBeCloseTo(200 / 30, 3);
  }, 20_000);

  test("rejects local playlists, invalid ranges, failed reassembly and mid-render cancellation without leaving files", async () => {
    const path = video(join(dir, "source.mov"), "testsrc2=s=320x180:r=30:d=4");
    const list = join(dir, "list.mp4");
    await writeFile(list, "ffconcat version 1.0\nfile source.mov\n");
    await expect(studioDurationMs(list)).rejects.toThrow();
    const job = { ...request, output, clips: [{ path, label: "Shot" }] };
    for (const startMs of [-1, Number.NaN, 4000]) {
      await expect(renderStudioVideo({ ...job, clips: [{ path, label: "Bad", startMs }] })).rejects.toThrow("range");
    }
    await expect(renderStudioVideo({ ...job, clips: [...job.clips, { path: list, label: "Bad" }] })).rejects.toThrow();
    const controller = new AbortController();
    const pending = renderStudioVideo({ ...job, signal: controller.signal });
    setTimeout(() => controller.abort(new Error("Cancelled by editor")), 60);
    await expect(pending).rejects.toThrow("Cancelled by editor");
    expect((await readdir(dir)).sort()).toEqual(["list.mp4", "source.mov"]);
  }, 20_000);
});
