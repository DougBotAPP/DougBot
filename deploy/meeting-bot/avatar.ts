import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Where the official DougBot icon PNG may be: `MEETING_LOGO_PNG`, beside this file, or the web app's in a checkout. */
export function dougBotLogoPngCandidates(): string[] {
  return [
    process.env.MEETING_LOGO_PNG ?? "",
    join(import.meta.dir, "assets", "dougbot-logo.png"),
    join(import.meta.dir, "..", "..", "apps", "web", "public", "icon-512.png"),
  ].filter(Boolean);
}

/** The first official logo PNG that exists, or null. */
export function findDougBotLogoPng(candidates: readonly string[] = dougBotLogoPngCandidates()): string | null {
  return candidates.find((p) => existsSync(p)) ?? null;
}

/**
 * Generates a static 1 FPS Y4M (640x360) virtual camera asset displaying the official
 * DougBot mark on a dark stage for `--use-file-for-fake-video-capture` (docs/adr/doug-0126-meeting-bot.md).
 *
 * The official app icon PNG (`assets/dougbot-logo.png`, the same file as `apps/web/public/icon-512.png`) is
 * composited by `ffmpeg` onto a `#0a0a0a` 640x360 frame with rounded corners (docs/adr/doug-0127-meetings-hub.md).
 * When the PNG is missing, or `ffmpeg` can't read it, a procedural PPM badge (`#9cfa05` squircle, `#0a0a0a` Doug
 * silhouette with white eyes) is drawn instead, so minimal containers still get a camera (~10-20 MB/h at 1 FPS).
 */

const WIDTH = 640;
const HEIGHT = 360;

const PPM_HEADER = Buffer.from(`P6\n${WIDTH} ${HEIGHT}\n255\n`, "ascii");

/** Precomputed X-axis squared distances for the radial glow (`(x - cx) / 220`)^2 across the 640px row. */
const DX_GLOW_SQ = (() => {
  const arr = new Float64Array(WIDTH);
  const cx = WIDTH / 2;
  const invRx = 1 / 220;
  for (let x = 0; x < WIDTH; x++) {
    const dx = (x - cx) * invRx;
    arr[x] = dx * dx;
  }
  return arr;
})();

/** Draws a crisp 640x360 PPM buffer with the DougBot badge centered on the dark canvas. */
export function renderDougBotCameraPpm(): Uint8Array {
  const headerLen = PPM_HEADER.length;
  const out = new Uint8Array(headerLen + WIDTH * HEIGHT * 3);
  out.set(PPM_HEADER, 0);

  const cx = WIDTH / 2;
  const cy = HEIGHT / 2;
  const invRy = 1 / 140;

  for (let y = 0; y < HEIGHT; y++) {
    const rowStart = headerLen + y * WIDTH * 3;
    const dyGlow = (y - cy) * invRy;
    const dyGlowSq = dyGlow * dyGlow;

    // Rows completely outside the glow ellipse and all foreground shapes are flat `#0a0a0a`.
    const inOuterY = y >= cy - 72 && y <= cy + 72;
    const inDotY = y >= cy + 99 && y <= cy + 109;
    const inBarY = y >= cy + 101 && y <= cy + 107;
    if (dyGlowSq >= 1 && !inOuterY && !inDotY && !inBarY) {
      out.fill(10, rowStart, rowStart + WIDTH * 3);
      continue;
    }

    // Hoist per-row rounded-rect Y terms outside the inner X loop.
    const outerDy = inOuterY ? Math.max(Math.abs(y - cy) - 38, 0) : 0;
    const outerDySq = outerDy * outerDy;

    const inHeadY = y >= cy - 38 && y <= cy + 50;
    const headDy = inHeadY ? Math.max(Math.abs(y - (cy + 6)) - 20, 0) : 0;
    const headDySq = headDy * headDy;

    const inCrestY = y >= cy - 46 && y <= cy - 14;
    const crestDy = inCrestY ? Math.max(Math.abs(y - (cy - 30)) - 6, 0) : 0;
    const crestDySq = crestDy * crestDy;

    const inEyesY = y >= cy - 3 && y <= cy + 27;
    const eyesDy = inEyesY ? Math.max(Math.abs(y - (cy + 12)) - 8, 0) : 0;
    const eyesDySq = eyesDy * eyesDy;

    const dotDy = y - (cy + 104);
    const dotDySq = dotDy * dotDy;

    const barDy = inBarY ? Math.max(Math.abs(y - (cy + 104)) - 1, 0) : 0;
    const barDySq = barDy * barDy;

    let idx = rowStart;
    for (let x = 0; x < WIDTH; x++, idx += 3) {
      // Subtle radial glow behind the Doug badge (`#0a0a0a` stage)
      const d2 = (DX_GLOW_SQ[x] ?? 1) + dyGlowSq;
      let r = 10;
      let g = 10;
      let b = 10;
      if (d2 < 1) {
        const glow = (1 - Math.sqrt(d2)) * 0.12;
        r = Math.round(10 + 156 * glow);
        g = Math.round(10 + 250 * glow);
        b = Math.round(10 + 5 * glow);
      }

      // Outer DougBot green squircle (`#9cfa05`, 144x144 centered)
      if (inOuterY && x >= cx - 72 && x <= cx + 72) {
        const odx = Math.max(Math.abs(x - cx) - 38, 0);
        if (odx * odx + outerDySq <= 1156) {
          r = 156;
          g = 250;
          b = 5;

          // Inner dark Doug head silhouette (`#0a0a0a`)
          if (inHeadY && x >= cx - 48 && x <= cx + 48) {
            const hdx = Math.max(Math.abs(x - cx) - 24, 0);
            if (hdx * hdx + headDySq <= 576) {
              r = 10;
              g = 10;
              b = 10;
            }
          }
          // Iconic crest notch on top of the Doug silhouette
          if (inCrestY && x >= cx - 14 && x <= cx + 34) {
            const cdx = Math.max(Math.abs(x - (cx + 10)) - 14, 0);
            if (cdx * cdx + crestDySq <= 100) {
              r = 10;
              g = 10;
              b = 10;
            }
          }
          // Two white pill eyes (`#ffffff`)
          if (inEyesY) {
            let inEye = false;
            if (x >= cx - 26 && x <= cx - 10) {
              const edx = Math.max(Math.abs(x - (cx - 18)) - 1, 0);
              inEye = edx * edx + eyesDySq <= 49;
            } else if (x >= cx + 10 && x <= cx + 26) {
              const edx = Math.max(Math.abs(x - (cx + 18)) - 1, 0);
              inEye = edx * edx + eyesDySq <= 49;
            }
            if (inEye) {
              r = 255;
              g = 255;
              b = 255;
            }
          }
        }
      }

      // Subtle recording status dot (`#9cfa05`) at bottom center
      if (inDotY && x >= cx - 53 && x <= cx - 43) {
        const ddx = x - (cx - 48);
        if (ddx * ddx + dotDySq <= 25) {
          r = 156;
          g = 250;
          b = 5;
        }
      }
      // Subtle horizontal pill bar indicating "DougBot Notes"
      if (inBarY && x >= cx - 34 && x <= cx + 58) {
        const bdx = Math.max(Math.abs(x - (cx + 12)) - 44, 0);
        if (bdx * bdx + barDySq <= 4) {
          r = 210;
          g = 218;
          b = 210;
        }
      }

      out[idx] = r;
      out[idx + 1] = g;
      out[idx + 2] = b;
    }
  }

  return out;
}

