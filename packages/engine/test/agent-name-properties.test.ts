import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  agentNamePrompts,
  agentsByHandle,
  currentHandles,
  enableCaches,
  renamedAgentsPrompt,
  updateMyProfile,
} from "../src";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { agents, importItems } = schema;
test("e8dd115582 82a4e39903 a member's current handle takes precedence over a historical import ID", async () => {
  const { db, org, agent, owner } = await setup();
  const key = "agent-e9665a97-c8d5-423f-ae59-25c1d0a1b2c3";
  const old = key.slice(0, 32);
  await db.insert(importItems).values({
    orgId: org.id,
    sourceApp: "openbotrun",
    sourceRef: "fixture",
    kind: "agent",
    key,
    targetId: agent.id,
    hash: "test",
    createdByUserId: owner.id,
  });
  for (const warm of [false, true]) {
    enableCaches(warm);
    try {
      for (const handle of ["ana", old, "ana"]) {
        await updateMyProfile(db, owner.id, org.id, { handle });
        const names = [old, "absent", old, "dev"];
        expect(await currentHandles(db, org.id, names)).toEqual(
          names.map((h) => (h === old && handle !== old ? "dev" : h)),
        );
        const named = await agentsByHandle(db, org.id, [`@${old.toUpperCase()}`]);
        expect(named.rowOf(old)?.id).toBe(handle === old ? undefined : agent.id);
        expect((await renamedAgentsPrompt(db, org.id, [`@${old}`])).includes("@dev")).toBe(handle !== old);
      }
    } finally {
      enableCaches(false);
    }
  }
});

test("1cd3cad8b3 quoted, literal and email handles never enter the archive or rename notes", async () => {
  const { db, org, agent } = await setup();
  await db
    .update(agents)
    .set({ previousHandles: ["earlier"] })
    .where(eq(agents.id, agent.id));
  await db
    .insert(agents)
    .values({ orgId: org.id, handle: "retired", name: "R", model: "test", archivedAt: new Date() });
  for (const wrap of [
    (s: string) => `> ${s}`,
    (s: string) => `\`${s}\``,
    (s: string) => `name${s}.example`,
    (s: string) => `https://example.org/${s}`,
  ]) {
    const texts = ["unrelated", wrap("@earlier"), wrap("@retired")];
    expect(await agentNamePrompts(db, org.id, texts)).toEqual(["", ""]);
    texts.push("@EARLIER @Retired", "@earlier @retired");
    const [archived, renamed] = await agentNamePrompts(db, org.id, texts);
    expect(archived).toContain("@retired is archived");
    expect(renamed.split("@earlier is @dev")).toHaveLength(2);
  }
});
