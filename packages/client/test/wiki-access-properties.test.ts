import { expect, test } from "bun:test";
import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { OPEN_WIKI_ACCESS, wikiAccessDraft, wikiAccessOf } from "../src/lib/wiki";

test("even when every selected reader edits, a folder's explicit editor lists stay explicit", () => {
  for (const size of [0, 1, 24, 80]) {
    const ids = Array.from({ length: size }, (_, i) => String(i));
    const audience = { userIds: ids, roleIds: ids };
    const above = { audience: null, editors: audience, agentIds: null, agentEditorIds: ids };
    const page = { ...above, audience, agentIds: ids };
    expect(wikiAccessOf(wikiAccessDraft(page), above)).toEqual(page);
  }
});

test("a draft round trip preserves independent levels and treats every id as data", () => {
  const level = pick(["none", "view", "edit"] as const);
  forAll(
    array(tuple(level, level, level), { min: 1, max: 90 }),
    (rows) => {
      const ids = rows.map((_, i) => ["__proto__", "constructor", "toString"][i] ?? `row${i}`);
      const at = (column: number, edit = false) =>
        ids.filter((_, i) => (edit ? rows[i]?.[column] === "edit" : rows[i]?.[column] !== "none"));
      const page = {
        ...OPEN_WIKI_ACCESS,
        audience: { roleIds: at(0), userIds: at(1) },
        agentIds: at(2),
        editors: { roleIds: at(0, true), userIds: at(1, true) },
        agentEditorIds: at(2, true),
      };
      const draft = wikiAccessDraft(page);
      const next = wikiAccessDraft(wikiAccessOf(draft));
      for (const [i, id] of ids.entries())
        expect(
          [next.roles, next.users, next.agentRows].map((group) => (Object.hasOwn(group, id) ? group[id] : "none")),
        ).toEqual(rows[i] ?? []);
    },
    { maxSize: 90 },
  );
});
