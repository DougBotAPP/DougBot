import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import { jobs, splitFrontSvg, writeMadeIcons } from "../scripts/made-icons.mjs";
import { ICON_COLORS, ICON_FACES, ICON_GROUNDS, ICON_POSES, iconSvg } from "../src/brand/doug-icons.js";

interface ManifestNode {
  $?: Record<string, string>;
  [child: string]: unknown;
}
interface Manifest {
  manifest: { application: { activity?: ManifestNode[]; "activity-alias"?: ManifestNode[] }[] };
}

interface MadeIconEntry {
  id: string;
  ground: string;
  color: string;
  face: string;
  pose: string;
}

const plugin = require("../plugins/with-app-icons") as {
  ICONS: string[];
  MADE: { grounds: string[]; colors: string[]; faces: string[]; poses: string[] };
  MADE_ICONS: MadeIconEntry[];
  MADE_IDS: string[];
  androidRes: (id: string) => string;
  launcherAliases: (manifest: Manifest) => Manifest;
  adaptiveXml: (res: string, back?: string, mono?: string, front?: string) => string;
  layerListXml: (drawables: string[]) => string;
  madeBack: (ground: string, color: string, pose: string) => string;
  madeHead: (ground: string, color: string, pose: string) => string;
  madeEyes: (ground: string, face: string, pose: string) => string;
  madeMono: (face: string, pose: string) => string;
  writeAndroidIconResources: (opts: { projectRoot: string; resDir: string; madeDir: string }) => void;
};

const MOBILE_ROOT = join(import.meta.dir, "..");
const VALID_ANDROID_FILE = /^[a-z0-9_]+\.(png|xml)$/;

function renderPremul(svg: string, width: number): Uint8Array {
  return new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: false } }).render().pixels;
}

/** Standard Porter-Duff SRC_OVER over premultiplied RGBA buffers (matches Android Skia LayerDrawable compositing). */
function maxCompositeDiff(
  head: Uint8Array,
  eyes: Uint8Array,
  expected: Uint8Array,
): { maxDiff: number; over2: number } {
  let maxDiff = 0;
  let over2 = 0;
  for (let p = 0; p < expected.length; p += 4) {
    const sa = (eyes[p + 3] ?? 0) / 255;
    const inv = 1 - sa;
    const r = Math.round((eyes[p] ?? 0) + (head[p] ?? 0) * inv);
    const g = Math.round((eyes[p + 1] ?? 0) + (head[p + 1] ?? 0) * inv);
    const b = Math.round((eyes[p + 2] ?? 0) + (head[p + 2] ?? 0) * inv);
    const a = Math.round((eyes[p + 3] ?? 0) + (head[p + 3] ?? 0) * inv);
    const d = Math.max(
      Math.abs(r - (expected[p] ?? 0)),
      Math.abs(g - (expected[p + 1] ?? 0)),
      Math.abs(b - (expected[p + 2] ?? 0)),
      Math.abs(a - (expected[p + 3] ?? 0)),
    );
    if (d > maxDiff) maxDiff = d;
    if (d > 2) over2++;
  }
  return { maxDiff, over2 };
}

function walkFiles(root: string): { rel: string; full: string; bytes: number }[] {
  const out: { rel: string; full: string; bytes: number }[] = [];
  const visit = (dir: string, rel = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(full, r);
      else out.push({ rel: r, full, bytes: statSync(full).size });
    }
  };
  visit(root);
  return out;
}

