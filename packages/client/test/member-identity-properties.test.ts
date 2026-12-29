import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import type { OrgRole } from "../src/api/types";
import { fullMessagesOf } from "../src/lib/chat-look";
import { memberGroups, memberRoleColor, sheetGroups } from "../src/lib/member-groups";
import { agentMemberLine, agentStatusShort, agentStatusText } from "../src/lib/presence";

test("a2d5863fd2 only an explicit false folds messages regardless of the other preferences", () => {
  forAll(tuple(bool, bool, pick([undefined, true, false])), ([advanced, simpleMode, fullMessages]) => {
    expect(fullMessagesOf({ advanced, simpleMode, fullMessages })).toBe(fullMessages !== false);
    expect(fullMessagesOf({ advanced, simpleMode })).toBe(true);
    expect(fullMessagesOf(undefined)).toBe(true);
  });
});

test("6cb8e805a6 and 50a7ea74cd a limit uses pause and its short line omits the queue", () => {
  const t = ((k: string) => k) as TFunction;
  const kinds = ["out_of_plan", "out_of_budget", "waiting_plan", "waiting_budget"] as const;
  forAll(tuple(pick(kinds), int(0, 10000), bool), ([kind, count, back]) => {
    const line = {
      kind,
      by: "auto",
      count,
      text: null,
      emoji: null,
      subject: null,
      until: back ? "2027-01-03T02:00:00Z" : null,
    } as const;
    const now = new Date("2027-01-03T01:00:00Z");
    expect(agentStatusText(t, line, "en", now)).toMatchObject({ emoji: null, icon: "pause" });
    expect(agentStatusText(t, { ...line, emoji: "💡" }, "en", now)?.emoji).toBe("💡");
    expect(agentMemberLine("work", line, null)).toEqual({ work: "work" });
    if (kind.startsWith("out_"))
      expect(agentStatusShort(t, line, "en", now)).toEqual({
        emoji: null,
        text: `presence.agent.${kind}Short${back ? " · presence.agent.backAt" : ""}`,
      });
  });
});

test("role ties keep input order and everyone never colors a member", () => {
  forAll(array(tuple(bool, bool, int(0, 5))), (rows) => {
    const roles = rows.map(([everyone, , position], i) => ({
      id: String(i),
      color: `color-${i}`,
      kind: everyone ? "everyone" : "custom",
      position,
    })) as OrgRole[];
    const roleIds = roles
      .filter((_, i) => rows[i]?.[1])
      .map((r) => r.id)
      .reverse();
    const first = roles
      .filter((r) => r.kind === "custom" && roleIds.includes(r.id))
      .sort((a, b) => a.position - b.position)[0];
    expect(memberRoleColor({ role: "member", roleIds }, roles)).toBe(first?.color);
    expect(memberRoleColor({ role: "owner", roleIds }, roles)).toBe("violet");
  });
});

test("member sheets conserve counts while filtering and inspect each unfiltered row once", () => {
  forAll(array(tuple(bool, bool, bool, bool)), (rows) => {
    const all = rows.map(([person, off, busy, found], i) => ({
      kind: person ? ("person" as const) : ("agent" as const),
      off,
      busy,
      found,
      name: String(i % 4),
      id: String(i),
    }));
    for (const found of [all, all.filter((x) => x.found)]) {
      let calls = 0;
      const groups = sheetGroups(all, found, (w) => {
        calls++;
        return w.off;
      });
      expect(calls).toBe(all === found ? all.length : all.length + found.length);
      expect(groups.map((g) => g.key)).toEqual(["agents", "people", "offline"]);
      for (const g of groups) {
        const belongs = (w: (typeof all)[number]) =>
          w.off ? g.key === "offline" : g.key === (w.kind === "person" ? "people" : "agents");
        const expected = found.filter(belongs);
        expect(g.count).toBe(all.filter(belongs).length);
        expect(g.rows).toEqual(g.key === "offline" ? expected.sort((a, b) => a.name.localeCompare(b.name)) : expected);
      }
    }
    const agents = all.filter((x) => x.kind === "agent");
    let reads = 0,
      activity = 0;
    const groups = memberGroups({
      agents,
      people: [],
      roles: [],
      presenceOf: () => undefined,
      agentOff: (id) => {
        reads++;
        return !!all[Number(id)]?.off;
      },
      busy: (id) => {
        activity++;
        return !!all[Number(id)]?.busy;
      },
    });
    expect(reads).toBe(agents.length);
    expect(activity).toBe(agents.filter((a) => !a.off).length);
    expect(groups.flatMap((g) => g.rows)).toHaveLength(agents.length);
  });
});
