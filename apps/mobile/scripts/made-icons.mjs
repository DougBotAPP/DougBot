// The files of the icons a person makes on their phone (ADR 0179; DougBot's, docs/adr/doug-0010-doug-app-icons.md):
// `node scripts/made-icons.mjs <dir> [--platform ios|android|all]`. Never committed (320 icons): the phone's plugin
// (plugins/with-app-icons.js) runs this when the app is built and keeps the result while the drawing stays the same.
// Drawn from the identity's code (src/brand/doug-icons.js) with resvg, caching the 32 eyeless blurred bases and
// alpha-compositing the 10 unblurred eye overlays per base across worker threads.
//
// - <id>/ios.png: the 1024 icon (one look; a made icon has no dark or tinted version).
// - <id>/android-foreground.png (432) and <id>/android-legacy.png (192, Android before 8).
// - back-<ground>-<color>/android-background.png and mono-<face>/android-monochrome.png (432): shared by every icon of
//   that ground and color, and of that face. The leaning Doug's are apart: …-peek.
import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import {
  ICON_COLORS,
  ICON_FACES,
  ICON_GROUNDS,
  ICON_POSES,
  iconBaseSvg,
  iconEyesSvg,
  iconSvg,
  madeIconId,
} from "../src/brand/doug-icons.js";
import { compositeOver, encodeRgbaPng, png, renderRgba, rounded, trimOverlay } from "./icon-png.mjs";

const VALID_PLATFORMS = new Set(["all", "ios", "android"]);

function normalizePlatform(platform = "all") {
  if (!VALID_PLATFORMS.has(platform)) {
    throw new Error(`made-icons: unknown platform "${platform}" (expected ios, android, or all)`);
  }
  return platform;
}

/** The 32 unique blurred bases (`2 poses × 2 grounds × 8 colors`), each shared across all 10 faces. */
function baseGroups() {
  const groups = [];
  for (const pose of ICON_POSES) {
    for (const ground of ICON_GROUNDS) {
      for (const color of ICON_COLORS) {
        groups.push({ pose, ground, color });
      }
    }
  }
  return groups;
}

/** The 20 shared Android monochrome masks (`2 poses × 10 faces`). */
function monoJobs() {
  const list = [];
  for (const pose of ICON_POSES) {
    const tail = pose === "peek" ? "-peek" : "";
    for (const face of ICON_FACES) {
      list.push({
        path: `mono-${face}${tail}/android-monochrome.png`,
        icon: { ground: "day", color: "green", face, pose },
      });
    }
  }
  return list;
}

export function expectedFileCount(platform = "all") {
  const target = normalizePlatform(platform);
  const iosCount = ICON_POSES.length * ICON_GROUNDS.length * ICON_COLORS.length * ICON_FACES.length;
  const androidCount =
    iosCount * 2 + ICON_POSES.length * ICON_GROUNDS.length * ICON_COLORS.length + ICON_POSES.length * ICON_FACES.length;
  if (target === "ios") return iosCount;
  if (target === "android") return androidCount;
  return iosCount + androidCount;
}

function writeFile(dir, relPath, bytes) {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, bytes);
}

