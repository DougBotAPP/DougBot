import { expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfigFromFile } from "vite";
import config from "../vite.config";

test("the image's Bun runtime loads the bundled Vite config and finds the print OCR binary", async () => {
  const loaded = await loadConfigFromFile(
    { command: "build", mode: "production" },
    join(import.meta.dir, "../vite.config.ts"),
  );
  const aliases = loaded?.config.resolve?.alias;
  if (!aliases || !("print-ocr-core" in aliases)) throw new Error("Missing print OCR alias");
  expect(await Bun.file(join(aliases["print-ocr-core"], "tesseract-core.wasm")).exists()).toBe(true);
});

type CodeSplittingGroup = {
  name: string;
  tags?: string[];
  includeDependenciesRecursively?: boolean;
  priority?: number;
  test: (id: string) => boolean;
};

function codeSplittingGroups(): CodeSplittingGroup[] {
  const rolldown = config.build?.rolldownOptions as
    | { output?: { codeSplitting?: { groups?: CodeSplittingGroup[] } } }
    | undefined;
  return rolldown?.output?.codeSplitting?.groups ?? [];
}

function group(name: string): CodeSplittingGroup {
  const found = codeSplittingGroups().find((g) => g.name === name);
  if (!found) throw new Error(`Missing codeSplitting group "${name}" in apps/web/vite.config.ts`);
  return found;
}

test("/screen.html entry, shared helpers, and virtual helpers stay out of app-initial (ADR 0098)", () => {
  const appInitial = group("app-initial");
  expect(appInitial.includeDependenciesRecursively).toBe(false);

  const screenSideIds = [
    "/repo/apps/web/screen.html",
    "/repo/apps/web/src/screen/main.ts",
    "/repo/apps/web/src/screen/session.ts",
    "/repo/apps/web/src/lib/canvas.ts",
    "/repo/apps/web/src/components/desktop/link.ts",
    "/repo/apps/web/src/components/desktop/paste.ts",
    "/repo/packages/client/src/desktop/protocol.ts",
    "/repo/packages/client/src/realtime/socket-url.ts",
    "/repo/packages/client/src/lib/seat.ts",
    "\0vite/preload-helper.js",
  ];
  for (const id of screenSideIds) {
    expect(appInitial.test(id)).toBe(false);
  }

  // The app's other initial modules, their stylesheets included, are collapsed into `app-initial`.
  expect(appInitial.test("/repo/apps/web/src/app/providers.tsx")).toBe(true);
  expect(appInitial.test("/repo/apps/web/src/styles.css")).toBe(true);
  expect(appInitial.test("/repo/apps/web/src/boot-styles.ts")).toBe(true);
});

test("the pages and main.tsx stay in their entry chunks, out of app-initial", () => {
  // With `index.html` and `main.tsx` in `app-initial`, the entry chunk kept only the stylesheets: Vite deleted it as
  // pure CSS and index.html shipped with no module script and no stylesheet (the app never left the boot skeleton).
  const appInitial = group("app-initial");
  for (const id of [
    "/repo/apps/web/index.html",
    "/repo/apps/web/screen.html",
    "/repo/apps/web/src/main.tsx",
    "C:\\repo\\apps\\web\\index.html",
    "C:\\repo\\apps\\web\\src\\main.tsx",
  ]) {
    expect(appInitial.test(id)).toBe(false);
  }
});

test("the build checks its pages last, after the stylesheet split", () => {
  const names = ((config.plugins ?? []) as unknown[])
    .flat(Number.POSITIVE_INFINITY)
    .map((p) => (p && typeof p === "object" && "name" in p ? (p as { name: string }).name : null));
  const integrity = names.indexOf("doug:html-integrity");
  expect(integrity).toBe(names.length - 1);
  expect(integrity).toBeGreaterThan(names.indexOf("dougbot:split-css"));
});

test("screen-shared captures pure helpers shared with /screen.html ahead of app-initial and org-shell", () => {
  const screenShared = group("screen-shared");
  const appInitial = group("app-initial");
  const orgShell = group("org-shell");

  expect(screenShared.includeDependenciesRecursively).toBe(false);
  expect(screenShared.priority ?? 0).toBeGreaterThan(appInitial.priority ?? 0);
  expect(screenShared.priority ?? 0).toBeGreaterThan(orgShell.priority ?? 0);

  const sharedLeaves = [
    "/repo/apps/web/src/lib/canvas.ts",
    "/repo/apps/web/src/components/desktop/link.ts",
    "/repo/apps/web/src/components/desktop/paste.ts",
    "/repo/packages/client/src/desktop/protocol.ts",
    "/repo/packages/client/src/realtime/socket-url.ts",
    "/repo/packages/client/src/lib/seat.ts",
  ];
  for (const id of sharedLeaves) {
    expect(screenShared.test(id)).toBe(true);
    expect(orgShell.test(id)).toBe(false);
  }

  // `seat-context.ts` stays in `org-shell`, separate from pure `seat.ts`.
  expect(screenShared.test("/repo/packages/client/src/lib/seat-context.ts")).toBe(false);
  expect(orgShell.test("/repo/packages/client/src/lib/seat-context.ts")).toBe(true);
});

test("a published app's page and its bridge stay out of the web app's chunks (doug-0191)", () => {
  const bridge = ["isolated-page", "local-app-host", "local-app-libs", "local-app-page", "local-app-shell"].map(
    (name) => `/repo/packages/client/src/lib/${name}.ts`,
  );
  const shared = group("app-shell-shared");
  const appInitial = group("app-initial");
  expect(shared.includeDependenciesRecursively).toBe(false);
  expect(shared.priority ?? 0).toBeGreaterThan(appInitial.priority ?? 0);
  for (const id of [...bridge, "/repo/apps/web/app-shell.html", "/repo/apps/web/src/app-shell/main.ts"])
    expect(appInitial.test(id)).toBe(false);
  for (const id of bridge) {
    expect(shared.test(id)).toBe(true);
    expect(group("screen-shared").test(id)).toBe(false);
  }
  expect(shared.test("/repo/packages/client/src/lib/local-apps.ts")).toBe(false);
});
