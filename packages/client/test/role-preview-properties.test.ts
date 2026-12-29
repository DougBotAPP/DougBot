import { expect, test } from "bun:test";
import type { OrgRole } from "../src/api/types";
import { isRoutineRun, sameList } from "../src/lib/agent-edit";
import {
  approvalCargos,
  changedLists,
  INVITE_LINK_DEFAULTS,
  inviteSources,
  sameChoices,
} from "../src/lib/invite-start";
import { suggestRefusal } from "../src/lib/join-requests";
import { addsAgentsTo } from "../src/lib/permissions";
import {
  areaRows,
  COMPUTERS_ROW,
  deleteLeavers,
  grants,
  holdersAfter,
  leaves,
  levelOn,
  permissionAreas,
  rankOf,
  removes,
  rolesOf,
  rowHolders,
  SUMMARY_ORDER,
  whoStart,
  withRow,
} from "../src/lib/roles";

function role(id: string, permissions: string[], over: Partial<OrgRole> = {}): OrgRole {
  return {
    id,
    name: id,
    permissions,
    kind: "custom",
    editable: true,
    givable: true,
    icon: "shield",
    color: "teal",
    position: 1,
    people: 0,
    hoist: false,
    mentionable: false,
    ...over,
  };
}
const ladder = ["own_browsers", "own_computers", "control_browsers", "control_computers"];
const ids = ["a", "b", "above", "admin", "unknown"];
const people = Array.from({ length: 32 }, (_, mask) => ({
  userId: String(mask),
  role: "member" as const,
  roleIds: ids.filter((_, i) => mask & (1 << i)),
}));

test("the permission catalog covers each key once and each ladder subset grants exactly a prefix", () => {
  const areas = permissionAreas();
  const keys = areas.flatMap((a) => a.keys);
  expect(keys.toSorted()).toEqual(SUMMARY_ORDER.filter((k) => k !== "administrator").sort());
  expect(areas.flatMap(areaRows).filter((r) => r === COMPUTERS_ROW)).toHaveLength(1);
  for (let mask = 0; mask < 16; mask++) {
    const own = ladder.filter((_, i) => mask & (1 << i));
    const highest = mask ? Math.floor(Math.log2(mask)) + 1 : 0;
    expect(grants(own)).toEqual(new Set(ladder.slice(0, highest)));
    for (const extra of [[], ["administrator"], ["__proto__", "constructor"]]) {
      const input = [...extra, ...own, "post"];
      expect(levelOn(input, COMPUTERS_ROW)).toBe(highest);
      for (const [i, key] of ladder.entries()) expect(levelOn(input, key)).toBe(Number(i < highest));
      for (let n = 0; n <= 4; n++)
        expect(withRow(input, COMPUTERS_ROW, n)).toEqual([...extra, "post", ...ladder.slice(Math.max(0, n - 1), n)]);
    }
  }
});

test("56f97eda97 17133e0c3c: only writable roles start checked, rechecking the initiating role keeps its permission", () => {
  for (const row of ["post", COMPUTERS_ROW])
    for (let low = 0; low <= (row === "post" ? 0 : 3); low++) {
      const keep = low + 1;
      const roles = [
        role("a", []),
        role("b", withRow([], row, keep)),
        role("above", [], { editable: false }),
        role("admin", ["administrator"]),
        role("all", [], { kind: "everyone" }),
      ];
      for (const start of ["holders", "all", { but: "a" }] as const) {
        const ticked = whoStart(roles, row, keep, start);
        expect([...ticked]).toEqual(start === "all" ? ["a", "b"] : ["b"]);
        ticked.add("a");
        expect(
          rowHolders(roles, row, { everyone: false, ticked }, { low, keep, from: { id: "a", level: low } }),
        ).toEqual({
          everyone: low,
          roles: [
            { id: "a", level: keep },
            { id: "b", level: keep },
          ],
        });
      }
      expect(
        rowHolders(roles, row, { everyone: false, ticked: new Set() }, { low: 0, keep: 0 }).roles.every(
          (r) => r.level >= 0,
        ),
      ).toBe(true);
    }
});

test("a preview compares each person's highest grants and preserves directory order, even with repeated role IDs", () => {
  const directory = [
    ...people,
    { userId: "owner", role: "owner" as const, roleIds: ["a"] },
    { userId: "none", role: "member" as const, roleIds: [] },
  ];
  const keys = (n: number) => (n ? [ladder[n - 1] as string] : []);
  for (let base = 0; base <= 4; base++)
    for (let next = 0; next <= 4; next++)
      for (let a = 0; a <= 4; a++)
        for (let b = 0; b <= 4; b++) {
          const roles = [
            role("all", keys(base), { kind: "everyone" }),
            role("above", keys(2), { editable: false }),
            role("admin", ["administrator"]),
            role("a", keys(a)),
            role("a", keys(1)),
            role("b", keys(b)),
          ];
          const change = holdersAfter(directory, roles, COMPUTERS_ROW, {
            everyone: next,
            roles: [{ id: "a", level: b }],
          });
          const delta = (p: (typeof directory)[number]) => {
            const has = (id: string) => p.roleIds.includes(id);
            const fixed = p.role === "owner" || has("admin") ? 4 : has("above") ? 2 : 0;
            return (
              Math.max(fixed, next, has("a") ? b : 0) -
              Math.max(fixed, base, has("a") ? Math.max(a, 1) : 0, has("b") ? b : 0)
            );
          };
          expect(change.losing).toEqual(directory.filter((p) => delta(p) < 0));
          expect(change.gaining).toEqual(directory.filter((p) => delta(p) > 0));
        }
});

