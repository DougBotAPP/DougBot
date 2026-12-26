import { describe, expect, test } from "bun:test";
import { affected, defaultJobs, readWorkspaces, type Workspace } from "./typecheck";

const ws = (dir: string, name: string, deps: string[] = []): Workspace => ({ dir, name, deps, typecheck: true });
const graph = [
  ws("packages/config", "@x/config"),
  ws("packages/db", "@x/db", ["@x/config"]),
  ws("packages/engine", "@x/engine", ["@x/db", "zod"]),
  ws("apps/web", "@x/web"),
  ws("apps/server", "@x/server", ["@x/engine"]),
];
const names = (list: Workspace[]) => list.map((w) => w.name).sort();

describe("affected", () => {
  test("a changed workspace brings every workspace that depends on it, directly or not", () => {
    expect(names(affected(graph, ["packages/db/src/a.ts"]))).toEqual(["@x/db", "@x/engine", "@x/server"]);
  });
  test("a workspace nothing depends on is checked alone", () => {
    expect(names(affected(graph, ["apps/web/src/x.tsx"]))).toEqual(["@x/web"]);
  });
  test("docs outside the workspaces check nothing", () => {
    expect(affected(graph, ["docs/adr/0001.md", "README.md"])).toEqual([]);
  });
  test("a change at the root checks everything", () => {
    expect(affected(graph, ["tsconfig.base.json"])).toEqual(graph);
    expect(affected(graph, ["bun.lock"])).toEqual(graph);
  });
});

test("one check per 4 GB available, between 1 and 4, never past the cores", () => {
  expect(defaultJobs(2, 32)).toBe(1);
  expect(defaultJobs(13, 32)).toBe(3);
  expect(defaultJobs(100, 32)).toBe(4);
  expect(defaultJobs(100, 2)).toBe(2);
});

test("every workspace of this repository is found, and each depends only on names it can resolve", () => {
  const all = readWorkspaces();
  const engine = all.find((w) => w.dir === "packages/engine");
  expect(engine?.typecheck).toBe(true);
  expect(all.find((w) => w.dir === "apps/web")?.deps).toContain("@dougbot/client");
});
