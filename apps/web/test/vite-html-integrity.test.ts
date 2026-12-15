import { expect, test } from "bun:test";
import { htmlIntegrityProblems, type IntegrityBundle } from "../vite-html-integrity";

const chunk = (fileName: string, o: { entry?: string; imports?: string[]; modules?: string[] } = {}) => ({
  type: "chunk" as const,
  fileName,
  isEntry: Boolean(o.entry),
  facadeModuleId: o.entry ?? null,
  imports: o.imports ?? [],
  moduleIds: o.modules ?? [],
});
const asset = (fileName: string, source = "") => ({ type: "asset" as const, fileName, source });
const bundleOf = (...items: (ReturnType<typeof chunk> | ReturnType<typeof asset>)[]): IntegrityBundle =>
  Object.fromEntries(items.map((i) => [i.fileName, i]));

const indexHtml = (head: string, routeFiles: string[] = ["/assets/route-chat.js"]) =>
  `<!doctype html><html><head><script>document.documentElement.dataset.theme="dark"</script>${head}` +
  `<script>var r=${JSON.stringify({ files: routeFiles, routes: [] })}</script></head><body><div id="root"></div></body></html>`;
const INDEX_HEAD =
  '<link rel="stylesheet" crossorigin href="/assets/app-critical-a.css" fetchpriority="high">' +
  '<script>window.__agentesDeferredCss=(window.__agentesDeferredCss||[]).concat("/assets/app-deferred-b.css");</script>' +
  '<noscript><link rel="stylesheet" crossorigin href="/assets/app-deferred-b.css"></noscript>' +
  '<script type="module" crossorigin src="/assets/main-1.js"></script>' +
  '<link rel="modulepreload" crossorigin href="/assets/app-initial-2.js" fetchpriority="low">';
const SCREEN_HTML =
  '<!doctype html><html><head><script type="module" crossorigin src="/assets/screen-3.js"></script></head></html>';

const APP_SHELL_HTML =
  '<!doctype html><html><head><script type="module" crossorigin src="/assets/app-shell-6.js"></script></head></html>';

/** A build that starts: the shape the fixed chunk groups write. */
const goodBundle = () =>
  bundleOf(
    asset("index.html", indexHtml(INDEX_HEAD)),
    asset("screen.html", SCREEN_HTML),
    asset("app-shell.html", APP_SHELL_HTML),
    chunk("assets/app-shell-6.js", {
      entry: "/repo/apps/web/app-shell.html",
      modules: ["/repo/apps/web/app-shell.html", "/repo/apps/web/src/app-shell/main.ts"],
    }),
    chunk("assets/main-1.js", {
      entry: "/repo/apps/web/index.html",
      imports: ["assets/app-initial-2.js"],
      modules: ["/repo/apps/web/index.html", "/repo/apps/web/src/main.tsx"],
    }),
    chunk("assets/app-initial-2.js", {
      imports: ["assets/vendor-react-4.js"],
      modules: ["/repo/apps/web/src/styles.css", "/repo/apps/web/src/app/providers.tsx"],
    }),
    chunk("assets/vendor-react-4.js", { modules: ["/repo/node_modules/react/index.js"] }),
    chunk("assets/screen-3.js", {
      entry: "/repo/apps/web/screen.html",
      imports: ["assets/screen-shared-5.js"],
      modules: ["/repo/apps/web/screen.html", "/repo/apps/web/src/screen/main.ts"],
    }),
    chunk("assets/screen-shared-5.js", { modules: ["/repo/packages/client/src/lib/seat.ts"] }),
    chunk("assets/route-chat.js", { modules: ["/repo/apps/web/src/routes/chat.tsx?tsr-split=component"] }),
    asset("assets/app-critical-a.css"),
    asset("assets/app-deferred-b.css"),
  );

test("a build whose pages load their entries and files passes", () => {
  expect(htmlIntegrityProblems(goodBundle())).toEqual([]);
});

test("an index.html left with no module script or stylesheet, its entry chunk deleted as pure CSS, fails", () => {
  // What shipped: index.html and main.tsx moved into `app-initial`, the entry chunk kept only stylesheets, and Vite
  // deleted it; the page never named a script, and the apps sat on the boot skeleton.
  const bundle = goodBundle();
  delete bundle["assets/main-1.js"];
  bundle["index.html"] = asset("index.html", indexHtml("", ["/assets/app-initial-2.js", "/assets/main-9.css"]));
  bundle["assets/main-9.css"] = asset("assets/main-9.css");
  expect(htmlIntegrityProblems(bundle)).toEqual([
    'index.html has no <script type="module" src="/assets/…">.',
    'index.html has no <link rel="stylesheet" href="/assets/…">.',
    "index.html has no entry chunk: Vite dropped it (a chunk group left it only stylesheets, or put it in an import cycle).",
  ]);
});

