import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfprobe } from "../src/ffmpeg";
import {
  createFfmpegVideoEvidence,
  createFfmpegVideoMeasurer,
  measureBand,
  measureGrid,
  parseLoudnessSummary,
  parseProbe,
  passLayout,
  pictureGraph,
  scaleFitter,
  signatureSimilarity,
  unavailableMeasure,
  VIDEO_ANALYZER_VERSION,
  type VideoMeasure,
  videoEvidenceMarks,
} from "../src/video-analysis";
import { clippingClip, faultyEdit, pillowPython, talkingClip, testFfmpeg, testFfprobe } from "./video-clips";

// A video measured as an editor looks at it (docs/adr/doug-0007-video-review.md, addendum 2026-12-15): numbers, never
// a judgment. The pure parts run everywhere; the measures of real videos need this machine's ffmpeg.

const machine = (files: string[], programs: Record<string, string> = {}) => ({
  exists: (file: string) => files.includes(file),
  which: (name: string) => programs[name] ?? null,
});

test("ffprobe is looked for beside FFMPEG_PATH first, then like ffmpeg", () => {
  const linux = { platform: "linux" as const, execPath: "/opt/d/runtime/bun", argv1: undefined };
  expect(
    findFfprobe({ ...linux, env: { FFMPEG_PATH: "/x/ffmpeg" }, ...machine(["/x/ffprobe"], { ffprobe: "/y" }) }),
  ).toBe("/x/ffprobe");
  expect(
    findFfprobe({ ...linux, env: { FFMPEG_PATH: "/x/ffmpeg" }, ...machine([], { ffprobe: "/usr/bin/ffprobe" }) }),
  ).toBe("/usr/bin/ffprobe");
  expect(findFfprobe({ ...linux, env: {}, ...machine(["/opt/d/bin/ffprobe", "/usr/bin/ffprobe"]) })).toBe(
    "/opt/d/bin/ffprobe",
  );
  expect(findFfprobe({ ...linux, env: {}, ...machine(["/usr/local/bin/ffprobe"]) })).toBe("/usr/local/bin/ffprobe");
  expect(findFfprobe({ ...linux, env: {}, ...machine([]) })).toBeNull();
  const mac = { platform: "darwin" as const, execPath: "/Applications/D.app/bun", argv1: undefined, env: {} };
  expect(findFfprobe({ ...mac, ...machine(["/opt/homebrew/bin/ffprobe"]) })).toBe("/opt/homebrew/bin/ffprobe");
  const windows = { platform: "win32" as const, execPath: "C:\\D\\bun.exe", argv1: undefined };
  expect(
    findFfprobe({
      ...windows,
      env: { FFMPEG_PATH: "C:\\tools\\ffmpeg.exe" },
      ...machine(["C:\\tools\\ffprobe.exe"]),
    }),
  ).toBe("C:\\tools\\ffprobe.exe");
});

test("every frame is measured on a grid with its long side at 192, the bands at three times its scale", () => {
  expect(measureGrid(1080, 1920)).toEqual({ width: 108, height: 192 });
  expect(measureGrid(1920, 1080)).toEqual({ width: 192, height: 108 });
  expect(measureGrid(1080, 1080)).toEqual({ width: 192, height: 192 });
  expect(measureGrid(0, 0)).toEqual({ width: 192, height: 192 });
  const portrait = passLayout(1080, 1920);
  expect(portrait.bandWidth).toBe(324);
  expect(portrait.frameBytes).toBe(324 * (192 + portrait.topRows + portrait.lowRows));
  expect(portrait.topRows % 2).toBe(0);
  expect(portrait.lowRows % 2).toBe(0);
  expect(passLayout(1920, 1080).bandWidth).toBe(576);
  // One graph: the detectors on the grid, the bands from the same decoded frame.
  const graph = pictureGraph(3, portrait, true);
  expect(graph.startsWith("[0:3]split=2")).toBe(true);
  for (const filter of ["scdet=threshold=10", "blackdetect=d=0.04", "freezedetect=n=-50dB:d=0.5", "cropdetect"])
    expect(graph).toContain(filter);
  expect(graph).toContain("metadata=mode=print:file='pipe\\:2':direct=1");
  expect(pictureGraph(0, portrait, false)).not.toContain("scdet");
});

test("ffprobe's JSON: the first picture that isn't cover art, turned as shown, and the first sound", () => {
  const probe = parseProbe({
    streams: [
      { index: 0, codec_type: "video", codec_name: "mjpeg", width: 600, height: 600, disposition: { attached_pic: 1 } },
      {
        index: 1,
        codec_type: "video",
        codec_name: "hevc",
        width: 1920,
        height: 1080,
        avg_frame_rate: "2997/100",
        r_frame_rate: "60/1",
        duration: "12.5",
        pix_fmt: "yuv420p10le",
        side_data_list: [{ rotation: -90 }],
      },
      { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, sample_rate: "48000", duration: "12.48" },
    ],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "12.5", size: "1000", bit_rate: "640" },
  });
  expect(probe?.picture).toMatchObject({ index: 1, codec: "hevc", width: 1080, height: 1920, variable: true });
  expect(probe?.picture?.fps).toBeCloseTo(29.97, 2);
  expect(probe?.audio).toEqual({ index: 2, codec: "aac", channels: 2, sampleRate: 48000, durationMs: 12480 });
  expect(probe).toMatchObject({ durationMs: 12500, sizeBytes: 1000, bitRate: 640 });
  expect(parseProbe({})).toBeNull();
  expect(parseProbe("nope")).toBeNull();
});

test("EBU R128's summary: integrated loudness, range and true peak", () => {
  const text = `[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -13.6 LUFS
    Threshold: -23.8 LUFS

  Loudness range:
    LRA:         1.8 LU
    Threshold: -33.7 LUFS
    LRA low:   -14.6 LUFS
    LRA high:  -12.8 LUFS

  True peak:
    Peak:       -2.6 dBFS`;
  expect(parseLoudnessSummary(text)).toEqual({ integratedLufs: -13.6, loudnessRangeLu: 1.8, truePeakDbtp: -2.6 });
  const silent = parseLoudnessSummary("Summary:\n  I: -70.0 LUFS\n  LRA: 0.0 LU\n  Peak: -inf dBFS");
  expect(silent.integratedLufs).toBe(-70);
  expect(silent.truePeakDbtp).toBe(Number.NEGATIVE_INFINITY);
  expect(parseLoudnessSummary("no summary")).toEqual({
    integratedLufs: null,
    loudnessRangeLu: null,
    truePeakDbtp: null,
  });
});

/** A textured grid frame (a face-sized blob over a lit wall), sampled at `scale` around its center plus a move. */
function frame(w: number, h: number, scale = 1, dx = 0, dy = 0): Uint8Array {
  const out = new Uint8Array(w * h);
  const cx = w / 2;
  const cy = h * 0.4;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x - cx) / scale + cx - dx;
      const v = (y - cy) / scale + cy - dy;
      const wall = 90 + 40 * Math.sin(u * 0.31) * Math.cos(v * 0.23) + 25 * Math.sin((u + v) * 0.11);
      const face = 70 * Math.exp(-((u - cx) ** 2 / 300 + (v - cy) ** 2 / 500));
      const eyes = 50 * Math.sin(u * 0.7) * Math.exp(-((v - cy + 8) ** 2) / 20);
      out[y * w + x] = Math.max(0, Math.min(255, Math.round(wall + face + eyes)));
    }
  }
  return out;
}