describe("Android made-icon shared <layer-list> drawables (ADR 0179; doug-0010)", () => {
  test("made-icons job list emits only shared Android bitmaps and preserves all 320 iOS icons", () => {
    const androidJobs = jobs("android");
    const iosJobs = jobs("ios");
    const allJobs = jobs("all");

    // 32 back + 32 head + 40 eyes + 20 mono = 124 shared Android PNGs (zero per-icon foreground or legacy PNGs).
    expect(androidJobs).toHaveLength(124);
    expect(androidJobs.filter((j) => j.layer === "back")).toHaveLength(32);
    expect(androidJobs.filter((j) => j.layer === "head")).toHaveLength(32);
    expect(androidJobs.filter((j) => j.layer === "eyes")).toHaveLength(40);
    expect(androidJobs.filter((j) => j.layer === "mono")).toHaveLength(20);
    expect(androidJobs.some((j) => j.path.includes("android-foreground") || j.path.includes("android-legacy"))).toBe(
      false,
    );

    // iOS stays 100% unchanged: 320 opaque 1024x1024 icons.
    expect(iosJobs).toHaveLength(320);
    expect(iosJobs.every((j) => j.width === 1024 && j.opaque === true && j.path.endsWith("/ios.png"))).toBe(true);
    expect(allJobs).toHaveLength(444);
    expect(() => jobs("web")).toThrow();
  });

  test("splitFrontSvg cleanly separates head and color-independent eye overlays for all 320 made icons", () => {
    for (const pose of ICON_POSES) {
      for (const ground of ICON_GROUNDS) {
        const ref = splitFrontSvg(ground, ICON_COLORS[0], pose);
        expect(ref.headSvg).toMatch(/^<svg [^>]*width="1024"[\s\S]*<\/svg>$/);
        for (const face of ICON_FACES) {
          const refEyes = ref.eyesSvg(face);
          expect(refEyes).toMatch(/^<svg [^>]*width="1024"[\s\S]*<\/svg>$/);
          for (const color of ICON_COLORS.slice(1)) {
            const cur = splitFrontSvg(ground, color, pose);
            expect(cur.headSvg).toMatch(/^<svg [^>]*width="1024"[\s\S]*<\/svg>$/);
            expect(cur.eyesSvg(face)).toBe(refEyes);
          }
        }
      }
    }
  });

  test("compositing head + eyes matches the flattened adaptive foreground pixel-for-pixel", () => {
    // Full 432 px check covering every (pose, ground) combination and distinct expressions/colors.
    const fullResSamples = [
      { pose: "front", ground: "day", color: "green", face: "normal" },
      { pose: "front", ground: "night", color: "pink", face: "wink" },
      { pose: "peek", ground: "day", color: "white", face: "happy" },
      { pose: "peek", ground: "night", color: "cyan", face: "angry" },
    ] as const;
    for (const sample of fullResSamples) {
      const { headSvg, eyesSvg } = splitFrontSvg(sample.ground, sample.color, sample.pose);
      const head432 = renderPremul(headSvg, 432);
      const eyes432 = renderPremul(eyesSvg(sample.face), 432);
      const flat432 = renderPremul(iconSvg(sample, "front"), 432);
      const { maxDiff, over2 } = maxCompositeDiff(head432, eyes432, flat432);
      expect(over2).toBe(0);
      expect(maxDiff).toBeLessThanOrEqual(2);
    }

    // Complete expression sweep across all 10 faces, both poses and both grounds at 96 px.
    for (const pose of ICON_POSES) {
      for (const ground of ICON_GROUNDS) {
        const color = ground === "day" ? "green" : "pink";
        const { headSvg, eyesSvg } = splitFrontSvg(ground, color, pose);
        const headPx = renderPremul(headSvg, 96);
        for (const face of ICON_FACES) {
          const eyesPx = renderPremul(eyesSvg(face), 96);
          const flatPx = renderPremul(iconSvg({ ground, color, face, pose }, "front"), 96);
          const { maxDiff, over2 } = maxCompositeDiff(headPx, eyesPx, flatPx);
          expect(over2).toBe(0);
          expect(maxDiff).toBeLessThanOrEqual(2);
        }
      }
    }
  }, 90_000);

  test("generated Android resources resolve every manifest alias and XML reference within size budget", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "dougbot-android-icons-"));
    try {
      const madeDir = join(tmp, "made");
      const resDir = join(tmp, "res");

      const written = await writeMadeIcons(madeDir, 4, "android");
      expect(written).toBe(124);

      // Seed stale flattened PNGs to verify incremental prebuilds remove them cleanly.
      const sampleRes = plugin.androidRes(plugin.MADE_IDS[0] ?? "");
      mkdirSync(join(resDir, "drawable-nodpi"), { recursive: true });
      mkdirSync(join(resDir, "mipmap-xxxhdpi"), { recursive: true });
      writeFileSync(join(resDir, "drawable-nodpi", `${sampleRes}_foreground.png`), "stale");
      writeFileSync(join(resDir, "mipmap-xxxhdpi", `${sampleRes}.png`), "stale");

      plugin.writeAndroidIconResources({ projectRoot: MOBILE_ROOT, resDir, madeDir });

      // Stale flattened PNGs are gone; zero per-icon made PNGs remain.
      expect(existsSync(join(resDir, "drawable-nodpi", `${sampleRes}_foreground.png`))).toBe(false);
      expect(existsSync(join(resDir, "mipmap-xxxhdpi", `${sampleRes}.png`))).toBe(false);

      const files = walkFiles(resDir);
      const drawableNames = new Set<string>();
      const mipmapV26 = new Set<string>();
      const mipmapFallback = new Set<string>();
      let totalBytes = 0;
      let pngCount = 0;

      for (const f of files) {
        totalBytes += f.bytes;
        const [dir, name] = f.rel.split("/");
        expect(name).toMatch(VALID_ANDROID_FILE);
        const stem = (name ?? "").replace(/\.(png|xml)$/, "");
        if (name?.endsWith(".png")) {
          pngCount++;
          // Verify valid PNG magic header and 432x432 dimensions for all drawable-nodpi assets.
          const buf = readFileSync(f.full);
          expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
          if (dir === "drawable-nodpi") {
            expect([buf.readUInt32BE(16), buf.readUInt32BE(20)]).toEqual([432, 432]);
          }
        }
        if (dir === "drawable" || dir === "drawable-nodpi") drawableNames.add(stem);
        if (dir === "mipmap-anydpi-v26") mipmapV26.add(stem);
        if (dir === "mipmap-anydpi" || dir === "mipmap-xxxhdpi") mipmapFallback.add(stem);
      }

      // 124 shared made PNGs + 16 committed ready PNGs (4 ready icons × 4 files) = 140 PNGs total (down from 708).
      expect(pngCount).toBe(140);
      // Total generated Android res/ size must stay under 5 MiB (down from ~30.7 MiB).
      expect(totalBytes).toBeLessThan(5 * 1024 * 1024);

      // Verify every AndroidManifest.xml <activity-alias> resolves both API 26+ adaptive icon and API 24-25 fallback.
      const manifest = plugin.launcherAliases({
        manifest: {
          application: [
            {
              activity: [
                {
                  $: { "android:name": ".MainActivity", "android:exported": "true" },
                  "intent-filter": [
                    {
                      action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                      category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      const aliases = manifest.manifest.application[0]?.["activity-alias"] ?? [];
      expect(aliases).toHaveLength(325);
      for (const alias of aliases) {
        for (const attr of ["android:icon", "android:roundIcon"] as const) {
          const ref = alias.$?.[attr] ?? "";
          expect(ref).toMatch(/^@mipmap\/[a-z0-9_]+$/);
          const resName = ref.slice("@mipmap/".length);
          if (resName === "ic_launcher" || resName === "ic_launcher_round") continue;
          expect(mipmapV26.has(resName)).toBe(true);
          expect(mipmapFallback.has(resName)).toBe(true);
        }
      }

      // Verify every @drawable/... reference inside every generated XML file resolves to an actual drawable resource.
      const xmlFiles = files.filter((f) => f.rel.endsWith(".xml"));
      // 324 adaptive-icon XMLs + 320 foreground layer-list XMLs + 320 API 24-25 mipmap layer-list XMLs = 964 XMLs.
      expect(xmlFiles).toHaveLength(964);
      const brokenRefs: string[] = [];
      for (const f of xmlFiles) {
        const xml = readFileSync(f.full, "utf8");
        expect(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>')).toBe(true);
        const refs = [...xml.matchAll(/android:drawable="@drawable\/([a-z0-9_]+)"/g)];
        expect(refs.length).toBeGreaterThanOrEqual(2);
        for (const m of refs) {
          const target = m[1] ?? "";
          if (!drawableNames.has(target)) brokenRefs.push(`${f.rel} -> @drawable/${target}`);
        }
      }
      expect(brokenRefs).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
