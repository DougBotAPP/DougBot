import { describe, expect, test } from "bun:test";
import {
  arrangementOf,
  byFolder,
  byKind,
  bySector,
  chatList,
  DEFAULT_ARRANGEMENT,
  groupsFirst,
  type Listed,
  sectorFolders,
  sectorOfTab,
  sectorsWith,
  sectorTab,
} from "../src/lib/lab-list";

// Issue #486: the team's sectors as the conversations' tabs and, on Todas, as parts that close.
const row = (key: Listed["key"], at: string | null): Listed => ({ key, name: key, at });
const rows = [
  row("a:luna", "2026-12-09T10:42:00Z"),
  row("c:geral", "2026-12-09T10:40:00Z"),
  row("a:marco", "2026-12-09T10:30:00Z"),
  row("a:teo", "2026-12-09T09:15:00Z"),
  row("p:paula", "2026-12-08T18:00:00Z"),
  row("a:solto", null),
];
const sectors = [
  { id: "atd", name: "Atendimento", agentIds: ["teo", "luna"] },
  { id: "vendas", name: "Vendas", agentIds: ["marco", "luna"] },
  { id: "vazio", name: "Financeiro", agentIds: ["ninguem"] },
];

describe("sectors in the lab's list", () => {
  test("a sector's tab is never a category's", () => {
    expect(sectorOfTab(sectorTab("atd"))).toBe("atd");
    expect(sectorOfTab("all")).toBeNull();
    expect(sectorOfTab("unread")).toBeNull();
    expect(sectorOfTab("a1b2c3d4e5f6")).toBeNull();
  });

  test("only sectors with someone in the list get a tab", () => {
    expect(sectorsWith(sectors, rows).map((s) => s.id)).toEqual(["atd", "vendas"]);
  });

  test("a sector's tab lists its agents, newest first, its pinned on top", () => {
    const tab = sectorTab("atd");
    expect(chatList(rows, new Set(), sectorFolders(sectors), tab).map((r) => r.key)).toEqual(["a:luna", "a:teo"]);
    expect(chatList(rows, new Set(["a:teo"]), sectorFolders(sectors), tab).map((r) => r.key)).toEqual([
      "a:teo",
      "a:luna",
    ]);
  });

  test("Todas stands in the sectors, then everything else, each in the order it came", () => {
    const grouped = bySector(rows, sectors);
    expect(grouped.sectors.map((s) => [s.sector.id, s.rows.map((r) => r.key)])).toEqual([
      // Luna is in both: she shows in the first.
      ["atd", ["a:luna", "a:teo"]],
      ["vendas", ["a:marco"]],
    ]);
    expect(grouped.rest.map((r) => r.key)).toEqual(["c:geral", "p:paula", "a:solto"]);
  });

  test("with no sector, everything is the rest", () => {
    expect(bySector(rows, []).sectors).toEqual([]);
    expect(bySector(rows, []).rest).toHaveLength(rows.length);
  });
});

describe("Todas grouped as the person chose (addendum 2026-12-18)", () => {
  const rows = [
    { key: "c:general", name: "geral", at: "2026-12-18T10:00:00Z" },
    { key: "a:ada", name: "Ada", at: "2026-12-18T09:00:00Z" },
    { key: "p:bia", name: "Bia", at: "2026-12-18T08:00:00Z" },
    { key: "a:atlas", name: "Atlas", at: null },
  ] as const satisfies readonly Listed[];

  test("by kind: agents, people, groups, each in the order the rows came; an empty kind left out", () => {
    expect(byKind(rows).map((p) => [p.kind, p.rows.map((r) => r.name)])).toEqual([
      ["agents", ["Ada", "Atlas"]],
      ["people", ["Bia"]],
      ["groups", ["geral"]],
    ]);
    expect(byKind(rows.filter((r) => r.key.startsWith("a:"))).map((p) => p.kind)).toEqual(["agents"]);
  });

  test("by category: in the person's order, an empty one left out, a conversation in two shown in the first", () => {
    const folders = [
      { id: "f0", name: "Vazia", items: ["a:nobody"] },
      { id: "f1", name: "Clientes", items: ["a:ada", "c:general"] },
      { id: "f2", name: "Interno", items: ["a:ada", "p:bia"] },
    ];
    const out = byFolder(rows, folders);
    expect(out.folders.map((f) => [f.folder.name, f.rows.map((r) => r.name)])).toEqual([
      ["Clientes", ["geral", "Ada"]],
      ["Interno", ["Bia"]],
    ]);
    expect(out.rest.map((r) => r.name)).toEqual(["Atlas"]);
  });

  test("a saved choice read back: anything unknown is the default's, rows with names in categories", () => {
    expect(arrangementOf(null)).toEqual(DEFAULT_ARRANGEMENT);
    expect(DEFAULT_ARRANGEMENT).toEqual({ group: "category", pins: "rows" });
    expect(arrangementOf({ group: "kind", pins: "faces" })).toEqual({ group: "kind", pins: "faces" });
    expect(arrangementOf({ group: "alphabet", pins: 3 })).toEqual(DEFAULT_ARRANGEMENT);
    expect(arrangementOf("faces")).toEqual(DEFAULT_ARRANGEMENT);
  });

  test("a category's halves: the groups, then agents and people together, each in the order the rows came", () => {
    const [ada, geral, atlas, bia] = (["a:ada", "c:general", "a:atlas", "p:bia"] as const).map((k) => row(k, null)) as [
      Listed,
      Listed,
      Listed,
      Listed,
    ];
    expect(groupsFirst([ada, geral, bia, atlas])).toEqual({ groups: [geral], direct: [ada, bia, atlas] });
    expect(groupsFirst([ada])).toEqual({ groups: [], direct: [ada] });
  });
});
