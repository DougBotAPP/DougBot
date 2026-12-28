// The files of the icons a person makes on their phone (ADR 0179; DougBot's, docs/adr/doug-0010-doug-app-icons.md):
// `node scripts/made-icons.mjs <dir> [--platform ios|android]`. Never committed (320 icons): the phone's plugin
// (plugins/with-app-icons.js) runs this when the app is built and keeps the result while the drawing stays the same.
// Drawn from the identity's code (src/brand/doug-icons.js) with resvg, in a few threads.
//
// - <id>/ios.png: the 1024 icon (one look; a made icon has no dark or tinted version).
// - Android shares every bitmap layer across the 320 icons (432 px each, composed via `<layer-list>` XML drawables):
//   - back-<ground>-<color>/android-background.png (32): shared ground + color background.
//   - head-<ground>-<color>/android-head.png (32): shared eyeless head + shadow/glow.
//   - eyes-<ground>-<face>/android-eyes.png (40): shared eye overlay on a transparent 432 px canvas.
//   - mono-<face>/android-monochrome.png (20): shared monochrome mask.
//   The leaning Doug's are apart: …-peek.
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
  iconSvg,
  madeIconId,
  madeIcons,
} from "../src/brand/doug-icons.js";
import { opaquePng, png } from "./icon-png.mjs";

const PLATFORMS = new Set(["all", "ios", "android"]);

/**
 * Splits an adaptive foreground SVG (`iconSvg(icon, "front")`) into two composable 1024×1024 SVGs:
 * - `headSvg`: the eyeless head with its shadow/glow (shared by all 10 faces of a ground, color and pose), and
 * - `eyesSvg(face)`: the eyes overlay alone (shared by all 8 colors of a ground, face and pose).
 *
 * Derived directly from `iconSvg(..., "front")` so geometry, shadows and expressions in `src/brand/doug-icons.js`
 * never drift from the generated layers.
 */
export function splitFrontSvg(ground, color, pose) {
  // "normal" starts with <rect and "happy" starts with <path, so their longest common prefix ends right where
  // `olhosDoDoug(...)` is appended inside the head's final transform group.
  const a = iconSvg({ ground, color, face: "normal", pose }, "front");
  const b = iconSvg({ ground, color, face: "happy", pose }, "front");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  while (i > 0 && a[i - 1] !== ">") i--;
  const prefix = a.slice(0, i);
  const svgOpen = /^<svg[^>]*>/.exec(prefix)?.[0];
  if (!svgOpen) throw new Error("made-icons: missing <svg> opening tag in front layer");
  const openGroups = [];
  for (const [tag] of prefix.matchAll(/<g\b[^>]*>|<\/g>/g)) {
    if (tag === "</g>") {
      if (openGroups.length === 0) throw new Error("made-icons: unbalanced </g> in front layer");
      openGroups.pop();
    } else if (!tag.endsWith("/>")) {
      openGroups.push(tag);
    }
  }
  const close = `${"</g>".repeat(openGroups.length)}</svg>`;
  if (!a.endsWith(close) || !b.endsWith(close)) {
    throw new Error(`made-icons: unexpected front layer closing tags for ${ground}/${color}/${pose}`);
  }
  const headSvg = `${prefix}${close}`;
  const eyesSvg = (face) => {
    const full = iconSvg({ ground, color, face, pose }, "front");
    if (!full.startsWith(prefix) || !full.endsWith(close)) {
      throw new Error(`made-icons: front layer for ${ground}/${color}/${face}/${pose} cannot be split cleanly`);
    }
    const eyesMarkup = full.slice(prefix.length, full.length - close.length);
    if (eyesMarkup.includes("url(#")) {
      throw new Error(`made-icons: eyes markup for ${ground}/${color}/${face}/${pose} references <defs>`);
    }
    return `${svgOpen}${openGroups.join("")}${eyesMarkup}${close}`;
  };
  return { headSvg, eyesSvg };
}

