import { expect, test } from "bun:test";
import { autonomySettings, chosenAutonomy, mayCall } from "../src/autonomy-settings";
import { teammatesFor } from "../src/team";

// eb585bafd4 and cbb454a588. Unchosen settings must follow the current defaults after saving.
test("every subset stores only the fields chosen and reads back with the open defaults", () => {
  const values = Object.entries({
    costly: "ask",
    go: ["pr", "pr", "bad"],
    never: ["install"],
    maxUnrequested: 0,
    maxPrsPerHour: 99,
    callAgents: "some",
    callAgentIds: ["a", "a"],
    project: " site ",
    otherProjects: true,
  });
  for (let mask = 0; mask < 1 << values.length; mask++) {
    const raw = Object.fromEntries(values.filter((_, i) => mask & (1 << i)));
    const chosen = chosenAutonomy({ ...raw, unknown: 1 });
    expect(Object.keys(chosen)).toEqual(Object.keys(raw));
    expect(autonomySettings(chosen)).toEqual(autonomySettings(raw));
    expect(autonomySettings(chosen).costly).toBe(mask & 1 ? "ask" : "go");
    expect(chosenAutonomy(Object.assign(Object.create({ costly: "ask", project: "other" }), raw))).toEqual(chosen);
  }
});

test("normalizing a project twice cannot change who may call its agents", () => {
  for (const n of [0, 1, 77, 78, 79, 80, 81]) {
    const input = { project: `${"a".repeat(n)} b ` };
    const stored = chosenAutonomy(input);
    expect(chosenAutonomy(stored)).toEqual(stored);
    expect(mayCall(input, { id: "b", autonomy: stored })).toBe(true);
  }
});

// 36da7b8347. Reporting lines bypass the caller's list, while the requesting person's access still applies.
test("team suggestions combine speaker, supervision, project and allow-list rules in roster order", () => {
  const ids = Array.from({ length: 202 }, (_, i) => String(i));
  const teammate = {
    name: "",
    handle: "",
    role: "",
    instructions: "",
    brain: "model",
    ownerUserId: "p",
    audienceMode: "everyone" as const,
    audienceRoleIds: [],
    audienceUserIds: [],
    editorUserIds: [],
    editorRoleIds: [],
    groupId: null,
    groupName: null,
  };
  for (const callAgents of ["none", "some", "all"]) {
    for (let mask = 0; mask < 16; mask++) {
      const talks = !!(mask & 1);
      const otherProjects = !!(mask & 2);
      const project = mask & 4 ? "a" : "";
      const from = { callAgents, otherProjects, project, callAgentIds: ["0", ...ids] };
      const skip = new Set(mask & 8 ? ["0", "1", "201"] : []);
      const rows = ids.map((id, i) => ({
        ...teammate,
        id,
        ownerUserId: i % 2 ? "p" : "q",
        reportsToAgentId: id === "201" ? "self" : null,
        autonomyBrakes: { project: ["a", "b", ""][i % 3] },
      }));
      const team = [{ ...teammate, id: "self", reportsToAgentId: "200", autonomyBrakes: from }, ...rows];
      const expected = rows.filter(({ id, ownerUserId, autonomyBrakes }, i) => {
        if (skip.has(id) || (!talks && ownerUserId !== "p")) return false;
        const listed = callAgents === "all" || (callAgents === "some" && i < 200);
        const same = !project || !autonomyBrakes.project || autonomyBrakes.project === project;
        return i >= 200 || (listed && (otherProjects || same));
      });
      expect(teammatesFor(team, "self", "p", skip, { talks, roleIds: [] })).toEqual(expected);
    }
  }
});