test("a zoom is told from a move: the scale fits far better than any offset, the background scales too", () => {
  const fitter = scaleFitter(108, 192);
  const before = fitter.pyramid(frame(108, 192));
  const closer = fitter.pyramid(frame(108, 192, 1.2));
  const fit = fitter.fit(before, closer);
  expect(fit).not.toBeNull();
  expect(Math.exp(fit?.lnScale ?? 0)).toBeCloseTo(1.2, 1);
  expect(fit?.gain ?? 0).toBeGreaterThan(0.08);
  const checked = fitter.checkBorder(before, closer, fit as NonNullable<typeof fit>);
  expect(checked.borderShare ?? 0).toBeGreaterThanOrEqual(0.8);

  const wider = fitter.fit(closer, before);
  expect(Math.exp(wider?.lnScale ?? 0)).toBeCloseTo(1 / 1.2, 1);

  // Only moved: no scale explains it better than the offset does.
  const moved = fitter.fit(before, fitter.pyramid(frame(108, 192, 1, 4, 2)));
  expect(Math.abs(moved?.lnScale ?? 0) < Math.log(1.04) || (moved?.gain ?? 0) < 0.03).toBe(true);
});

test("captions: words that stand out, and words on a light background that don't", () => {
  const width = 324;
  const rows = 60;
  /** Vertical strokes two pixels wide, every six, in rows 20–34 over a flat background. */
  const band = (background: number, stroke: number) => {
    const image = new Uint8Array(width * rows).fill(background);
    for (let y = 20; y < 35; y++) for (let x = 10; x < width - 10; x += 6) image.set([stroke, stroke], y * width + x);
    return image;
  };
  const dark = measureBand(band(40, 240), width, 0, rows, 17);
  expect(dark.line).toBeGreaterThan(0.3);
  expect(dark.strongLine).toBeCloseTo(dark.line, 5);
  expect(dark.faintLine).toBe(0);
  const light = measureBand(band(200, 235), width, 0, rows, 17);
  expect(light.line).toBeGreaterThan(0.3);
  expect(light.strongLine).toBe(0);
  expect(light.faintLine).toBeGreaterThan(0.09);
  expect(light.faintBackground).toBe(200);
  const empty = measureBand(new Uint8Array(width * rows).fill(120), width, 0, rows, 17);
  expect(empty).toMatchObject({ line: 0, strongLine: 0, faintLine: 0, bright: 0, median: 120 });

  // Horizontal ceiling grids or lined-paper edges lack vertical letter stems and produce zero text or faint signal.
  const horizontalLines = new Uint8Array(width * rows).fill(80);
  for (const row of [12, 13, 14, 28, 29, 44, 45, 46]) {
    horizontalLines.fill(230, row * width + 20, row * width + width - 20);
  }
  expect(measureBand(horizontalLines, width, 0, rows, 17)).toMatchObject({ line: 0, strongLine: 0, faintLine: 0 });

  // Crisp words at rows 5–19 on dark background must not pair with unrelated bright features at rows 42–56.
  const decoupled = new Uint8Array(width * rows).fill(40);
  for (let y = 5; y < 20; y++) for (let x = 10; x < width - 10; x += 6) decoupled.set([240, 240], y * width + x);
  for (let y = 42; y < 57; y++) decoupled.fill(195, y * width + 16, y * width + width - 16);
  for (const row of [45, 46, 52, 53]) decoupled.fill(230, row * width + 24, row * width + width - 24);
  const split = measureBand(decoupled, width, 0, rows, 17);
  expect(split.line).toBeGreaterThan(0.3);
  expect(split.strongLine).toBeGreaterThan(0.3);
  expect(split.faintLine).toBe(0);
});

test("a shot's signature is alike only to itself and its copies", () => {
  const sig = (values: number[]) => Buffer.from(Int8Array.from(values).buffer).toString("base64");
  const a = sig(Array.from({ length: 256 }, (_, i) => Math.round(40 * Math.sin(i * 0.3))));
  const b = sig(Array.from({ length: 256 }, (_, i) => Math.round(40 * Math.cos(i * 0.7))));
  expect(signatureSimilarity(a, a)).toBeCloseTo(1, 3);
  expect(signatureSimilarity(a, b)).toBeLessThan(0.5);
});

describe("without the tools", () => {
  test("no ffmpeg or no ffprobe: nothing is known, and the measure says why", async () => {
    expect(await createFfmpegVideoMeasurer({ ffmpeg: null, ffprobe: null })("/x.mp4")).toEqual(
      unavailableMeasure("no_ffmpeg"),
    );
    const noProbe = await createFfmpegVideoMeasurer({ ffmpeg: "/usr/bin/ffmpeg", ffprobe: null })("/x.mp4");
    expect(noProbe).toMatchObject({
      coverage: "unavailable",
      gaps: ["no_ffprobe"],
      analyzerVersion: VIDEO_ANALYZER_VERSION,
    });
  });
});

