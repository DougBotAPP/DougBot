import { expect, test } from "bun:test";
import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import { cardRows, refreshAccepted } from "../src/api/proposal-cards";
import type { Proposal } from "../src/api/types";

test("card rows match a stable sort at the first requested position even with missing or repeated ids", () => {
  const sequences: string[][] = [[]];
  for (let n = 0; n < 4; n++)
    for (const seq of sequences.filter((s) => s.length === n))
      for (const id of ["a", "b", "a:b"]) sequences.push([...seq, id]);
  for (const sequence of sequences) {
    const rows = sequence.map((id, i) => ({ id, i }));
    for (const ids of sequences) {
      const expected = rows.filter((p) => ids.includes(p.id)).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
      expect(cardRows(rows, ids)).toEqual(expected);
    }
  }
});

test("c941e995a9: any batch of accepted roles, apps, settings and memories refreshes each affected key exactly once", () => {
  const types = ["agent_role", "agent_access", "agent_settings", "memory", "org_context"];
  const qc = new QueryClient();
  const calls: QueryKey[] = [];
  qc.invalidateQueries = async (filters) => {
    if (filters?.queryKey) calls.push(filters.queryKey);
  };
  for (const first of types)
    for (const second of types)
      for (const agent of ["", "a", "b"])
        for (const status of ["accepted", "refused"]) {
          calls.length = 0;
          const decided = [
            { agentId: "a", target: { type: first }, status: "accepted" },
            { agentId: agent, target: { type: second }, status },
          ] as Proposal[];
          const wanted = new Set<string>();
          const add = (...list: QueryKey[]) => {
            for (const key of list) wanted.add(JSON.stringify(key));
          };
          for (const p of decided) {
            if (p.status !== "accepted" || p.target.type === "org_context") continue;
            add(keys.agents("o"), keys.team("o"));
            if (p.target.type === "memory") {
              add(keys.orgMemories("o"), keys.teamMemories("o"));
              if (p.agentId) add(keys.memory("o", p.agentId));
            } else add(keys.agentDetail("o", p.agentId));
            if (p.target.type === "agent_settings") add(keys.channels("o"));
            if (p.target.type === "agent_access") add(keys.access("o"), keys.scopes("o", p.agentId));
          }
          refreshAccepted(qc, "o", [...decided, ...decided]);
          expect(calls.map((k) => JSON.stringify(k)).sort()).toEqual([...wanted].sort());
        }
});
