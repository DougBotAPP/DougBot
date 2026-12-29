import { expect, test } from "bun:test";
import type { TeamAgent } from "../src/api/types";
import { arrangeConversations, byFolder, bySector, sectorFolders } from "../src/lib/lab-list";
import {
  type ChartNode,
  chartByPerson,
  lineSize,
  lineTop,
  mapColumns,
  reportsTo,
  supervisors,
} from "../src/lib/team-views";

const ids = ["a", "b", "constructor", "__proto__"];
const people = new Set(["p", "q"]);
const groups = [{ id: "g", name: "G", agentIds: ids.slice(2), leadUserId: "p" }];

function agent(id: string, i: number, reportsToAgentId: string | null): TeamAgent {
  return {
    id,
    name: id,
    handle: id,
    role: "",
    appearance: null,
    ownerUserId: ["p", "q", "left", null][i] ?? null,
    capabilities: [],
    busy: false,
    canTalk: true,
    reportsToAgentId,
  };
}

function drawn(node: ChartNode): string[] {
  return [node.agent.id, ...node.reports.flatMap(drawn)];
}

// 36da7b8347. A stale cycle gives each participant its own root. A line entering it stops at the first participant.
test("every possible reporting graph on up to four agents draws exactly its visible column members", () => {
  for (let n = 1; n <= ids.length; n++) {
    const choices = [null, "missing", ...ids.slice(0, n)];
    for (let graph = 0; graph < choices.length ** n; graph++) {
      const team = ids
        .slice(0, n)
        .map((id, i) => agent(id, i, choices[Math.floor(graph / choices.length ** i) % choices.length] ?? null));
      for (const skip of [undefined, ids[0]]) {
        const shown = team.filter((a) => a.id !== skip);
        const cols = chartByPerson(team, groups, people, (a) => a.id === skip);
        expect(cols.flatMap((c) => c.agents.map((a) => a.id)).sort()).toEqual(shown.map((a) => a.id).sort());
        expect(supervisors(shown)).toEqual(
          shown.filter((s) => shown.some((a) => a.id !== s.id && a.reportsToAgentId === s.id)),
        );
        for (const c of cols) {
          expect(c.nodes.flatMap(drawn).sort()).toEqual(c.agents.map((a) => a.id).sort());
          expect(c.nodes.reduce((n, r) => n + 1 + lineSize(r), 0)).toBe(c.agents.length);
          for (const row of c.agents) {
            const path: TeamAgent[] = [];
            let at = row;
            while (!path.includes(at)) {
              path.push(at);
              const parent = shown.find((p) => p.id === at.reportsToAgentId);
              if (!parent) break;
              at = parent;
            }
            expect(lineTop(row, shown)).toBe(at);
            expect(reportsTo(row, groups, people, shown)).toBe(c.personId);
            expect(c.personId).toBe(
              at.ownerUserId && people.has(at.ownerUserId) ? at.ownerUserId : ids.slice(2).includes(at.id) ? "p" : null,
            );
          }
        }
      }
    }
  }
});

test("each visible membership contributes once in team order, with unknown channels alone counting as none", () => {
  const order = ["__proto__", "c", "constructor"];
  const options = ["hidden", ...order, "c"];
  for (let mask = 0; mask < 2 ** options.length; mask++) {
    const team = ids.map((id, i) => ({
      ...agent(id, i, null),
      channelIds: options.filter((_, k) => ((mask + i) >>> k) & 1),
    }));
    const visible = team.slice(1);
    const expected = [...order, null]
      .map((channelId) => ({
        channelId,
        agents: visible.filter((a) =>
          channelId ? a.channelIds.includes(channelId) : !a.channelIds.some((k) => order.includes(k)),
        ),
      }))
      .filter((c) => c.agents.length);
    expect(mapColumns(team, order, (a) => a.id === ids[0])).toEqual(expected);
  }
});

test("every overlap of two departments and pinned chats puts a row in its first visible section only", () => {
  const rows = ids.slice(0, 3).map((id, i) => ({ name: id, key: `a:${id}` as const, at: String(3 - i) }));
  const select = (mask: number) => rows.filter((_, k) => mask & (1 << k));
  for (let a = 0; a < 8; a++)
    for (let b = 0; b < 8; b++) {
      const sectors = [a, b].map((mask, i) => ({
        id: String(i),
        name: String(i),
        agentIds: select(mask).map((r) => r.name),
      }));
      const folders = sectorFolders(sectors);
      const assigned = [select(a), select(b & ~a)];
      const rest = select(~(a | b));
      expect(bySector(rows, sectors).sectors.map((c) => c.rows)).toEqual(assigned.filter((c) => c.length));
      expect(bySector(rows, sectors).rest).toEqual(rest);
      expect(byFolder(rows, folders).folders.map((c) => c.rows)).toEqual(assigned.filter((c) => c.length));
      expect(byFolder(rows, folders).rest).toEqual(rest);
      for (let pins = 0; pins < 8; pins++) {
        const listed = arrangeConversations([...rows].reverse(), new Set(select(pins).map((r) => r.key)), folders);
        expect(listed.pinned).toEqual(select(pins));
        expect(listed.folders.map((f) => f.rows)).toEqual([select(a & ~pins), select(b & ~(a | pins))]);
        expect(listed.rest).toEqual(select(~(a | b | pins)));
      }
    }
});
