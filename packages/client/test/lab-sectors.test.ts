import { describe, expect, test } from "bun:test";
import {
  bySector,
  chatList,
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
