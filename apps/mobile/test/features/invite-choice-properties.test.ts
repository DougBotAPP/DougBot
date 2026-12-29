import { expect, test } from "bun:test";
import { array, bool, forAll, pick, record } from "@dougbot/ui/testing/property";
import {
  agentLines,
  draftFrom,
  flipStart,
  linkChanges,
  membersByName,
  startOf,
} from "../../src/features/members/logic";
import { translator } from "./fixtures";

test("3fecdf1ed2: an item excluded from a role can be added manually after dropping the role", () => {
  for (const kind of ["agentIds", "channelIds"] as const)
    for (const id of ["a", "b", "missing", "__proto__"])
      for (const other of [true, false]) {
        const roles = [
          { id: "one", [kind]: [id, "shared"] },
          { id: "two", [kind]: ["shared"] },
        ];
        const initial = draftFrom(roles, { roleIds: ["one", "two"], [kind]: ["shared"] });
        const dropped = { ...initial, roleIds: other ? ["two"] : [] };
        const ticked = { ...dropped, ...flipStart(roles, dropped, kind, id) };
        expect(startOf(roles, ticked)[kind]).toEqual(other ? ["shared", id] : [id]);
        const unticked = { ...ticked, ...flipStart(roles, ticked, kind, id) };
        expect(startOf(roles, unticked)).toEqual(startOf(roles, dropped));
      }
});

test("sorting a directory preserves ties and the order for each locale without changing the query", () => {
  forAll(
    record({
      names: array(pick(["Änne", "ana", "Ana", "áNa", "I", "İ", "ß", "ss", "Å", "Z", "Ö", "👍", ""])),
      locale: pick(["tr", "pt-BR", "de", "sv", undefined]),
    }),
    ({ names, locale }) => {
      const rows = Object.freeze(names.map((name, id) => ({ name, id })));
      expect(membersByName(rows, locale)).toEqual(
        [...rows].sort((a, b) => a.name.localeCompare(b.name, locale, { sensitivity: "base" })),
      );
    },
  );
});

const ids = pick(["a", "b", "c", "shared", "__proto__"]);
const kind = pick(["agentIds", "channelIds"] as const);
const selection = record({ agentIds: array(ids), channelIds: array(ids) });
test("3fecdf1ed2: after switching roles, ticking changes only one item on the selected list", () => {
  forAll(
    record({ given: selection, own: selection, steps: array(record({ id: ids, kind, switchRole: bool })) }),
    ({ given, own, steps }) => {
      const roles = [{ ...own, id: "role" }];
      let draft = draftFrom(roles, { ...given, roleIds: ["role"] });
      const sets = () => {
        const { channelIds, agentIds } = startOf(roles, draft);
        return { channelIds: new Set(channelIds), agentIds: new Set(agentIds) };
      };
      expect(sets()).toEqual({ channelIds: new Set(given.channelIds), agentIds: new Set(given.agentIds) });
      for (const step of steps) {
        if (step.switchRole) draft.roleIds = draft.roleIds.length ? [] : ["role"];
        const expected = sets();
        const selected = expected[step.kind];
        if (!selected.delete(step.id)) selected.add(step.id);
        draft = { ...draft, ...flipStart(roles, draft, step.kind, step.id) };
        expect(sets()).toEqual(expected);
      }
    },
  );
});

test("dd419c9d60: a link edit never resubmits reordered lists or unchanged limits", () => {
  forAll(
    record({
      items: selection,
      roles: array(ids),
      edit: pick(["agentIds", "channelIds", "roleIds"] as const),
      never: bool,
    }),
    ({ items, roles, edit, never }) => {
      const before = { ...items, roleIds: roles, maxUses: 5, neverExpires: never ? (true as const) : undefined };
      const after = {
        channelIds: [...items.channelIds].reverse(),
        agentIds: [...items.agentIds].reverse(),
        roleIds: [...roles].reverse(),
      };
      const draft = { maxUses: 5, expiresIn: never ? ("never" as const) : null };
      expect(linkChanges(before, after, draft)).toEqual({});
      after[edit].push("new");
      expect(linkChanges(before, after, draft)).toEqual({ [edit]: after[edit] });
    },
  );
});

test("d484f083d4: while roles load no selection disables the agent list", async () => {
  const t = await translator("pt-BR");
  forAll(array(ids), (roleIds) => expect(agentLines(t, { roles: [], roleIds })).toEqual({ off: false, lines: [] }));
});