/** Every file to write for `platform` ("all" | "ios" | "android"): its path and how to draw it. */
export function jobs(platform = "all") {
  if (!PLATFORMS.has(platform)) throw new Error(`made-icons: unknown platform "${platform}"`);
  const list = [];
  if (platform === "all" || platform === "ios") {
    for (const icon of madeIcons()) {
      const id = madeIconId(icon);
      list.push({ path: `${id}/ios.png`, icon, layer: "whole", width: 1024, opaque: true });
    }
  }
  if (platform === "all" || platform === "android") {
    for (const pose of ICON_POSES) {
      const tail = pose === "peek" ? "-peek" : "";
      for (const ground of ICON_GROUNDS) {
        for (const color of ICON_COLORS) {
          list.push({
            path: `back-${ground}-${color}${tail}/android-background.png`,
            icon: { ground, color, face: "normal", pose },
            layer: "back",
            width: 432,
            opaque: true,
          });
          list.push({
            path: `head-${ground}-${color}${tail}/android-head.png`,
            icon: { ground, color, face: "normal", pose },
            layer: "head",
            width: 432,
          });
        }
        for (const face of ICON_FACES) {
          list.push({
            path: `eyes-${ground}-${face}${tail}/android-eyes.png`,
            icon: { ground, color: ICON_COLORS[0], face, pose },
            layer: "eyes",
            width: 432,
          });
        }
      }
      for (const face of ICON_FACES) {
        list.push({
          path: `mono-${face}${tail}/android-monochrome.png`,
          icon: { ground: "day", color: "green", face, pose },
          layer: "mono",
          width: 432,
        });
      }
    }
  }
  return list;
}

function svgOf(job) {
  if (job.layer === "head") return splitFrontSvg(job.icon.ground, job.icon.color, job.icon.pose).headSvg;
  if (job.layer === "eyes") return splitFrontSvg(job.icon.ground, job.icon.color, job.icon.pose).eyesSvg(job.icon.face);
  return iconSvg(job.icon, job.layer);
}

function draw(dir, job) {
  const svg = svgOf(job);
  const bytes = job.opaque ? opaquePng(svg, job.width) : png(svg, job.width);
  const full = join(dir, job.path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, bytes);
}

function parseArgs(argv) {
  const [dir, ...rest] = argv;
  if (!dir) throw new Error("made-icons: which directory?");
  let platform = "all";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--platform") {
      platform = rest[i + 1] ?? "";
      i++;
    } else if (rest[i]?.startsWith("--platform=")) {
      platform = rest[i].slice("--platform=".length);
    } else {
      throw new Error(`made-icons: unexpected argument "${rest[i]}"`);
    }
  }
  if (!PLATFORMS.has(platform)) throw new Error(`made-icons: unknown platform "${platform}"`);
  return { dir, platform };
}

/** Writes every made icon's files for `platform` into `dir`, the work shared among `threads`. */
export async function writeMadeIcons(
  dir,
  threads = Math.max(1, Math.min(8, availableParallelism() - 1)),
  platform = "all",
) {
  const all = jobs(platform);
  const count = Math.max(1, Math.min(threads, all.length));
  const workers = Array.from(
    { length: count },
    (_, part) =>
      new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url), {
          workerData: { dir, part, threads: count, platform },
        });
        worker.on("error", reject);
        worker.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`made-icons: a thread ended ${code}`))));
      }),
  );
  await Promise.all(workers);
  return all.length;
}

if (!isMainThread) {
  const { dir, part, threads, platform } = workerData;
  jobs(platform).forEach((job, i) => {
    if (i % threads === part) draw(dir, job);
  });
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { dir, platform } = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const n = await writeMadeIcons(dir, undefined, platform);
  console.log(`made-icons (${platform}): ${n} files in ${Math.round((Date.now() - started) / 1000)} s`);
}