test("an entry chunk the page names but the build deleted (inlined through an import cycle) is a 404", () => {
  const bundle = goodBundle();
  delete bundle["assets/main-1.js"];
  const problems = htmlIntegrityProblems(bundle);
  expect(problems).toContain("index.html names /assets/main-1.js, which the build doesn't write (a 404).");
  expect(problems).toContain(
    "index.html has no entry chunk: Vite dropped it (a chunk group left it only stylesheets, or put it in an import cycle).",
  );
});

test("a chunk that imports the entry back is an import cycle", () => {
  const bundle = goodBundle();
  (bundle["assets/app-initial-2.js"] as ReturnType<typeof chunk>).imports.push("assets/main-1.js");
  expect(htmlIntegrityProblems(bundle)).toEqual([
    "assets/app-initial-2.js imports index.html's entry chunk assets/main-1.js back (an import cycle).",
  ]);
});

test("a missing stylesheet, deferred stylesheet or preload is named", () => {
  for (const file of ["assets/app-critical-a.css", "assets/app-deferred-b.css", "assets/app-initial-2.js"]) {
    const bundle = goodBundle();
    delete bundle[file];
    expect(htmlIntegrityProblems(bundle)).toContain(
      `index.html names /${file}, which the build doesn't write (a 404).`,
    );
  }
});

test("an index.html with no stylesheet at all fails, even with its deferred one", () => {
  const bundle = goodBundle();
  bundle["index.html"] = asset("index.html", indexHtml(INDEX_HEAD.replace(/<link rel="stylesheet"[^>]*>/, "")));
  expect(htmlIntegrityProblems(bundle)).toEqual(['index.html has no <link rel="stylesheet" href="/assets/…">.']);
});

test("a chunk an entry imports, however deep, must be written", () => {
  const bundle = goodBundle();
  delete bundle["assets/vendor-react-4.js"];
  expect(htmlIntegrityProblems(bundle)).toEqual([
    "assets/app-initial-2.js, loaded by index.html, imports assets/vendor-react-4.js, which is missing.",
  ]);
});

test("an index.html entry that doesn't reach main.tsx fails", () => {
  const bundle = goodBundle();
  (bundle["assets/main-1.js"] as ReturnType<typeof chunk>).moduleIds = ["/repo/apps/web/index.html"];
  expect(htmlIntegrityProblems(bundle)).toEqual([
    "index.html's entry chunk assets/main-1.js doesn't reach src/main.tsx.",
  ]);
});

test("a page that loads another chunk than its entry fails", () => {
  const bundle = goodBundle();
  bundle["index.html"] = asset(
    "index.html",
    indexHtml(INDEX_HEAD.replace("/assets/main-1.js", "/assets/app-initial-2.js")),
  );
  expect(htmlIntegrityProblems(bundle)).toEqual([
    "index.html doesn't load its entry chunk /assets/main-1.js as a module script.",
  ]);
});

test("a route table that preloads the entry or the first stylesheet fails", () => {
  // The route preloads' table filled with the first load's files when the plugin got no entry chunk.
  const bundle = goodBundle();
  bundle["index.html"] = asset(
    "index.html",
    indexHtml(INDEX_HEAD, ["/assets/route-chat.js", "/assets/main-1.js", "/assets/app-critical-a.css"]),
  );
  expect(htmlIntegrityProblems(bundle)).toEqual([
    "index.html's route table preloads /assets/main-1.js, which the page loads itself.",
    "index.html's route table preloads /assets/app-critical-a.css, which the page loads itself.",
  ]);
});

test("screen.html needs its module script and its entry chunk", () => {
  const noScript = goodBundle();
  noScript["screen.html"] = asset("screen.html", "<!doctype html><html><head></head></html>");
  expect(htmlIntegrityProblems(noScript)).toEqual([
    'screen.html has no <script type="module" src="/assets/…">.',
    "screen.html doesn't load its entry chunk /assets/screen-3.js as a module script.",
  ]);

  const noEntry = goodBundle();
  delete noEntry["assets/screen-3.js"];
  expect(htmlIntegrityProblems(noEntry)).toEqual([
    "screen.html names /assets/screen-3.js, which the build doesn't write (a 404).",
    "screen.html has no entry chunk: Vite dropped it (a chunk group left it only stylesheets, or put it in an import cycle).",
  ]);
});

test("a base other than / is read from the config", () => {
  const bundle = goodBundle();
  for (const page of ["index.html", "screen.html", "app-shell.html"]) {
    const a = bundle[page] as ReturnType<typeof asset>;
    bundle[page] = asset(page, a.source.replaceAll("/assets/", "/app/assets/"));
  }
  expect(htmlIntegrityProblems(bundle, "/app/")).toEqual([]);
  expect(htmlIntegrityProblems(bundle, "/")).toContain('index.html has no <script type="module" src="/assets/…">.');
});
