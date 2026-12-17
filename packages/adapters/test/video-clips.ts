import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

/*
 * Real videos for the tests that measure them (docs/adr/doug-0007-video-review.md, addendum 2026-12-15), made on the
 * spot with this machine's ffmpeg: nothing recorded is kept in the repository. Without ffmpeg those tests skip, as
 * the CI's runners have none.
 */

export const testFfmpeg = Bun.which("ffmpeg");
export const testFfprobe = Bun.which("ffprobe");

/** The web app's own preview of a talking-head edit: a real face, its framing and its captions, in animated WebP. */
export const TALKING_PREVIEW = join(
  import.meta.dir,
  "../../../apps/web/public/video-templates/edit-falando-premium.webp",
);

/** A digital zoom laid over the talking head: `scale` from `fromMs` (reached over `rampMs`) until `toMs`. */
export interface Zoom {
  fromMs: number;
  toMs: number;
  scale: number;
  rampMs?: number;
}

/**
 * This ffmpeg can't decode an animated WebP; Python's Pillow can. Its frames 4 to 56 hold one framing (the preview's
 * own punch-in and reset are at its ends), played forward and back six times: a steady talking head of 10.6 s.
 */
const TALKING_SCRIPT = `
import json, sys
from PIL import Image, ImageSequence
src, out, zooms = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
frames = [f.convert("RGB").copy() for f in ImageSequence.Iterator(Image.open(src))][4:57]
clip = []
for i in range(6):
    clip.extend(frames if i % 2 == 0 else frames[::-1])
w, h = clip[0].size
def scale_at(ms):
    for z in zooms:
        if z["fromMs"] <= ms < z["toMs"]:
            ramp = z.get("rampMs", 0)
            if ramp and ms < z["fromMs"] + ramp:
                return 1 + (z["scale"] - 1) * (ms - z["fromMs"]) / ramp
            return z["scale"]
    return 1.0
for i, f in enumerate(clip):
    s = scale_at(i * 1000 / 30)
    if s != 1.0:
        cw, ch = w / s, h / s
        x0, y0 = (w - cw) / 2, (h - ch) * 0.4
        f = f.resize((w, h), Image.LANCZOS, box=(x0, y0, x0 + cw, y0 + ch))
    f.save(f"{out}/{i:04d}.png")
`;

let pillow: string | null | undefined;

/** A Python that has Pillow; null: none here. */
export function pillowPython(): string | null {
  if (pillow !== undefined) return pillow;
  const python = Bun.which("python3");
  pillow =
    python && Bun.spawnSync([python, "-c", "import PIL.Image, PIL.ImageSequence"]).exitCode === 0 ? python : null;
  return pillow;
}

/** H.264 where this ffmpeg has it, else its own MPEG-4 encoder. */
function videoCodec(): string[] {
  const encoders = Bun.spawnSync([testFfmpeg as string, "-hide_banner", "-encoders"]).stdout.toString();
  return /\blibx264\b/.test(encoders)
    ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]
    : ["-c:v", "mpeg4", "-q:v", "3"];
}

function run(args: string[], what: string) {
  const done = Bun.spawnSync([testFfmpeg as string, "-hide_banner", "-loglevel", "error", "-y", ...args]);
  if (done.exitCode !== 0) throw new Error(`this ffmpeg can't make ${what}: ${done.stderr.toString().slice(0, 300)}`);
}

/** The talking head (with a steady tone under it), with `zooms` laid over it. */
export async function talkingClip(dir: string, name: string, zooms: Zoom[] = []): Promise<string> {
  const python = pillowPython();
  if (!python || !testFfmpeg) throw new Error("talkingClip needs ffmpeg and Python's Pillow");
  const frames = join(dir, `${name}-frames`);
  await mkdir(frames, { recursive: true });
  const made = Bun.spawnSync([python, "-c", TALKING_SCRIPT, TALKING_PREVIEW, frames, JSON.stringify(zooms)]);
  if (made.exitCode !== 0) throw new Error(`the frames weren't made: ${made.stderr.toString().slice(0, 300)}`);
  const file = join(dir, `${name}.mp4`);
  run(
    [
      "-framerate",
      "30",
      "-i",
      join(frames, "%04d.png"),
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=48000",
      "-shortest",
      ...videoCodec(),
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      file,
    ],
    name,
  );
  await rm(frames, { recursive: true, force: true });
  return file;
}

/**
 * An edit with the faults an editor's eye catches, and no sound: a test pattern as the A-roll (9 s in four takes),
 * colour bars as a B-roll used twice, a 0.4 s flash of another picture between two takes, and three black frames.
 *
 * Its shots: A 0–3 s, B 3–4.2, A 4.2–6.2, flash 6.2–6.6, A 6.6–8.6, B 8.6–9.8, black 9.8–9.9, A 9.9–11.9.
 */
export function faultyEdit(dir: string, name = "faulty"): string {
  if (!testFfmpeg) throw new Error("faultyEdit needs ffmpeg");
  const file = join(dir, `${name}.mp4`);
  const size = "270x480";
  run(
    [
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${size}:rate=30:duration=9`,
      "-f",
      "lavfi",
      "-i",
      `smptebars=size=${size}:rate=30:duration=1.2`,
      "-f",
      "lavfi",
      "-i",
      `rgbtestsrc=size=${size}:rate=30:duration=0.4`,
      "-f",
      "lavfi",
      "-i",
      `color=c=black:size=${size}:rate=30:duration=0.1`,
      "-filter_complex",
      [
        "[0]split=4[a0][a1][a2][a3]",
        "[a0]trim=0:3,setpts=PTS-STARTPTS[s1]",
        "[a1]trim=3:5,setpts=PTS-STARTPTS[s3]",
        "[a2]trim=5:7,setpts=PTS-STARTPTS[s5]",
        "[a3]trim=7:9,setpts=PTS-STARTPTS[s8]",
        "[1]split=2[b0][b1]",
        "[s1][b0][s3][2][s5][b1][3][s8]concat=n=8:v=1:a=0,format=yuv420p[v]",
      ].join(";"),
      "-map",
      "[v]",
      ...videoCodec(),
      file,
    ],
    name,
  );
  return file;
}

/** Two seconds of picture over a full-scale tone: loud and at the very top of the scale. */
export function clippingClip(dir: string, name = "clipping"): string {
  if (!testFfmpeg) throw new Error("clippingClip needs ffmpeg");
  const file = join(dir, `${name}.mov`);
  run(
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=270x480:rate=30:duration=2",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc=0.999*sin(2*PI*997*t):s=48000:d=2",
      ...videoCodec(),
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "pcm_s16le",
      file,
    ],
    name,
  );
  return file;
}
