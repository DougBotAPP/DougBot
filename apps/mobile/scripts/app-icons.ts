/**
 * Every ready app icon's file, from the Doug (ADR 0179; DougBot's own, docs/adr/doug-0010-doug-app-icons.md):
 * `cd apps/mobile && bun scripts/app-icons.ts`, then commit what changed. The first id is the icon the apps ship with;
 * the others are what a person may pick on their device. Nothing is drawn by hand: change the drawing in
 * src/brand/doug-icons.js (`READY_ICONS`) and run this again.
 *
 * - Phone (assets/app-icons/<id>/): iOS 1024 in light, dark and tinted; Android's front, back and one-color layers
 *   (1024 for the shipped icon, 432, Android's largest, for the others, which the app-icons plugin copies as they are)
 *   and, for the others, the 192 icon of Android before 8; the picker's previews.
 * - Desktop: nothing here. Its build draws its own from the same drawing (apps/desktop/scripts/icons.ts).
 * - Web (apps/web/public/): favicon.ico, apple-touch-icon.png and icon-512.png, app-icons/<id>.ico/.png for the pick
 *   (the tab's icon and the picker's preview).
 * The icons a person makes are drawn when the app is built (scripts/made-icons.mjs), and the shipped icon's own files
 * (assets/images/icon*.png) by scripts/brand-assets.ts, from the same drawing.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { iconSvg, READY_ICONS } from "../src/brand/doug-icons.js";
import { ico, opaquePng, png, rounded } from "./icon-png.mjs";

interface RenderJob {
  key: string;
  svg: string;
  size: number;
  mode: "png" | "opaque" | "opaque-grey";
}

interface RenderResult {
  key: string;
  bytes: Uint8Array;
}

function renderJob(j: RenderJob): Uint8Array {
  if (j.mode === "png") return new Uint8Array(png(j.svg, j.size));
  return new Uint8Array(opaquePng(j.svg, j.size, j.mode === "opaque-grey"));
}

async function renderInPool(jobs: RenderJob[], maxWorkers: number): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  if (jobs.length === 0) return out;
  const wCount = Math.min(maxWorkers, jobs.length);
  if (wCount <= 1) {
    for (const j of jobs) out.set(j.key, Buffer.from(renderJob(j)));
    return out;
  }
  const costOf = (j: RenderJob) => j.size * j.size * (j.mode === "png" ? 1 : 2);
  const sorted = [...jobs].sort((a, b) => costOf(b) - costOf(a));
  const buckets: RenderJob[][] = Array.from({ length: wCount }, () => []);
  const load = new Array<number>(wCount).fill(0);
  for (const j of sorted) {
    let best = 0;
    for (let i = 1; i < wCount; i++) if ((load[i] as number) < (load[best] as number)) best = i;
    (buckets[best] as RenderJob[]).push(j);
    load[best] = (load[best] as number) + costOf(j);
  }
  const nonEmpty = buckets.filter((b) => b.length > 0);
  const workers: Worker[] = [];
  try {
    const parts = await Promise.all(
      nonEmpty.map(
        (chunk) =>
          new Promise<RenderResult[]>((resolve, reject) => {
            const w = new Worker(import.meta.url);
            workers.push(w);
            w.onmessage = (e: MessageEvent<{ results?: RenderResult[]; error?: string }>) => {
              if (e.data.error) reject(new Error(e.data.error));
              else resolve(e.data.results ?? []);
            };
            w.onerror = (err) => reject(err);
            w.postMessage({ jobs: chunk });
          }),
      ),
    );
    for (const list of parts) for (const r of list) out.set(r.key, Buffer.from(r.bytes));
    return out;
  } finally {
    for (const w of workers) w.terminate();
  }
}

declare const self: Worker;

if (!Bun.isMainThread) {
  self.onmessage = (e: MessageEvent<{ jobs: RenderJob[] }>) => {
    try {
      const results: RenderResult[] = e.data.jobs.map((j) => ({ key: j.key, bytes: renderJob(j) }));
      postMessage(
        { results },
        results.map((r) => r.bytes.buffer),
      );
    } catch (error) {
      postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
  };
} else if (import.meta.main) {
  const ROOT = join(import.meta.dir, "..", "..", "..");
  const write = (path: string, data: Buffer) => {
    const full = join(ROOT, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
    console.log(`${path} ${Math.round(data.length / 1024)} KB`);
  };

  const ids = Object.keys(READY_ICONS) as (keyof typeof READY_ICONS)[];
  const jobs: RenderJob[] = [];
  for (const id of ids) {
    const { light, dark } = READY_ICONS[id];
    const shipped = id === ids[0];
    const lightSvg = iconSvg(light);
    const darkSvg = iconSvg(dark);
    const AN = shipped ? 1024 : 432;
    jobs.push(
      { key: `${id}:ios`, svg: lightSvg, size: 1024, mode: "opaque" },
      { key: `${id}:ios-dark`, svg: darkSvg, size: 1024, mode: "opaque" },
      { key: `${id}:ios-tinted`, svg: iconSvg(dark, "tinted"), size: 1024, mode: "opaque-grey" },
      { key: `${id}:android-fg`, svg: iconSvg(light, "front"), size: AN, mode: "png" },
      { key: `${id}:android-bg`, svg: iconSvg(light, "back"), size: AN, mode: "opaque" },
      { key: `${id}:android-mono`, svg: iconSvg(light, "mono"), size: AN, mode: "png" },
      { key: `${id}:preview`, svg: lightSvg, size: 180, mode: "opaque" },
      { key: `${id}:preview-dark`, svg: darkSvg, size: 180, mode: "opaque" },
      { key: `${id}:web-png`, svg: lightSvg, size: 160, mode: "opaque" },
    );
    if (!shipped) jobs.push({ key: `${id}:android-legacy`, svg: rounded(lightSvg), size: 192, mode: "png" });
    // The tab's icon: his head close up at 16, 32 and 48 (a whole icon is a blur there).
    const tab = iconSvg(light, "favicon");
    for (const size of [16, 32, 48]) jobs.push({ key: `${id}:fav:${size}`, svg: tab, size, mode: "png" });
    if (shipped) jobs.push({ key: `${id}:web-512`, svg: lightSvg, size: 512, mode: "opaque" });
  }

  const rendered = await renderInPool(jobs, Math.min(8, Math.max(2, cpus().length)));
  for (const id of ids) {
    const shipped = id === ids[0];
    const phone = `apps/mobile/assets/app-icons/${id}`;
    write(`${phone}/ios.png`, rendered.get(`${id}:ios`) as Buffer);
    write(`${phone}/ios-dark.png`, rendered.get(`${id}:ios-dark`) as Buffer);
    write(`${phone}/ios-tinted.png`, rendered.get(`${id}:ios-tinted`) as Buffer);
    write(`${phone}/android-foreground.png`, rendered.get(`${id}:android-fg`) as Buffer);
    write(`${phone}/android-background.png`, rendered.get(`${id}:android-bg`) as Buffer);
    write(`${phone}/android-monochrome.png`, rendered.get(`${id}:android-mono`) as Buffer);
    if (!shipped) write(`${phone}/android-legacy.png`, rendered.get(`${id}:android-legacy`) as Buffer);
    const preview = rendered.get(`${id}:preview`) as Buffer;
    write(`${phone}/preview.png`, preview);
    write(`${phone}/preview-dark.png`, rendered.get(`${id}:preview-dark`) as Buffer);

    const favicon = ico([16, 32, 48].map((size) => ({ size, png: rendered.get(`${id}:fav:${size}`) as Buffer })));
    write(`apps/web/public/app-icons/${id}.ico`, favicon);
    write(`apps/web/public/app-icons/${id}.png`, rendered.get(`${id}:web-png`) as Buffer);
    if (shipped) {
      write("apps/web/public/favicon.ico", favicon);
      write("apps/web/public/apple-touch-icon.png", preview);
      write("apps/web/public/icon-512.png", rendered.get(`${id}:web-512`) as Buffer);
    }
  }
}