describe.skipIf(!testFfmpeg || !testFfprobe)("measured with this machine's ffmpeg", () => {
  let dir = "";
  const measure = createFfmpegVideoMeasurer({ ffmpeg: testFfmpeg, ffprobe: testFfprobe });
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "video-analysis-test-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a file that isn't a video is unreadable, never measured as empty", async () => {
    const file = join(dir, "not-a-video.mp4");
    await writeFile(file, new Uint8Array(12).fill(7));
    expect(await measure(file)).toMatchObject({ coverage: "unavailable", gaps: ["unreadable"] });
    expect(await measure(join(dir, "missing.mp4"))).toMatchObject({ coverage: "unavailable", gaps: ["unreadable"] });
  });

  test("an edit's faults: the flash between takes, the B-roll used twice, the black frames, no sound", async () => {
    const m = await measure(faultyEdit(dir), { evidence: true });
    expect(m.coverage).toBe("full");
    expect(m.picture).toMatchObject({ width: 270, height: 480, frames: 357 });
    expect(m.durationMs).toBe(11_900);
    expect(m.audio).toBeNull();
    expect(m.avDeltaMs).toBeNull();
    expect(m.cutsMs).toEqual([3000, 4200, 6200, 6600, 8600, 9800, 9900]);
    expect(m.microFlashShots).toEqual([{ startMs: 6200, endMs: 6600, durationMs: 400, hard: true }]);
    expect(m.duplicateShots).toHaveLength(1);
    expect(m.duplicateShots[0]?.uses).toEqual([
      { startMs: 3000, endMs: 4200 },
      { startMs: 8600, endMs: 9800 },
    ]);
    // The pattern's four takes are one setup, the A-roll, and never a duplicate of itself.
    const aRoll = m.shots.filter((s) => s.aRoll).map((s) => s.startMs);
    expect(aRoll).toEqual([0, 4200, 6600, 9900]);
    expect(m.flashes).toEqual([{ kind: "black", startMs: 9800, endMs: 9900, frames: 3 }]);
    expect(m.blacks).toEqual([{ startMs: 9800, endMs: 9900, durationMs: 100 }]);
    // The bars hold still: frozen, but as a still shot is, not a stall.
    expect(m.freezes.every((f) => !f.midShot)).toBe(true);
    expect(m.camera).toEqual([]);
    expect(m.timing).toEqual({ monotonic: true, nonMonotonicAtMs: [], droppedFrames: 0, dropsAtMs: [] });
    // The frames around the cuts and an overview, as JPEG.
    const sheets = m.evidence ?? [];
    expect(sheets.map((s) => s.kind)).toContain("cuts");
    expect(sheets.map((s) => s.kind)).toContain("overview");
    for (const sheet of sheets) expect([...sheet.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  }, 60_000);

  test("the evidence drawn again from its marks, without measuring: the same moments, as JPEG", async () => {
    const file = faultyEdit(dir, "marked");
    const m = await measure(file);
    expect(m.evidence).toBeUndefined();
    const marks = videoEvidenceMarks(m);
    // The flash's two sides and the reused B-roll come first; the other cuts fill the rest.
    expect(marks).toMatchObject({ atMs: [3000, 4200, 6200, 6600, 8600, 9800, 9900], durationMs: 11_900 });
    if (!marks) return;
    expect(marks.fps).toBeCloseTo(30, 1);
    const draw = createFfmpegVideoEvidence({ ffmpeg: testFfmpeg, ffprobe: testFfprobe });
    const sheets = await draw(file, marks);
    expect(sheets.map((s) => s.kind)).toEqual(["cuts", "cuts", "overview"]);
    expect(sheets[0]?.atMs.slice(0, 3)).toEqual([2967, 3000, 3033]);
    expect(sheets[2]?.atMs).toHaveLength(12);
    for (const sheet of sheets) expect([...sheet.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    // Nothing to draw with, or nothing to draw: no sheets, never an error.
    expect(await createFfmpegVideoEvidence({ ffmpeg: null, ffprobe: null })(file, marks)).toEqual([]);
    expect(await draw(join(dir, "missing.mp4"), marks)).toEqual([]);
  }, 60_000);

  test("sound at the top of the scale: loud, its true peak at 0 dBTP", async () => {
    const m = await measure(clippingClip(dir));
    expect(m.audio?.integratedLufs ?? 0).toBeGreaterThan(-5);
    expect(m.audio?.truePeakDbtp ?? -99).toBeGreaterThan(-0.5);
    expect(m.audio?.silentTrack).toBe(false);
    expect(Math.abs(m.avDeltaMs ?? 99)).toBeLessThan(50);
  }, 60_000);

  test("past its deadline or its length, a measure comes back partial, never whole", async () => {
    const file = clippingClip(dir, "short");
    const cut = await measure(file, { maxSeconds: 1 });
    expect(cut.coverage).toBe("partial");
    expect(cut.gaps).toContain("truncated");
    const stopped = new AbortController();
    stopped.abort();
    const aborted: VideoMeasure = await measure(file, { signal: stopped.signal });
    expect(aborted.coverage).not.toBe("full");
  }, 60_000);

  describe.skipIf(!pillowPython())("a real talking head", () => {
    test("held steady: no camera move at all", async () => {
      const m = await measure(await talkingClip(dir, "steady"));
      expect(m.coverage).toBe("full");
      expect(m.cutsMs).toEqual([]);
      expect(m.camera).toEqual([]);
    }, 90_000);

    test("every punch-in and reset laid over it is found, with its scale and time", async () => {
      const m = await measure(
        await talkingClip(dir, "punched", [
          { fromMs: 1500, toMs: 3000, scale: 1.2 },
          { fromMs: 4000, toMs: 5500, scale: 1.25, rampMs: 400 },
          { fromMs: 7500, toMs: 8500, scale: 1.15 },
        ]),
      );
      const moves = m.camera.map((c) => ({ kind: c.kind, atMs: c.atMs, scale: Math.round(c.scaleRatio * 100) / 100 }));
      expect(moves.map((c) => c.kind)).toEqual(["punch_in", "reset", "punch_in", "reset", "punch_in", "reset"]);
      for (const [i, at] of [1500, 3000, 4000, 5500, 7500, 8500].entries())
        expect(Math.abs((moves[i]?.atMs ?? 0) - at)).toBeLessThanOrEqual(100);
      expect(moves[0]?.scale ?? 0).toBeGreaterThan(1.12);
      expect(moves[2]?.scale ?? 0).toBeGreaterThan(1.18);
      expect(moves[4]?.scale ?? 0).toBeGreaterThan(1.1);
      expect(moves[1]?.scale ?? 2).toBeLessThan(0.9);
    }, 90_000);

    /**
     * A clip under a lower-third caption that stays put through every zoom: a line of white words on a dark box,
     * semi-opaque, from 64% to 72% down. It crosses the middle a fit reads, and moves with none of it.
     */
    const captioned = (file: string, name: string, enable?: string) => {
      const suffix = enable ? `:${enable}` : "";
      const words = Array.from(
        { length: 14 },
        (_, i) =>
          `drawbox=x=iw*${(0.12 + i * 0.055).toFixed(3)}:y=ih*0.665:w=iw*0.012:h=ih*0.03:color=white:t=fill${suffix}`,
      );
      const box = `drawbox=x=0:y=ih*0.64:w=iw:h=ih*0.08:color=black@0.78:t=fill${suffix}`;
      const encoders = Bun.spawnSync([testFfmpeg as string, "-hide_banner", "-encoders"]).stdout.toString();
      const codec = /\blibx264\b/.test(encoders)
        ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]
        : ["-c:v", "mpeg4", "-q:v", "3"];
      const out = join(dir, `${name}.mp4`);
      const done = Bun.spawnSync([
        testFfmpeg as string,
        ...["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-vf", [box, ...words].join(",")],
        ...[...codec, "-pix_fmt", "yuv420p", "-c:a", "copy", out],
      ]);
      if (done.exitCode !== 0) throw new Error(`the caption wasn't laid over: ${done.stderr.toString().slice(0, 300)}`);
      return out;
    };

    test("held steady under a caption that stays put: still no camera move", async () => {
      const m = await measure(captioned(await talkingClip(dir, "caption-steady-source"), "caption-steady"));
      expect(m.coverage).toBe("full");
      expect(m.cutsMs).toEqual([]);
      expect(m.camera).toEqual([]);
    }, 90_000);

    test("under a caption that stays put, every punch-in and reset is still found", async () => {
      const source = await talkingClip(dir, "caption-punched-source", [
        { fromMs: 1500, toMs: 3000, scale: 1.25 },
        { fromMs: 4500, toMs: 6000, scale: 1.25 },
        { fromMs: 7500, toMs: 9000, scale: 1.2 },
      ]);
      const m = await measure(captioned(source, "caption-punched"));
      const moves = m.camera.map((c) => ({ kind: c.kind, atMs: c.atMs, scale: Math.round(c.scaleRatio * 100) / 100 }));
      expect(moves.map((c) => c.kind)).toEqual(["punch_in", "reset", "punch_in", "reset", "punch_in", "reset"]);
      for (const [i, at] of [1500, 3000, 4500, 6000, 7500, 9000].entries())
        expect(Math.abs((moves[i]?.atMs ?? 0) - at)).toBeLessThanOrEqual(100);
      for (const i of [0, 2, 4]) expect(moves[i]?.scale ?? 0).toBeGreaterThan(1.15);
      for (const i of [1, 3, 5]) expect(moves[i]?.scale ?? 2).toBeLessThan(0.88);
      // The caption is read as one, and it reads: white words on a dark box.
      expect(m.captionBand?.lowContrast).toEqual([]);
    }, 90_000);

    test("held steady while a lower-third caption box turns on and off mid-shot: still no camera move", async () => {
      const m = await measure(
        captioned(
          await talkingClip(dir, "caption-toggle-source"),
          "caption-toggle",
          "enable='between(t,2,4.5)+between(t,6,8.5)'",
        ),
      );
      expect(m.coverage).toBe("full");
      expect(m.cutsMs).toEqual([]);
      expect(m.camera).toEqual([]);
    }, 90_000);
  });

  test("a lower-third scrim popping on right after a cut on a panning high-contrast scene emits no false reset", async () => {
    const out = join(dir, "scrim-after-cut.mp4");
    const fc = [
      "testsrc2=size=720x1280:rate=30:duration=6",
      "lutyuv=y='clip(val*0.20+14,16,68)':u='clip(val*0.45+48,32,224)':v='clip(val*0.45+89,32,224)'",
      "drawbox=x=60:y=350:w=280:h=470:color=0x1e1006@0.96:t=fill",
      "drawbox=x=370:y=350:w=290:h=470:color=0xe4a848@0.95:t=fill",
      "crop=540:960:'(iw-ow)/2+22*sin(t*0.95)':'(ih-oh)/2+24*cos(t*0.75)'",
      "drawbox=x=36:y=610:w=468:h=78:color=0x0c0c10@0.84:t=fill:enable='between(t,2.1,4.5)'",
      "format=yuv420p[vout]",
    ].join(",");
    const done = Bun.spawnSync([
      testFfmpeg as string,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-filter_complex",
      fc,
      "-map",
      "[vout]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "22",
      "-r",
      "30",
      out,
    ]);
    if (done.exitCode !== 0) throw new Error(`scrim-after-cut failed: ${done.stderr.toString()}`);
    const m = await measure(out);
    expect(m.coverage).toBe("full");
    expect(m.camera).toEqual([]);
  }, 60_000);

  test("full-frame zoom over a smooth upper gradient and textured lower region detects all punch-ins and resets", async () => {
    const out = join(dir, "gradient-upper-zoom.mp4");
    const seg = (dur: number, z: number) => {
      const ow = Math.round(540 / z) & ~1;
      const oh = Math.round(960 / z) & ~1;
      const steps = [
        `color=c=black:s=648x1152:r=30:d=${dur}`,
        "geq=lum='if(lt(Y,668),40+Y*0.22+X*0.08,128+70*sin(X*0.09)*cos(Y*0.09)+35*sin((X+Y)*0.05))':cb=128:cr=128",
        `crop=${ow}:${oh}:(iw-ow)/2:(ih-oh)/2`,
        ...(ow !== 540 || oh !== 960 ? ["scale=540:960:flags=lanczos"] : []),
        "setsar=1",
      ];
      return steps.join(",");
    };
    const fc = `${seg(2, 1)}[v0];${seg(2, 1.2)}[v1];${seg(2, 1)}[v2];${seg(2, 1.12)}[v3];${seg(2, 1)}[v4];[v0][v1][v2][v3][v4]concat=n=5:v=1:a=0,format=yuv420p[vout]`;
    const done = Bun.spawnSync([
      testFfmpeg as string,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-filter_complex",
      fc,
      "-map",
      "[vout]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-r",
      "30",
      out,
    ]);
    if (done.exitCode !== 0) throw new Error(`gradient-upper-zoom failed: ${done.stderr.toString()}`);
    const m = await measure(out);
    expect(m.coverage).toBe("full");
    expect(m.camera.map((c) => c.kind)).toEqual(["punch_in", "reset", "punch_in", "reset"]);
  }, 60_000);

  test("deep frame-by-frame analysis samples every frame, detects lettering & motion-blur events, and draws/redraws native-FPS strips", async () => {
    const out = join(dir, "deep-frame-blur-lettering.mp4");
    const fc = [
      // Textured panning background at 24fps (24000/1001) so static sharp texture contrasts with blurred rapid whip at 1.5-2.0s.
      "color=c=black:s=640x1136:r=24000/1001:d=5",
      "geq=lum='120+70*sin((X+floor(T*40))*0.28)*cos(Y*0.24)':cb=128:cr=128",
      // Simulated motion-blur whip: rapid horizontal pan + directional blur during t=[1.5, 2.0]
      "crop=270:480:'185+110*sin((t-1.5)*6.28)*between(t,1.5,2.0)':'320'",
      "boxblur=luma_radius=5:luma_power=2:enable='between(t,1.5,2.0)'",
      // Kinetic/editorial lower-third caption block from 3.0s to 4.2s on dark scrim (thin 3px vertical strokes like real font glyphs)
      "drawbox=x=18:y=308:w=234:h=40:color=black@0.85:t=fill:enable='between(t,3.0,4.2)'",
      ...Array.from(
        { length: 14 },
        (_, i) => `drawbox=x=${32 + i * 15}:y=320:w=3:h=16:color=white:t=fill:enable='between(t,3.0,4.2)'`,
      ),
      "format=yuv420p[vout]",
    ].join(",");
    const done = Bun.spawnSync([
      testFfmpeg as string,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-filter_complex",
      fc,
      "-map",
      "[vout]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-r",
      "24000/1001",
      out,
    ]);
    if (done.exitCode !== 0) throw new Error(`deep-frame-blur-lettering failed: ${done.stderr.toString()}`);

    const m = await measure(out, { evidence: true, deep: true });
    expect(m.coverage).toBe("full");
    expect(m.frameByFrame?.deep).toBe(true);
    expect(m.frameByFrame?.captionSampleEvery).toBe(1);
    expect(m.frameByFrame?.pairsAnalyzed).toBe((m.picture?.frames ?? 1) - 1);
    expect(m.frameByFrame?.nativeFpsRational).toBe("24000/1001");
    expect((m.letteringEvents ?? []).length).toBeGreaterThanOrEqual(1);
    const captionEv = m.letteringEvents?.find((e) => e.startMs >= 2800 && e.endMs <= 4500);
    expect(captionEv).toBeDefined();
    expect((m.motionBlurEvents ?? []).length).toBeGreaterThanOrEqual(1);
    const blurEv = m.motionBlurEvents?.find((b) => b.endMs >= 1400 && b.startMs <= 2200);
    expect(blurEv).toBeDefined();
    expect(blurEv?.sharpnessDrop ?? 0).toBeGreaterThanOrEqual(0.16);

    const strips = (m.evidence ?? []).filter((s) => s.kind === "strip");
    expect(strips.length).toBeGreaterThanOrEqual(1);
    for (const s of strips) expect([...s.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

    const marks = videoEvidenceMarks(m);
    expect(marks?.deep).toBe(true);
    expect((marks?.stripAtMs ?? []).length).toBeGreaterThanOrEqual(1);
    const redrawn = await createFfmpegVideoEvidence({ ffmpeg: testFfmpeg, ffprobe: testFfprobe })(
      out,
      marks as NonNullable<typeof marks>,
    );
    expect(redrawn.some((s) => s.kind === "strip")).toBe(true);
    for (const s of redrawn) expect([...s.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  }, 60_000);

  test("deep camera ramp measurement avoids log-scale inflation and overlapping ramp splits", async () => {
    const out = join(dir, "smooth-zoom-ramp-deep.mp4");
    const rampFc = [
      "color=c=black:s=540x960:r=30:d=5",
      "geq=lum='120+65*sin(X*0.09)*cos(Y*0.09)+30*sin((X+Y)*0.04)':cb=128:cr=128",
      // Smooth ~1.22x punch-in over 10 frames (frames 36..46), held, then smooth reset over 10 frames (84..94)
      "zoompan=z='if(lt(in,36),1,if(lt(in,46),1+0.22*((in-36)/10),if(lt(in,84),1.22,if(lt(in,94),1.22-0.22*((in-84)/10),1))))':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=270x480:fps=30",
      "format=yuv420p[vout]",
    ].join(",");
    const done = Bun.spawnSync([
      testFfmpeg as string,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-filter_complex",
      rampFc,
      "-map",
      "[vout]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-r",
      "30",
      out,
    ]);
    if (done.exitCode !== 0) throw new Error(`smooth-zoom-ramp-deep failed: ${done.stderr.toString()}`);

    const [mDefault, mDeep] = await Promise.all([measure(out), measure(out, { deep: true })]);
    const defChanges = mDefault.camera.filter((c) => c.kind === "punch_in" || c.kind === "reset");
    const deepChanges = mDeep.camera.filter((c) => c.kind === "punch_in" || c.kind === "reset");
    expect(defChanges.length).toBeGreaterThanOrEqual(2);
    expect(deepChanges.map((c) => c.kind)).toEqual(["punch_in", "reset"]);
    for (let i = 1; i < deepChanges.length; i++) {
      expect((deepChanges[i] as (typeof deepChanges)[number]).atMs).toBeGreaterThanOrEqual(
        (deepChanges[i - 1] as (typeof deepChanges)[number]).endMs,
      );
    }
    const defPunch = defChanges.find((c) => c.kind === "punch_in");
    const deepPunch = deepChanges.find((c) => c.kind === "punch_in");
    expect(deepPunch?.scaleRatio ?? 0).toBeGreaterThan(1.08);
    expect(deepPunch?.scaleRatio ?? 99).toBeLessThan(1.35);
    if (defPunch && deepPunch) {
      expect(Math.abs(deepPunch.scaleRatio - defPunch.scaleRatio)).toBeLessThan(0.12);
    }
  }, 60_000);

  test("coalesces 6-frame smooth zoom and reset in both deep and default modes, clamps end-of-video cached strips, and samples 120fps frame-by-frame", async () => {
    // 1. Six-frame linear zoom (frames 25..31) and reset (frames 70..76) at 30 fps.
    const sixFramePath = join(dir, "six-frame-zoom-ramp.mp4");
    const sixFc = [
      "color=c=black:s=540x960:r=30:d=4",
      "geq=lum='120+65*sin(X*0.09)*cos(Y*0.09)+30*sin((X+Y)*0.04)':cb=128:cr=128",
      "zoompan=z='if(lt(in,25),1,if(lt(in,31),1+0.24*((in-25)/6),if(lt(in,70),1.24,if(lt(in,76),1.24-0.24*((in-70)/6),1))))':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=270x480:fps=30",
      "format=yuv420p[vout]",
    ].join(",");
    const sixDone = Bun.spawnSync([
      testFfmpeg as string,
      ...["-hide_banner", "-loglevel", "error", "-y", "-filter_complex", sixFc, "-map", "[vout]"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-r", "30", sixFramePath],
    ]);
    if (sixDone.exitCode !== 0) throw new Error(`six-frame-zoom-ramp failed: ${sixDone.stderr.toString()}`);

    const [sixDefault, sixDeep] = await Promise.all([measure(sixFramePath), measure(sixFramePath, { deep: true })]);
    for (const m of [sixDefault, sixDeep]) {
      const changes = m.camera.filter((c) => c.kind === "punch_in" || c.kind === "reset");
      expect(changes.map((c) => c.kind)).toEqual(["punch_in", "reset"]);
      expect(changes[0]?.scaleRatio ?? 0).toBeGreaterThan(1.12);
      expect(changes[1]?.scaleRatio ?? 2).toBeLessThan(0.9);
    }

    // 2. End-of-video strip clamping: punch right near the end of a 4-second 30 fps clip (frame 118).
    const tailPath = join(dir, "tail-punch-clamp.mp4");
    const tailFc = [
      "color=c=black:s=540x960:r=30:d=4",
      "geq=lum='120+65*sin(X*0.09)*cos(Y*0.09)+30*sin((X+Y)*0.04)':cb=128:cr=128",
      "zoompan=z='if(lt(in,117),1,1.22)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=270x480:fps=30",
      "format=yuv420p[vout]",
    ].join(",");
    const tailDone = Bun.spawnSync([
      testFfmpeg as string,
      ...["-hide_banner", "-loglevel", "error", "-y", "-filter_complex", tailFc, "-map", "[vout]"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-r", "30", tailPath],
    ]);
    if (tailDone.exitCode !== 0) throw new Error(`tail-punch-clamp failed: ${tailDone.stderr.toString()}`);

    const tailMeasured = await measure(tailPath, { evidence: true, deep: true });
    const tailMarks = videoEvidenceMarks(tailMeasured);
    expect(tailMarks?.frames).toBe(120);
    const draw = createFfmpegVideoEvidence({ ffmpeg: testFfmpeg, ffprobe: testFfprobe });
    const cachedSheets = await draw(tailPath, tailMarks as NonNullable<typeof tailMarks>);
    const stripSheets = cachedSheets.filter((s) => s.kind === "strip");
    expect(stripSheets.length).toBeGreaterThanOrEqual(1);
    for (const s of stripSheets) {
      expect(s.atMs.length % 8).toBe(0);
      expect(Math.max(...s.atMs)).toBeLessThan(4000);
    }
    const lastStrip = stripSheets[stripSheets.length - 1] as NonNullable<(typeof stripSheets)[number]>;
    // Decode cached strip image and assert bottom-right quarter (last tiles) is textured picture, not black filler.
    const stripJpg = join(dir, "cached-tail-strip.jpg");
    await writeFile(stripJpg, lastStrip.bytes);
    const grayProc = Bun.spawnSync([
      testFfmpeg as string,
      ...["-hide_banner", "-loglevel", "error", "-i", stripJpg, "-vf", "crop=iw/2:ih/2:iw/2:ih/2,format=gray"],
      ...["-f", "rawvideo", "-"],
    ]);
    const tailQuarter = grayProc.stdout;
    expect(tailQuarter.length).toBeGreaterThan(0);
    const meanTailLuma = tailQuarter.reduce((a, b) => a + b, 0) / tailQuarter.length;
    expect(meanTailLuma).toBeGreaterThan(40);

    // 2b. Last-frame cut/evidence clamping: cut landing on frame 119 (very last frame of 4s 30fps clip) produces zero black tiles in live OR cached cuts sheet.
    const eofPath = join(dir, "eof-cut-119.mp4");
    const eofFc = [
      "[0:v]geq=lum='120+60*sin(X*0.09)*cos(Y*0.09)':cb=128:cr=128,trim=end_frame=119,setpts=PTS-STARTPTS[a]",
      "[0:v]geq=lum='210+35*cos(X*0.14)*sin(Y*0.14)':cb=90:cr=160,trim=start_frame=119:end_frame=120,setpts=PTS-STARTPTS[b]",
      "[a][b]concat=n=2:v=1:a=0,format=yuv420p[vout]",
    ].join(";");
    const eofDone = Bun.spawnSync([
      testFfmpeg as string,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=270x480:r=30:d=4",
      "-filter_complex",
      eofFc,
      "-map",
      "[vout]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-r",
      "30",
      eofPath,
    ]);
    if (eofDone.exitCode !== 0) throw new Error(`eof-cut-119 failed: ${eofDone.stderr.toString()}`);
    const eofMeasured = await measure(eofPath, { evidence: true, deep: false });
    expect(eofMeasured.cutsMs.some((t) => t >= 3900)).toBe(true);
    const liveEofCuts = (eofMeasured.evidence ?? []).find((s) => s.kind === "cuts");
    expect(liveEofCuts).toBeDefined();
    expect(Math.max(...(liveEofCuts?.atMs ?? []))).toBeLessThan(4000);
    const eofMarks = videoEvidenceMarks(eofMeasured);
    const cachedEofCuts = (await draw(eofPath, eofMarks as NonNullable<typeof eofMarks>)).find(
      (s) => s.kind === "cuts",
    );
    expect(cachedEofCuts).toBeDefined();
    for (const [label, sheet] of [
      ["live", liveEofCuts],
      ["cached", cachedEofCuts],
    ] as const) {
      if (!sheet) throw new Error(`missing ${label} eof cuts sheet`);
      const jpgPath = join(dir, `eof-cuts-${label}.jpg`);
      await writeFile(jpgPath, sheet.bytes);
      const thirdTile = Bun.spawnSync([
        testFfmpeg as string,
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        jpgPath,
        "-vf",
        "crop=iw/3:ih:2*iw/3:0,format=gray",
        "-f",
        "rawvideo",
        "-",
      ]);
      const pixels = thirdTile.stdout;
      expect(pixels.length).toBeGreaterThan(0);
      const meanThird = pixels.reduce((a, b) => a + b, 0) / pixels.length;
      expect(meanThird).toBeGreaterThan(40);
    }

    // 3. 120 fps deep mode samples 100% of frames (`captionSampleEvery === 1` and all ~120 frames decoded).
    const fastPath = join(dir, "high-fps-deep.mp4");
    const fastDone = Bun.spawnSync([
      testFfmpeg as string,
      ...["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=270x480:r=120:d=1"],
      ...["-vf", "geq=lum='120+60*sin(X*0.1)*cos(Y*0.1)':cb=128:cr=128,format=yuv420p"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-r", "120", fastPath],
    ]);
    if (fastDone.exitCode !== 0) throw new Error(`high-fps-deep failed: ${fastDone.stderr.toString()}`);
    const m120 = await measure(fastPath, { deep: true });
    expect(m120.frameByFrame?.deep).toBe(true);
    expect(m120.frameByFrame?.totalFrames).toBeGreaterThanOrEqual(118);
    expect(m120.frameByFrame?.captionSampleEvery).toBe(1);
    expect(m120.frameByFrame?.pairsAnalyzed).toBe((m120.frameByFrame?.totalFrames ?? 1) - 1);
  }, 90_000);

  test("catches ultra-faint near-white, compact unsafe top/bottom white, chromatic low-contrast, and ignores horizontally decoupled bars", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sony-r9-p0-"));
    try {
      const font = Bun.spawnSync(["fc-match", "-f", "%{file}", "DejaVu Sans"]).stdout.toString().trim();
      const mk = (name: string, vf: string) => {
        const out = join(dir, name);
        const done = Bun.spawnSync([
          testFfmpeg as string,
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x181c22:s=540x960:r=30:d=1.5",
          "-f",
          "lavfi",
          "-i",
          "sine=f=440:r=48000:d=1.5",
          "-vf",
          vf,
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          out,
        ]);
        if (done.exitCode !== 0) throw new Error(`${name} failed: ${done.stderr.toString()}`);
        return out;
      };
      const simD2 = mk(
        "sim-d2.mp4",
        `drawbox=x=20:y=624:w=500:h=160:color=0xd2d2d2@1.0:t=fill,drawtext=fontfile='${font}':text='Sim':fontsize=24:fontcolor=white:x=(w-text_w)/2:y=690`,
      );
      const minhaF5 = mk(
        "minha-f5.mp4",
        `drawbox=x=20:y=624:w=500:h=160:color=0xf5f5f5@1.0:t=fill,drawtext=fontfile='${font}':text='Minha experiencia':fontsize=32:fontcolor=white:x=(w-text_w)/2:y=690`,
      );
      const simTop = mk(
        "sim-top.mp4",
        `drawtext=fontfile='${font}':text='Sim':fontsize=27:fontcolor=white:x=(w-text_w)/2:y=40`,
      );
      const simBot = mk(
        "sim-bot.mp4",
        `drawtext=fontfile='${font}':text='Sim':fontsize=27:fontcolor=white:x=(w-text_w)/2:y=882`,
      );
      const coral8e = mk(
        "coral-8e.mp4",
        `drawbox=x=20:y=624:w=500:h=160:color=0x8e8e8e@1.0:t=fill,drawtext=fontfile='${font}':text='Destaque':fontsize=36:fontcolor=0xff4136:x=(w-text_w)/2:y=690`,
      );
      const hDecoupled = mk(
        "h-decoupled.mp4",
        `drawbox=x=10:y=624:w=220:h=160:color=0x101216@1.0:t=fill,drawbox=x=300:y=624:w=230:h=160:color=0xd8dce2@1.0:t=fill,drawtext=fontfile='${font}':text='Legenda boa':fontsize=36:fontcolor=white:x=22:y=690,drawbox=x=341:y=705:w=194:h=3:color=white@1.0:t=fill`,
      );

      const stripes = mk(
        "moving-stripes.mp4",
        [
          "drawbox=x=60:y=624:w=420:h=160:color=0xd2d2d2:t=fill",
          ...Array.from({ length: 12 }, (_, i) => `drawbox=x=${110 + 10 * i}:y=670:w=3:h=35:color=white:t=fill`),
          "crop=480:960:36*t:0",
        ].join(","),
      );
      // The moving stripes light up even the line detector. No words were drawn.
      const animated = await measure(stripes, { deep: true });
      expect(animated.captionBand?.hasGlyphs).toBe(false);
      expect(animated.captionBand?.band.textFrac).toBeGreaterThan(0.5);
      expect(animated.letteringEvents?.length).toBeGreaterThan(0);
      expect(animated.captionBand?.lowContrast.length).toBeGreaterThan(0);
      expect(animated.captionBand?.lowContrast.some((s) => s.glyphs)).toBe(false);
      for (const file of [simD2, minhaF5, coral8e]) {
        expect((await measure(file)).captionBand?.lowContrast.some((s) => s.glyphs)).toBe(true);
      }
      expect((await measure(simTop)).captionBand?.unsafeText.some((u) => u.band === "top" && u.glyphs)).toBe(true);
      expect((await measure(simBot)).captionBand?.unsafeText.some((u) => u.band === "bottom" && u.glyphs)).toBe(true);
      const clean = await measure(hDecoupled, { evidence: false });
      expect(clean.captionBand?.hasGlyphs).toBe(true);
      expect(clean.captionBand?.lowContrast).toEqual([]);
      expect(clean.captionBand?.unsafeText).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

test("measureBand horizontally decouples crisp dark-side captions from unrelated right-side bright horizontal bars", () => {
  const width = 324;
  const rows = 60;
  const img = new Uint8Array(width * rows).fill(30);
  // Crisp vertical stems on the left (x = 24..120, y = 18..35)
  for (let y = 18; y <= 35; y++) {
    for (let x = 24; x <= 120; x += 4) {
      img[y * width + x] = 245;
    }
  }
  // Light panel + horizontal bar on the far right (x = 210..310, y = 18..35)
  for (let y = 18; y <= 35; y++) {
    for (let x = 210; x <= 310; x++) {
      img[y * width + x] = y >= 25 && y <= 27 ? 240 : 200;
    }
  }
  const m = measureBand(img, width, 0, rows, 17);
  expect(m.line).toBeGreaterThan(0.3);
  expect(m.strongLine).toBeGreaterThan(0.3);
  expect(m.faintLine).toBe(0);
  expect(m.faintBackground).toBe(0);
});

test("measureBand is 100% bit-exact against reference implementation across dark, caption, faint, ultra-faint, bright, border, and tiny frames", () => {
  // Independent verbatim reference of original opening() + measureBand().
  const refPercentile = (hist: Uint32Array, total: number, q: number) => {
    const target = q * total;
    let seen = 0;
    for (let v = 0; v < 256; v++) {
      seen += hist[v] as number;
      if (seen > target) return v;
    }
    return 255;
  };
  const refOpening = (src: Uint8Array, w: number, h: number, r: number) => {
    const pass = (from: Uint8Array, to: Uint8Array, horizontal: boolean, min: boolean) => {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let m = min ? 255 : 0;
          for (let d = -r; d <= r; d++) {
            const v = horizontal
              ? (from[y * w + Math.min(w - 1, Math.max(0, x + d))] as number)
              : (from[Math.min(h - 1, Math.max(0, y + d)) * w + x] as number);
            if (min ? v < m : v > m) m = v;
          }
          to[y * w + x] = m;
        }
      }
    };
    const a = new Uint8Array(w * h);
    const b = new Uint8Array(w * h);
    pass(src, a, true, true);
    pass(a, b, false, true);
    pass(b, a, true, false);
    pass(a, b, false, false);
    return b;
  };
  const refMeasureBand = (image: Uint8Array, width: number, y0: number, y1: number, lineRows: number) => {
    const w = width;
    const h = Math.max(1, y1 - y0);
    const winRows = Math.max(1, Math.min(lineRows, h));
    const minStemRows = Math.min(4, winRows);
    const band = image.subarray(y0 * w, y1 * w);
    const hist = new Uint32Array(256);
    for (let i = 0; i < band.length; i++) hist[band[i] as number] = (hist[band[i] as number] as number) + 1;
    let bright = 0;
    for (let v = 170; v < 256; v++) bright += hist[v] as number;
    const background = refOpening(band, w, h, 3);
    const acrRows = new Uint32Array(h);
    const acrRuns = new Uint32Array(h);
    const strongRows = new Uint32Array(h);
    const strongRuns = new Uint32Array(h);
    const acrMask = new Uint8Array(w * h);
    const faintMask = new Uint8Array(w * h);
    const ufMask = new Uint8Array(w * h);
    const ufRows = new Uint32Array(h);
    let ufTotal = 0;
    for (let y = 0; y < h; y++) {
      const up = Math.max(0, y - 2) * w;
      const down = Math.min(h - 1, y + 2) * w;
      let prevAcr = false;
      let prevStrong = false;
      for (let x = 2; x < w - 2; x++) {
        const i = y * w + x;
        const v = band[i] as number;
        if (v < 200) {
          prevAcr = false;
          prevStrong = false;
          continue;
        }
        const across = v - Math.max(band[i - 2] as number, band[i + 2] as number);
        const along = v - Math.max(band[up + x] as number, band[down + x] as number);
        const under = background[i] as number;
        const isStrong = v - under >= 60;
        const isFaint = !isStrong && under >= 150;
        if (across >= 15) {
          acrMask[i] = 1;
          acrRows[y] = (acrRows[y] as number) + 1;
          if (!prevAcr) acrRuns[y] = (acrRuns[y] as number) + 1;
          prevAcr = true;
          if (isStrong) {
            strongRows[y] = (strongRows[y] as number) + 1;
            if (!prevStrong) strongRuns[y] = (strongRuns[y] as number) + 1;
            prevStrong = true;
          } else prevStrong = false;
        } else {
          prevAcr = false;
          prevStrong = false;
        }
        if ((across >= 15 || along >= 15) && isFaint) faintMask[i] = 1;
        if (v >= 210 && under >= 185 && across >= 3 && v - under >= 3 && v - under < 60) {
          ufMask[i] = 1;
          ufRows[y] = (ufRows[y] as number) + 1;
          ufTotal++;
        }
      }
    }
    const gatedMost = (counts: Uint32Array, runs: Uint32Array) => {
      let sum = 0;
      let stemRows = 0;
      let best = 0;
      for (let y = 0; y < h; y++) {
        sum += counts[y] as number;
        if ((runs[y] as number) >= 3) stemRows++;
        if (y >= winRows) {
          const out = y - winRows;
          sum -= counts[out] as number;
          if ((runs[out] as number) >= 3) stemRows--;
        }
        if (stemRows >= minStemRows && sum > best) best = sum;
      }
      return best / w;
    };
    let acrSum = 0;
    let acrStemRows = 0;
    const colAcr = new Uint32Array(w);
    const colFaint = new Uint32Array(w);
    let bestFaint = 0;
    let bestFaintEnd = -1;
    let bestColMask: Uint8Array | null = null;
    for (let y = 0; y < h; y++) {
      acrSum += acrRows[y] as number;
      if ((acrRuns[y] as number) >= 3) acrStemRows++;
      const rowOff = y * w;
      for (let x = 2; x < w - 2; x++) {
        const idx = rowOff + x;
        if (acrMask[idx]) colAcr[x] = (colAcr[x] as number) + 1;
        if (faintMask[idx]) colFaint[x] = (colFaint[x] as number) + 1;
      }
      if (y >= winRows) {
        const out = y - winRows;
        acrSum -= acrRows[out] as number;
        if ((acrRuns[out] as number) >= 3) acrStemRows--;
        const outOff = out * w;
        for (let x = 2; x < w - 2; x++) {
          const idx = outOff + x;
          if (acrMask[idx]) colAcr[x] = (colAcr[x] as number) - 1;
          if (faintMask[idx]) colFaint[x] = (colFaint[x] as number) - 1;
        }
      }
      if (acrStemRows >= minStemRows && acrSum / w >= 0.3) {
        const coupled = new Uint8Array(w);
        let faintSum = 0;
        for (let x = 2; x < w - 2; x++) {
          if ((colAcr[x] as number) === 0) continue;
          for (let xx = Math.max(2, x - 8); xx <= Math.min(w - 3, x + 8); xx++) coupled[xx] = 1;
        }
        for (let x = 2; x < w - 2; x++) if (coupled[x]) faintSum += colFaint[x] as number;
        if (faintSum > bestFaint) {
          bestFaint = faintSum;
          bestFaintEnd = y;
          bestColMask = coupled;
        }
      }
    }
    let faint = 0;
    const faintBackgrounds = new Uint32Array(256);
    if (bestFaint > 0 && bestFaintEnd >= 0 && bestColMask) {
      const startY = Math.max(0, bestFaintEnd - winRows + 1);
      for (let y = startY; y <= bestFaintEnd; y++) {
        const up = Math.max(0, y - 2) * w;
        const down = Math.min(h - 1, y + 2) * w;
        for (let x = 2; x < w - 2; x++) {
          if (!bestColMask[x]) continue;
          const i = y * w + x;
          const v = band[i] as number;
          if (v < 200) continue;
          const across = v - Math.max(band[i - 2] as number, band[i + 2] as number);
          const along = v - Math.max(band[up + x] as number, band[down + x] as number);
          if (across < 15 && along < 15) continue;
          const under = background[i] as number;
          if (v - under < 60 && under >= 150) {
            faintBackgrounds[under] = (faintBackgrounds[under] as number) + 1;
            faint++;
          }
        }
      }
    }
    let bestUltra = 0;
    let bestUltraBg = 0;
    const minUltraPx = Math.ceil(w * 0.1);
    if (ufTotal >= minUltraPx) {
      const colActive = new Uint32Array(w);
      let winUfPx = 0;
      const patchHist = new Uint32Array(256);
      const ufBgHist = new Uint32Array(256);
      for (let y = 0; y < h; y++) {
        winUfPx += ufRows[y] as number;
        const rowOff = y * w;
        for (let x = 2; x < w - 2; x++) if (ufMask[rowOff + x]) colActive[x] = (colActive[x] as number) + 1;
        if (y >= winRows) {
          const out = y - winRows;
          winUfPx -= ufRows[out] as number;
          const outOff = out * w;
          for (let x = 2; x < w - 2; x++) if (ufMask[outOff + x]) colActive[x] = (colActive[x] as number) - 1;
        }
        if (winUfPx < minUltraPx) continue;
        const startY = Math.max(0, y - winRows + 1);
        let x = 2;
        while (x < w - 2) {
          if ((colActive[x] as number) === 0) {
            x++;
            continue;
          }
          const c0 = x;
          let c1 = x;
          let gap = 0;
          x++;
          while (x < w - 2) {
            if ((colActive[x] as number) > 0) {
              c1 = x;
              gap = 0;
            } else {
              gap++;
              if (gap > 8) break;
            }
            x++;
          }
          const xw = c1 - c0 + 1;
          let px = 0;
          let sr = 0;
          let r0 = y;
          let r1 = startY;
          ufBgHist.fill(0);
          for (let yy = startY; yy <= y; yy++) {
            let rowHit = false;
            const off = yy * w;
            for (let cx = c0; cx <= c1; cx++) {
              if (ufMask[off + cx]) {
                px++;
                rowHit = true;
                const u = background[off + cx] as number;
                ufBgHist[u] = (ufBgHist[u] as number) + 1;
              }
            }
            if (rowHit) {
              sr++;
              if (yy < r0) r0 = yy;
              if (yy > r1) r1 = yy;
            }
          }
          if (sr < 6 || px < minUltraPx || px / xw < 1.0) continue;
          patchHist.fill(0);
          const py0 = Math.max(0, r0 - 3);
          const py1 = Math.min(h - 1, r1 + 3);
          const px0 = Math.max(0, c0 - 3);
          const px1 = Math.min(w - 1, c1 + 3);
          let patchTotal = 0;
          for (let yy = py0; yy <= py1; yy++) {
            const off = yy * w;
            for (let cx = px0; cx <= px1; cx++) {
              const val = band[off + cx] as number;
              patchHist[val] = (patchHist[val] as number) + 1;
              patchTotal++;
            }
          }
          const p05 = refPercentile(patchHist, patchTotal, 0.05);
          const med = refPercentile(patchHist, patchTotal, 0.5);
          const p95 = refPercentile(patchHist, patchTotal, 0.95);
          if (p05 >= 170 && p95 - med >= 5 && p95 - med > med - p05) {
            const density = px / w;
            if (density > bestUltra) {
              bestUltra = density;
              bestUltraBg = refPercentile(ufBgHist, px, 0.5);
            }
          }
        }
      }
    }
    const total = band.length;
    return {
      median: refPercentile(hist, total, 0.5),
      p90: refPercentile(hist, total, 0.9),
      bright: total ? bright / total : 0,
      line: gatedMost(acrRows, acrRuns),
      strongLine: gatedMost(strongRows, strongRuns),
      faintLine: bestFaint / w,
      faintBackground: faint ? refPercentile(faintBackgrounds, faint, 0.5) : 0,
      ultraFaintLine: bestUltra,
      ultraFaintBackground: bestUltraBg,
    };
  };

  let seed = 0x12345678;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  const cases: { name: string; img: Uint8Array; w: number; y0: number; y1: number; lineRows: number }[] = [];

  // 1. Dark frame with pixels in 170..199 (bright > 0, captionWhite === 0).
  const midBright = new Uint8Array(120 * 40);
  for (let i = 0; i < midBright.length; i++) midBright[i] = 170 + (i % 30);
  cases.push({ name: "midBright-no-caption-white", img: midBright, w: 120, y0: 0, y1: 40, lineRows: 12 });

  // 2. Crisp captions + border strokes within 0..3 px of all four edges.
  const borderImg = new Uint8Array(120 * 48).fill(35);
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 120; x += 4) {
      if (y < 8 || y >= 40 || x < 10 || x >= 110) borderImg[y * 120 + x] = 245;
    }
  }
  cases.push({ name: "border-edge-strokes", img: borderImg, w: 120, y0: 0, y1: 48, lineRows: 10 });
  cases.push({ name: "border-subband", img: borderImg, w: 120, y0: 5, y1: 43, lineRows: 9 });

  // 3. Faint + ultra-faint light-background strokes (triggers faint coupling & ultra-faint cluster scan).
  const faintImg = new Uint8Array(160 * 50).fill(195);
  for (let y = 10; y < 28; y++) {
    for (let x = 8; x < 150; x += 5) {
      faintImg[y * 160 + x] = 235;
      faintImg[y * 160 + x + 1] = 235;
    }
  }
  const ufImg = new Uint8Array(160 * 50).fill(215);
  for (let y = 12; y < 26; y++) {
    for (let x = 16; x < 140; x += 4) ufImg[y * 160 + x] = 228;
  }
  cases.push({ name: "faint-captions", img: faintImg, w: 160, y0: 0, y1: 50, lineRows: 14 });
  cases.push({ name: "ultra-faint-captions", img: ufImg, w: 160, y0: 0, y1: 50, lineRows: 14 });

  // 4. All-bright flat and noisy frames.
  const flatBright = new Uint8Array(100 * 36).fill(230);
  const noisyBright = new Uint8Array(100 * 36);
  for (let i = 0; i < noisyBright.length; i++) noisyBright[i] = 200 + (nextRand() % 56);
  cases.push({ name: "all-bright-flat", img: flatBright, w: 100, y0: 0, y1: 36, lineRows: 12 });
  cases.push({ name: "all-bright-noisy", img: noisyBright, w: 100, y0: 0, y1: 36, lineRows: 12 });

  // 5. Tiny dimensions (w < 7, w === 7, h < 7) including w = 1..9 and h = 1..8.
  for (const w of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    for (const h of [1, 2, 3, 6, 7, 8]) {
      const tiny = new Uint8Array(w * h);
      for (let i = 0; i < tiny.length; i++) tiny[i] = nextRand() % 256;
      cases.push({ name: `tiny-${w}x${h}`, img: tiny, w, y0: 0, y1: h, lineRows: 4 });
    }
  }

  // 6. Larger frame followed by smaller frames (ensures reused scratch buffers never leak stale state).
  const large = new Uint8Array(324 * 96);
  for (let i = 0; i < large.length; i++) large[i] = nextRand() % 256;
  cases.push({ name: "large-random", img: large, w: 324, y0: 0, y1: 96, lineRows: 17 });
  cases.push({
    name: "small-after-large-dark",
    img: new Uint8Array(40 * 20).fill(50),
    w: 40,
    y0: 0,
    y1: 20,
    lineRows: 8,
  });
  cases.push({ name: "faint-after-large", img: faintImg, w: 160, y0: 0, y1: 50, lineRows: 14 });

  for (const c of cases) {
    const got = measureBand(c.img, c.w, c.y0, c.y1, c.lineRows);
    const want = refMeasureBand(c.img, c.w, c.y0, c.y1, c.lineRows);
    expect({ case: c.name, ...got }).toEqual({ case: c.name, ...want });
  }
});
