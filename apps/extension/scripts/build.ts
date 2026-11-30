/**
 * Builds the extension into `dist/` (load it unpacked at chrome://extensions), and with `--zip` packs
 * `dist/dougbot-extension-<version>.zip` for the Chrome Web Store (docs/adr/doug-0078-browser-extension.md).
 * The version is this package's; every script is bundled in, since Manifest V3 runs no code from elsewhere.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const here = join(import.meta.dir, "..");
const dist = join(here, "dist");
const pkg = (await Bun.file(join(here, "package.json")).json()) as { version: string };

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
const built = await Bun.build({
  entrypoints: ["background.ts", "panel.ts", "options.ts", "onboarding.ts"].map((f) => join(here, "src", f)),
  outdir: dist,
  target: "browser",
  format: "esm",
  minify: true,
});
if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}
// Content script injected into arbitrary web pages via `chrome.scripting.executeScript({ files: ["page-status.js"] })`:
// bundled as a self-contained classic IIFE so it never depends on ESM imports inside a host page.
const pageStatus = await Bun.build({
  entrypoints: [join(here, "src", "content", "page-status.ts")],
  outdir: dist,
  target: "browser",
  format: "iife",
  minify: true,
});
if (!pageStatus.success) {
  for (const log of pageStatus.logs) console.error(log);
  process.exit(1);
}
await cp(join(here, "static"), dist, { recursive: true });
// DougBot's identity tokens and faces, from the packages the app uses (no remote stylesheet in Manifest V3).
await cp(join(here, "../../packages/ui/src/styles/dougbot-tokens.css"), join(dist, "tokens.css"));
await mkdir(join(dist, "fonts"), { recursive: true });
const faces = join(here, "../web/node_modules/@fontsource-variable");
for (const [pkg, file] of <[string, string][]>[
  ["inter", "inter-latin-wght-normal.woff2"],
  ["inter", "inter-latin-ext-wght-normal.woff2"],
  ["manrope", "manrope-latin-wght-normal.woff2"],
]) {
  await cp(join(faces, pkg, "files", file), join(dist, "fonts", file));
}
// The faces' own license (SIL Open Font License), which travels with them.
for (const pkg of ["inter", "manrope"])
  await cp(join(faces, pkg, "LICENSE"), join(dist, "fonts", `${pkg}-LICENSE.txt`));
const manifest = (await Bun.file(join(dist, "manifest.json")).json()) as Record<string, unknown>;
manifest.version = pkg.version;
await Bun.write(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

if (process.argv.includes("--zip")) {
  // The Chrome Web Store gives the extension its own key: the package it takes carries none.
  const { key: _key, ...forStore } = manifest;
  await Bun.write(join(dist, "manifest.json"), `${JSON.stringify(forStore, null, 2)}\n`);
  const zip = `dougbot-extension-${pkg.version}.zip`;
  const run = Bun.spawnSync(["zip", "-qr", zip, ".", "-x", "*.zip"], { cwd: dist });
  if (run.exitCode !== 0) {
    console.error(run.stderr.toString());
    process.exit(1);
  }
  console.log(`dist/${zip}`);
} else console.log("dist/");