async function ffmpeg(args: string[]): Promise<boolean> {
  try {
    const proc = Bun.spawn(["ffmpeg", "-y", "-loglevel", "error", ...args], { stdout: "ignore", stderr: "pipe" });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/** The logo is scaled to this square, its corners rounded by this radius, centered slightly above the middle. */
const LOGO_SIZE = 176;
const LOGO_RADIUS = 40;

/** `ffmpeg` arguments compositing the logo PNG onto the dark 640x360 stage as one 1 FPS Y4M frame. */
export function logoCompositeArgs(logoPng: string, targetPath: string): string[] {
  const corner = `if(gt(hypot(max(abs(X-W/2)-(W/2-${LOGO_RADIUS}),0),max(abs(Y-H/2)-(H/2-${LOGO_RADIUS}),0)),${LOGO_RADIUS}),0,255)`;
  return [
    "-f",
    "lavfi",
    "-i",
    `color=c=0x0a0a0a:s=${WIDTH}x${HEIGHT}:r=1`,
    "-i",
    logoPng,
    "-filter_complex",
    `[1:v]scale=${LOGO_SIZE}:${LOGO_SIZE},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${corner}'[logo];[0:v][logo]overlay=(W-w)/2:(H-h)/2-12:format=auto,format=yuv420p`,
    "-frames:v",
    "1",
    "-r",
    "1",
    "-f",
    "yuv4mpegpipe",
    targetPath,
  ];
}

/**
 * Ensures a 1 FPS static `.y4m` virtual camera file exists at `targetPath`: the official logo PNG when there is one,
 * else the procedural badge. Returns null if `ffmpeg` is absent.
 */
export async function ensureDougBotLogoY4m(
  targetPath: string,
  options: { logoPng?: string | null } = {},
): Promise<string | null> {
  if (existsSync(targetPath)) return targetPath;
  mkdirSync(dirname(targetPath), { recursive: true });

  const logoPng = options.logoPng === undefined ? findDougBotLogoPng() : options.logoPng;
  if (
    logoPng &&
    existsSync(logoPng) &&
    (await ffmpeg(logoCompositeArgs(logoPng, targetPath))) &&
    existsSync(targetPath)
  ) {
    return targetPath;
  }

  const ppmPath = join(dirname(targetPath), "dougbot-logo.ppm");
  writeFileSync(ppmPath, renderDougBotCameraPpm());
  const ok = await ffmpeg(["-i", ppmPath, "-vf", "format=yuv420p", "-r", "1", "-f", "yuv4mpegpipe", targetPath]);
  return ok && existsSync(targetPath) ? targetPath : null;
}

/** Silent fallback for native capture during navigation and before the virtual mic is installed. */
export function ensureSilentWav(targetPath: string): string {
  const size = 48000 * 2;
  const wav = Buffer.alloc(44 + size);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + size, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(size, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(size, 40);
  if (!existsSync(targetPath) || !readFileSync(targetPath).equals(wav)) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, wav);
  }
  return targetPath;
}
