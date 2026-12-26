import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfmpeg } from "./ffmpeg";

/**
 * A picture cut into pieces of the same size, in order: a continuous carousel's slides from one panoramic photo
 * (`panorama` blocks, ADR 0113). Each piece is a rectangle of the original's own pixels, scaled to `size` and written
 * as a JPEG, so the slides join where the photo did.
 */
export interface PictureRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type CutPicture = (
  picture: Uint8Array,
  pieces: readonly PictureRect[],
  size: { width: number; height: number },
) => Promise<Uint8Array[]>;

/** One ffmpeg call's longest wait. */
const STEP_TIMEOUT_MS = 60_000;

function pieceFilter(piece: PictureRect, size: { width: number; height: number }): string {
  const whole = (n: number) => Math.max(0, Math.round(n));
  return `crop=${Math.max(1, whole(piece.w))}:${Math.max(1, whole(piece.h))}:${whole(piece.x)}:${whole(piece.y)},scale=${size.width}:${size.height}:flags=lanczos`;
}

/** ffmpeg's arguments for one piece of `input`, scaled to `size`, written to `output` as a JPEG. */
export function pieceArgs(
  input: string,
  piece: PictureRect,
  size: { width: number; height: number },
  output: string,
): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    "-frames:v",
    "1",
    "-vf",
    pieceFilter(piece, size),
    "-q:v",
    "2",
    "-threads",
    "2",
    output,
  ];
}

/** ffmpeg's arguments for cutting all `pieces` of `input` in one pass, each written to its path in `outputs`. */
export function piecesArgs(
  input: string,
  pieces: readonly PictureRect[],
  size: { width: number; height: number },
  outputs: readonly string[],
): string[] {
  if (pieces.length === 1) {
    return pieceArgs(input, pieces[0] as PictureRect, size, outputs[0] as string);
  }
  const splitOut = pieces.map((_, i) => `[s${i}]`).join("");
  const chains = pieces.map((piece, i) => `[s${i}]${pieceFilter(piece, size)}[o${i}]`);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    "-filter_complex",
    `[0:v]split=${pieces.length}${splitOut};${chains.join(";")}`,
  ];
  for (let i = 0; i < pieces.length; i++) {
    args.push("-map", `[o${i}]`, "-frames:v", "1", "-q:v", "2", "-threads", "2", outputs[i] as string);
  }
  return args;
}

/** ffmpeg on this server, or null: without it a carousel can't be exported here. */
export function createFfmpegPictureCut(binary = findFfmpeg()): CutPicture | null {
  if (!binary) return null;
  return async (picture, pieces, size) => {
    if (pieces.length === 0) return [];
    const dir = await mkdtemp(join(tmpdir(), "cut-"));
    try {
      const input = join(dir, "in");
      await writeFile(input, picture);
      const files = pieces.map((_, i) => join(dir, `p${i}.jpg`));
      const proc = Bun.spawn([binary, ...piecesArgs(input, pieces, size, files)], {
        stdout: "ignore",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), STEP_TIMEOUT_MS);
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]).finally(() =>
        clearTimeout(timer),
      );
      if (code !== 0) {
        const label = pieces.length === 1 ? "slide 1" : `${pieces.length} slides`;
        throw new Error(`ffmpeg couldn't cut ${label}: ${err.trim().slice(0, 200)}`);
      }
      const read = await Promise.all(
        files.map((file) =>
          readFile(file).then(
            (b) => (b.byteLength > 0 ? new Uint8Array(b) : null),
            () => null,
          ),
        ),
      );
      const out: Uint8Array[] = [];
      for (let i = 0; i < read.length; i++) {
        const bytes = read[i];
        if (!bytes) throw new Error(`ffmpeg couldn't cut slide ${i + 1}: ${err.trim().slice(0, 200)}`);
        out.push(bytes);
      }
      return out;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
