import { expect, test } from "bun:test";
import type { TeamAgent } from "@dougbot/client";
import { supervisorChoices } from "../src/components/team/ReportsTo";

test("the supervisor picker reads links linearly and preserves order, permissions and depth", () => {
  for (const n of [12, 60, 300]) {
    let reads = 0;
    // Independent chains of length three. A source at index i can attach to
    // a target at depth d exactly when d <= i mod 3.
    const team: TeamAgent[] = Array.from({ length: n }, (_, i) => ({
      id: String(i),
      name: String(i),
      handle: `a${i}`,
      role: "",
      appearance: null,
      ownerUserId: null,
      get reportsToAgentId() {
        reads++;
        return i % 3 === 0 ? null : String(i - 1);
      },
      capabilities: [],
      busy: false,
      canTalk: true,
      canManage: i % 4 !== 0,
    }));
    for (const i of [0, 1, 2, n - 3, n - 2, n - 1]) {
      const source = team[i];
      if (!source) throw new Error("Missing source");
      const expected = team.filter((a, j) => {
        if (i % 3 > 0 && j === i - 1) return true;
        return a.canManage && (j % 3) + 1 <= i % 3;
      });
      reads = 0;
      const actual = supervisorChoices(source, team);
      expect(actual.map((a) => a.id)).toEqual(expected.map((a) => a.id));
      expect(reads).toBeLessThanOrEqual(4 * n);
    }
  }
});
