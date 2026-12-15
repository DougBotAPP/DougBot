import { expect, test } from "bun:test";
import { screenPullsApp } from "../vite-screen-alone";

const chunk = (fileName: string, o: { entry?: string; imports?: string[]; modules?: string[] }) => ({
  type: "chunk" as const,
  fileName,
  isEntry: Boolean(o.entry),
  facadeModuleId: o.entry ?? null,
  imports: o.imports ?? [],
  moduleIds: o.modules ?? [],
});

const bundleOf = (...chunks: ReturnType<typeof chunk>[]) => Object.fromEntries(chunks.map((c) => [c.fileName, c]));

test("a screen page that shares the app's entry chunk is caught, naming the chunk (ADR 0098)", () => {
  // What production shipped: both pages' entries in one `app-initial`, so the screen ran `main.tsx` and threw.
  const bundle = bundleOf(
    chunk("screen.html", { entry: "/repo/apps/web/screen.html", imports: ["assets/app-initial.js"] }),
    chunk("index.html", { entry: "/repo/apps/web/index.html", imports: ["assets/app-initial.js"] }),
    chunk("assets/app-initial.js", {
      imports: ["assets/vendor-react.js"],
      modules: ["/repo/apps/web/src/main.tsx", "/repo/apps/web/src/screen/main.ts"],
    }),
    chunk("assets/vendor-react.js", { modules: ["/repo/node_modules/react/index.js"] }),
  );
  expect(screenPullsApp(bundle)).toEqual(["assets/app-initial.js: /repo/apps/web/src/main.tsx"]);
});

test("the app's entry deeper in the screen's imports is caught too", () => {
  const bundle = bundleOf(
    chunk("assets/screen.js", { entry: "/repo/apps/web/screen.html", imports: ["assets/shared.js"] }),
    chunk("assets/shared.js", { imports: ["assets/app.js"], modules: ["/repo/packages/client/src/lib/seat.ts"] }),
    chunk("assets/app.js", { modules: ["/repo/apps/web/src/main.tsx"] }),
  );
  expect(screenPullsApp(bundle)).toEqual(["assets/app.js: /repo/apps/web/src/main.tsx"]);
});

test("a screen page with its own chunks passes, whatever the app's entry chunk holds", () => {
  const bundle = bundleOf(
    chunk("assets/screen.js", {
      entry: "/repo/apps/web/screen.html",
      imports: ["assets/screen-shared.js"],
      modules: ["/repo/apps/web/src/screen/main.ts"],
    }),
    chunk("assets/screen-shared.js", { modules: ["/repo/packages/client/src/desktop/protocol.ts"] }),
    chunk("assets/app-initial.js", {
      entry: "/repo/apps/web/index.html",
      imports: ["assets/screen-shared.js"],
      modules: ["/repo/apps/web/src/main.tsx"],
    }),
  );
  expect(screenPullsApp(bundle)).toEqual([]);
});

test("a bundle without the screen page has nothing to check", () => {
  const bundle = bundleOf(
    chunk("assets/app.js", { entry: "/repo/apps/web/index.html", modules: ["/repo/apps/web/src/main.tsx"] }),
  );
  expect(screenPullsApp(bundle)).toEqual([]);
});

test("a published app's page is held to the same: it is opened by people with no account (doug-0191)", () => {
  const bundle = (shared: string[]) =>
    bundleOf(
      chunk("assets/app-shell.js", { entry: "/repo/apps/web/app-shell.html", imports: ["assets/shared.js"] }),
      chunk("assets/shared.js", { modules: shared }),
      chunk("assets/screen.js", { entry: "/repo/apps/web/screen.html" }),
    );
  const pulling = bundle(["/repo/apps/web/src/main.tsx"]);
  expect(screenPullsApp(pulling, "app-shell.html")).toEqual(["assets/shared.js: /repo/apps/web/src/main.tsx"]);
  expect(screenPullsApp(pulling)).toEqual([]);
  expect(screenPullsApp(bundle(["/repo/packages/client/src/lib/local-app-host.ts"]), "app-shell.html")).toEqual([]);
});
