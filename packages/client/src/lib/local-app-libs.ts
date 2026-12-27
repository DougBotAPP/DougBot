import type { AppLibrary } from "../local-apps/types";

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * The libraries an app may name in its manifest (docs/adr/doug-0191-published-apps.md), served by this server at
 * `/_doug/lib/`, never by a CDN: an app's page has no way out to the network. The version is in the address because the
 * answer is kept by browsers for a year; `apps/server/test/hosted-apps.test.ts` holds it to the installed package.
 */
export const APP_LIBRARY_VERSIONS: Record<AppLibrary, string> = { three: "0.187.0", chart: "4.6.3" };

const three = `three-${APP_LIBRARY_VERSIONS.three}`;
const chart = `chart-${APP_LIBRARY_VERSIONS.chart}`;

export const APP_LIBRARY_FILES = {
  /** Sets the global `THREE`: what a published app uses, since the check before publishing takes no `import`. */
  threeGlobal: `${three}/three.global.js`,
  /** `import * as THREE from "three"`, over the same global. */
  threeModule: `${three}/three.module.js`,
  /** Sets the global `Chart`. */
  chartGlobal: `${chart}/chart.umd.min.js`,
  /** `import Chart from "chart.js"`, over the same global. */
  chartModule: `${chart}/chart.js`,
} as const;

/** Where the shelf is, from an address that may end in a slash. */
export const appLibraryBase = (url: string) => stripTrailingSlashes(url);

/** The tags that put the manifest's libraries in a page: the globals `THREE` and `Chart`, and names for `import`. */
export function appLibraryTags(libs: readonly AppLibrary[], baseUrl: string): string {
  const base = appLibraryBase(baseUrl);
  const at = (file: string) => `${base}/${file}`;
  const imports: Record<string, string> = {};
  let scripts = "";
  const global = (file: string) => `<script src="${at(file)}" crossorigin="anonymous"></script>`;
  if (libs.includes("three")) {
    imports.three = at(APP_LIBRARY_FILES.threeModule);
    scripts += global(APP_LIBRARY_FILES.threeGlobal);
  }
  if (libs.includes("chart")) {
    imports["chart.js"] = at(APP_LIBRARY_FILES.chartModule);
    imports["chart.js/auto"] = at(APP_LIBRARY_FILES.chartModule);
    scripts += global(APP_LIBRARY_FILES.chartGlobal);
  }
  if (Object.keys(imports).length === 0) return "";
  return `<script type="importmap">${JSON.stringify({ imports }).replace(/</g, "\\u003c")}</script>${scripts}`;
}