test("a role deletion lists each affected member once, in first channel then directory order", () => {
  for (let stride = 1; stride <= 8; stride++) {
    const channels = ids.map((id, i) => ({
      id,
      createdByUserId: String(i),
      visibility: i === 1 ? "public" : "private",
      audienceRoleIds: i === 2 ? ["b"] : ["a", id],
    }));
    const members = (id: string) =>
      people
        .filter((_, i) => i % stride === ids.indexOf(id) % stride)
        .map((p) => p.userId)
        .reverse();
    const directory = [...people, ...people.slice(0, 3)];
    const expected = channels.flatMap((c) =>
      directory.filter(
        (p) =>
          c.visibility === "private" &&
          c.audienceRoleIds.includes("a") &&
          members(c.id).includes(p.userId) &&
          p.userId !== c.createdByUserId &&
          p.roleIds.includes("a") &&
          !p.roleIds.some((r) => r !== "a" && c.audienceRoleIds.includes(r)),
      ),
    );
    expect(deleteLeavers({ id: "a" }, channels, members, directory)).toEqual([...new Set(expected)]);
  }
});

test("dd419c9d60: a role above the approver is disclosed and unchanged choices never get sent again", () => {
  const roles = [
    role("b", [], { givable: false }),
    role("a", []),
    role("all", [], { kind: "everyone", givable: false }),
  ];
  for (const p of people) {
    expect(approvalCargos(roles, p.roleIds)).toEqual({
      given: p.roleIds.filter((id) => id === "a"),
      leftOut: p.roleIds.filter((id) => id === "b"),
    });
    const was = { roleIds: p.roleIds, channelIds: ["channel"], agentIds: ["agent"] };
    expect(changedLists(was, { ...was, roleIds: p.roleIds.toReversed() })).toEqual({});
    expect(changedLists(was, { ...was, channelIds: [] })).toEqual({ channelIds: [] });
  }
});

test("an invite keeps item namespaces separate and reports the highest selected source", () => {
  for (const position of [0, 2]) {
    const roles = [
      role("a", [], { channelIds: ["x"], agentIds: ["y"], position }),
      role("b", [], { channelIds: ["y", "x"], agentIds: ["x"] }),
    ];
    expect(inviteSources(roles, ["b", "a"], "channelIds").get("x")?.id).toBe(position ? "b" : "a");
    expect(inviteSources(roles, ["a", "b"], "agentIds").get("x")?.id).toBe("b");
  }
});

test("delimiters and empty IDs cannot conceal changes in invite lists or link choices", () => {
  const lists = [
    [],
    [""],
    ["a", "b"],
    ["a\nb"],
    ["a", "b,c"],
    ["a,b", "c"],
    ["a", "a"],
    ["a"],
    ["constructor", "__proto__"],
  ];
  for (const a of lists)
    for (const b of lists) {
      const expected = JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted());
      expect(sameList(a, b)).toBe(expected);
      for (const key of ["roleIds", "channelIds", "agentIds"] as const) {
        const left = { ...INVITE_LINK_DEFAULTS, [key]: a },
          right = { ...INVITE_LINK_DEFAULTS, [key]: b };
        expect(sameChoices(left, right)).toBe(expected);
        expect(changedLists(left, right)).toEqual(expected ? {} : { [key]: b });
      }
    }
  for (const code of ["__proto__", "constructor", "toString", "unknown"]) expect(suggestRefusal(code)).toBeUndefined();
});

test("74d19dc5d6: a server-marked routine remains visible under every text fallback", () => {
  for (const what of ["", "hidden", "@ada run", "unrelated"])
    for (const prompts of [[], [""], ["run"]]) expect(isRoutineRun({ what, routine: true }, prompts, "ada")).toBe(true);
});

test("b6e1aac44d d94d2dde47: placing agents requires membership with post rights or channel management", () => {
  for (let mask = 0; mask < 16; mask++) {
    const isMember = !!(mask & 1),
      author = !!(mask & 2),
      post = !!(mask & 4),
      manage = !!(mask & 8);
    const permissions = [...(post ? ["post"] : []), ...(manage ? ["manage_channels"] : [])];
    expect(addsAgentsTo({ isMember, createdByUserId: author ? "me" : "other" }, "me", { permissions })).toBe(
      manage || (isMember && (author || post)),
    );
  }
});

test("c56d181b83: the highest custom role decides removal, and the last owner cannot leave", () => {
  const custom = ["above", "admin", "a", "b"].map((id, position) => role(id, [], { position }));
  const all = role("all", [], { kind: "everyone", position: custom.length });
  const roles = [all, ...custom.toReversed()];
  for (const p of people) {
    const expected = custom.filter((r) => p.roleIds.includes(r.id));
    for (const type of ["member", "owner"] as const) {
      const target = { ...p, role: type, roleIds: ["all", ...p.roleIds, ...p.roleIds] };
      const highest = expected[0]?.position ?? Infinity;
      expect(rolesOf(target, roles)).toEqual(expected);
      expect(rankOf(target, roles)).toBe(type === "owner" ? -1 : highest);
      for (const role of ["member", "owner"] as const) {
        const viewer = { role, userId: "v" };
        expect(leaves(viewer, [viewer, target])).toBe(role !== "owner" || type === "owner");
        for (const rank of [null, 0, 1, 2, 3]) {
          const may = role === "owner" || (type !== "owner" && rank !== null && rank < highest);
          const admin = { ...viewer, rank, permissions: ["manage_members"] };
          expect(removes(admin, target, roles)).toBe(may);
          expect(removes({ ...admin, userId: target.userId }, target, roles)).toBe(false);
          expect(removes({ ...admin, permissions: [] }, target, roles)).toBe(false);
        }
      }
    }
  }
});
