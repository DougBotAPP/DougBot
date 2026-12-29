import { afterEach, expect, test } from "bun:test";
import { insertContextItem, normalizeSubject } from "../src/context/items";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
test("context prefixes preserve whole characters at the storage limits", async () => {
  const f = await setup();
  for (const letter of ["🚀", "𐐀", "ç"]) {
    for (const space of [0, 1, 2, 3]) {
      const raw = (max: number) => `${"a".repeat(max - space) + letter}end`;
      const prefix = (max: number) =>
        "a".repeat(max - space) + (letter.length <= space ? `${letter}end`.slice(0, space) : "");
      const row = await insertContextItem(f.db, {
        orgId: f.org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: f.agent.id,
        agentId: f.agent.id,
        title: raw(300),
        content: raw(8000),
      });
      expect(row.title).toBe(prefix(300));
      expect(row.content).toBe(prefix(8000));
      expect(normalizeSubject(raw(200))).not.toMatch(/[\ud800-\udfff]/u);
    }
  }
});
