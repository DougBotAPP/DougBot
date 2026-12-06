import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prioritizeHeadStylesheets } from "../vite-head-order";

test("hoists stylesheets before preload script and modulepreloads while keeping cascade order", () => {
  const sample = `<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <script>document.documentElement.dataset.theme = "dark";</script>
    <script>window.__agentesBootFailed = () => {};</script>
    <script type="module" crossorigin src="/assets/main.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/dep-1.js">
    <link rel="stylesheet" crossorigin href="/assets/NavDrawer.css">
    <link rel="stylesheet" crossorigin href="/assets/main.css">
  </head>
  <body></body>
</html>`;

  const out = prioritizeHeadStylesheets(sample);
  const navIdx = out.indexOf('href="/assets/NavDrawer.css"');
  const mainCssIdx = out.indexOf('href="/assets/main.css"');
  const themeIdx = out.indexOf("dataset.theme");
  const bootScriptIdx = out.indexOf("__agentesBootFailed");
  const entryIdx = out.indexOf('src="/assets/main.js"');
  const mpIdx = out.indexOf('href="/assets/dep-1.js"');

  expect(themeIdx).toBeGreaterThan(-1);
  expect(navIdx).toBeGreaterThan(themeIdx);
  expect(mainCssIdx).toBeGreaterThan(navIdx);
  expect(bootScriptIdx).toBeGreaterThan(mainCssIdx);
  expect(entryIdx).toBeGreaterThan(mainCssIdx);
  expect(mpIdx).toBeGreaterThan(mainCssIdx);
  expect(out).toContain('<link rel="stylesheet" crossorigin href="/assets/NavDrawer.css" fetchpriority="high">');
  expect(out).toContain('<link rel="stylesheet" crossorigin href="/assets/main.css" fetchpriority="high">');
  expect(out).toContain('<link rel="modulepreload" crossorigin href="/assets/dep-1.js" fetchpriority="low">');
  expect(out).toContain('<script type="module" crossorigin src="/assets/main.js"></script>');
});

test("real index.html places stylesheets right after the theme script", () => {
  const raw = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
  const withLinks = raw.replace(
    "</head>",
    '    <link rel="modulepreload" crossorigin href="/assets/a.js">\n    <link rel="stylesheet" crossorigin href="/assets/b.css">\n  </head>',
  );
  const out = prioritizeHeadStylesheets(withLinks);
  const cssPos = out.indexOf('href="/assets/b.css"');
  expect(cssPos).toBeGreaterThan(out.indexOf("dataset.theme"));
  expect(cssPos).toBeLessThan(out.indexOf("LOCALE_FILES"));
  expect(cssPos).toBeLessThan(out.indexOf('href="/assets/a.js"'));
});

test("keeps media=print deferred stylesheets at fetchpriority=low and leaves noscript blocks intact", () => {
  const sample = `<!doctype html>
<html>
  <head>
    <script>document.documentElement.dataset.theme = "dark";</script>
    <script type="module" crossorigin src="/assets/main.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/app-critical-1.css">
    <link rel="stylesheet" crossorigin href="/assets/app-deferred-1.css" media="print" onload="this.media='all'">
    <noscript><link rel="stylesheet" crossorigin href="/assets/app-deferred-1.css"></noscript>
  </head>
</html>`;

  const out = prioritizeHeadStylesheets(sample);
  expect(out).toContain('<link rel="stylesheet" crossorigin href="/assets/app-critical-1.css" fetchpriority="high">');
  expect(out).toContain(
    '<link rel="stylesheet" crossorigin href="/assets/app-deferred-1.css" media="print" onload="this.media=\'all\'" fetchpriority="low">',
  );
  expect(out).toContain('<noscript><link rel="stylesheet" crossorigin href="/assets/app-deferred-1.css"></noscript>');
});
