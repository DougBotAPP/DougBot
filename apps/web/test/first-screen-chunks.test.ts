import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { firstScreenChunks, importLoop } from "../vite-first-screen";

const SRC = join(import.meta.dir, "../src");
const at = (path: string) => join(SRC, path);
const split = (route: string) => `${at(`routes/${route}.tsx`)}?tsr-split=component`;

/** The first screen in small: what each file imports as it loads. */
const IMPORTS: Record<string, string[]> = {
  [split("org.$orgId")]: ["shell-part", "shared"],
  [split("org.$orgId.dm.agent.$agentId")]: [at("pages/DmPage.tsx")],
  [split("org.$orgId.c.$channelId")]: ["shell-part"],
  [at("components/lab/LabShell.tsx")]: ["shell-part", "sidebar-part", "sidebar.css"],
  [at("pages/DmPage.tsx")]: [at("pages/ChannelPage.tsx")],
  [at("pages/ChannelPage.tsx")]: [
    "sidebar-part",
    "chat-part",
    "home-and-chat",
    "tasks-and-chat",
    "shared",
    "\0rolldown/runtime.js",
  ],
  [at("pages/LabHome.tsx")]: ["home-and-chat"],
  "home-and-chat": [],
  [split("org.$orgId.issues.index")]: ["tasks-and-chat"],
  "tasks-and-chat": [],
  [split("org.$orgId.threads.index")]: ["chat-part"],
  [split("login")]: ["shared"],
  shared: ["deep"],
  "shell-part": ["deep"],
  "sidebar-part": [],
  "chat-part": ["sidebar-part"],
  deep: [],
  "sidebar.css": [],
  "\0rolldown/runtime.js": [],
  "only-settings": [],
};
const graph = {
  getModuleInfo: (id: string) => (Object.hasOwn(IMPORTS, id) ? { importedIds: IMPORTS[id] as string[] } : null),
};
const fileOf = (id: string) => firstScreenChunks(SRC).name(id, graph);

test("each part of the first screen goes in its acyclic layer", () => {
  expect(fileOf("shared")).toBe("first-ui");
  expect(fileOf("deep")).toBe("first-ui");
  expect(fileOf("home-and-chat")).toBe("first-shared");
  expect(fileOf("tasks-and-chat")).toBe("first-shared");
  expect(fileOf("shell-part")).toBe("shell");
  expect(fileOf(at("components/lab/LabShell.tsx"))).toBe("sidebar");
  expect(fileOf("sidebar-part")).toBe("sidebar");
  expect(fileOf(at("pages/DmPage.tsx"))).toBe("chat");
  expect(fileOf("chat-part")).toBe("chat");
});

test("what is outside the first screen or must stay a file of its own is left where it was", () => {
  for (const id of ["only-settings", "sidebar.css", "\0rolldown/runtime.js", split("org.$orgId")])
    expect(fileOf(id)).toBeNull();
});

test("no file imports one that comes after it: two that import each other stop the page", () => {
  const order = ["first-ui", "first-shared", "shell", "sidebar", "chat"];
  const place = (id: string) => order.indexOf(fileOf(id) ?? "");
  for (const [id, imports] of Object.entries(IMPORTS)) {
    if (id.includes("tsr-split=")) continue;
    const from = place(id);
    if (from < 0) continue;
    for (const dep of imports) expect(place(dep)).toBeLessThanOrEqual(from);
  }
  // Visitor and other-page entries only ever pull the shared layers, never shell/sidebar/chat.
  for (const dep of IMPORTS[split("login")] ?? []) expect(["first-ui", null]).toContain(fileOf(dep));
  for (const dep of IMPORTS[at("pages/LabHome.tsx")] ?? [])
    expect(["first-ui", "first-shared", null]).toContain(fileOf(dep));
});

test("the files the first screen starts from exist", () => {
  const source = readdirSync(join(SRC, "routes"));
  for (const route of ["org.$orgId.tsx", "org.$orgId.c.$channelId.tsx", "org.$orgId.dm.agent.$agentId.tsx"])
    expect(source).toContain(route);
  for (const page of ["components/lab/LabShell.tsx", "pages/ChannelPage.tsx", "pages/DmPage.tsx", "pages/LabHome.tsx"])
    expect(existsSync(at(page))).toBe(true);
});

test("a build where one of them imports itself back is refused, by the path that does", () => {
  const chunks = (list: Record<string, string[]>) =>
    new Map(Object.entries(list).map(([file, imports]) => [file, { name: file.split("-")[0] ?? "", imports }]));
  const names = ["shell", "sidebar", "chat"];
  expect(importLoop(chunks({ "chat-1": ["shell-1", "kit-1"], "shell-1": ["kit-1"], "kit-1": [] }), names)).toBeNull();
  expect(importLoop(chunks({ "chat-1": ["kit-1"], "kit-1": ["menu-1"], "menu-1": ["chat-1"] }), names)).toEqual([
    "chat-1",
    "kit-1",
    "menu-1",
    "chat-1",
  ]);
  // Another file's own loop is the bundler's business.
  expect(importLoop(chunks({ "chat-1": ["a-1"], "a-1": ["b-1"], "b-1": ["a-1"] }), names)).toBeNull();
});