/** Renders the worker slice (`part` of `threads`) using 32 cached bases + trimmed unblurred eye overlays. */
function runSlice(dir, part, threads, platform) {
  const wantIos = platform === "all" || platform === "ios";
  const wantAndroid = platform === "all" || platform === "android";
  const eyeCache = new Map();

  function eyesOf(pose, ground, color, face, kind, width) {
    const key = `${kind}:${pose}:${ground}:${color}:${face}:${width}`;
    let overlay = eyeCache.get(key);
    if (!overlay) {
      const layer = kind === "front" ? "front" : "whole";
      const rawSvg = iconEyesSvg({ pose, ground, color, face }, layer);
      const svg = kind === "legacy" ? rounded(rawSvg) : rawSvg;
      overlay = trimOverlay(renderRgba(svg, width));
      eyeCache.set(key, overlay);
    }
    return overlay;
  }

  const iosScratch = wantIos ? new Uint8Array(1024 * 1024 * 4) : null;
  const fgScratch = wantAndroid ? new Uint8Array(432 * 432 * 4) : null;
  const legScratch = wantAndroid ? new Uint8Array(192 * 192 * 4) : null;

  const groups = baseGroups();
  for (let g = 0; g < groups.length; g++) {
    if (g % threads !== part) continue;
    const { pose, ground, color } = groups[g];
    const tail = pose === "peek" ? "-peek" : "";
    const baseIcon = { ground, color, face: "normal", pose };

    if (wantIos) {
      const base = renderRgba(iconBaseSvg(baseIcon, "whole"), 1024);
      for (const face of ICON_FACES) {
        const id = madeIconId({ ground, color, face, pose });
        const eyes = eyesOf(pose, ground, color, face, "whole", 1024);
        const pixels = compositeOver(base, eyes, iosScratch);
        writeFile(dir, `${id}/ios.png`, encodeRgbaPng(pixels, 1024, 1024, { opaque: true, filter: "sub", level: 6 }));
      }
    }

    if (wantAndroid) {
      const backRgba = renderRgba(iconSvg(baseIcon, "back"), 432);
      writeFile(
        dir,
        `back-${ground}-${color}${tail}/android-background.png`,
        encodeRgbaPng(backRgba.pixels, 432, 432, { opaque: true, filter: "sub", level: 6 }),
      );

      const fgBase = renderRgba(iconBaseSvg(baseIcon, "front"), 432);
      for (const face of ICON_FACES) {
        const id = madeIconId({ ground, color, face, pose });
        const eyes = eyesOf(pose, ground, color, face, "front", 432);
        const pixels = compositeOver(fgBase, eyes, fgScratch);
        writeFile(
          dir,
          `${id}/android-foreground.png`,
          encodeRgbaPng(pixels, 432, 432, { opaque: false, filter: "sub", level: 6 }),
        );
      }

      const legBase = renderRgba(rounded(iconBaseSvg(baseIcon, "whole")), 192);
      for (const face of ICON_FACES) {
        const id = madeIconId({ ground, color, face, pose });
        const eyes = eyesOf(pose, ground, color, face, "legacy", 192);
        const pixels = compositeOver(legBase, eyes, legScratch);
        writeFile(
          dir,
          `${id}/android-legacy.png`,
          encodeRgbaPng(pixels, 192, 192, { opaque: false, filter: "sub", level: 6 }),
        );
      }
    }
  }

  if (wantAndroid) {
    const monos = monoJobs();
    for (let m = 0; m < monos.length; m++) {
      if (m % threads !== part) continue;
      const job = monos[m];
      writeFile(dir, job.path, png(iconSvg(job.icon, "mono"), 432));
    }
  }
}

/**
 * Writes made icons into `dir`, optionally restricted to `platform` (`"ios"`, `"android"`, or `"all"`),
 * distributed across `threads` workers. Accepts either a thread count or `{ platform, threads }`.
 */
export async function writeMadeIcons(dir, optionsOrThreads) {
  const defaultThreads = Math.max(1, Math.min(8, availableParallelism() - 1));
  const opts =
    typeof optionsOrThreads === "number"
      ? { threads: optionsOrThreads, platform: "all" }
      : { threads: defaultThreads, platform: "all", ...(optionsOrThreads ?? {}) };
  const platform = normalizePlatform(opts.platform);
  const threads = Math.max(1, Math.floor(opts.threads ?? defaultThreads));

  if (threads === 1) {
    runSlice(dir, 0, 1, platform);
    return expectedFileCount(platform);
  }

  const workers = Array.from(
    { length: threads },
    (_, part) =>
      new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { dir, part, threads, platform } });
        worker.on("error", reject);
        worker.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`made-icons: a thread ended ${code}`))));
      }),
  );
  await Promise.all(workers);
  return expectedFileCount(platform);
}

function parseCliArgs(argv) {
  let dir = null;
  let platform = "all";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--platform") {
      platform = argv[++i] ?? "";
    } else if (arg.startsWith("--platform=")) {
      platform = arg.slice("--platform=".length);
    } else if (!dir && !arg.startsWith("-")) {
      dir = arg;
    }
  }
  return { dir, platform: normalizePlatform(platform) };
}

if (!isMainThread) {
  const { dir, part, threads, platform } = workerData;
  runSlice(dir, part, threads, platform);
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { dir, platform } = parseCliArgs(process.argv.slice(2));
  if (!dir) throw new Error("made-icons: which directory?");
  const started = Date.now();
  const n = await writeMadeIcons(dir, { platform });
  console.log(`made-icons (${platform}): ${n} files in ${Math.round((Date.now() - started) / 1000)} s`);
}
