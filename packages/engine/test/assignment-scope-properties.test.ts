import { afterEach, expect, test } from "bun:test";
import { createIssue, isAssigned, type WorkActor } from "../src";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("a689a49523: assignment checks agree with the stored roster in exactly one workspace", async () => {
  const { db, pubsub, org, owner, agent } = await setup();
  const person = { type: "person", id: owner.id } as const;
  const bot = { type: "agent", id: agent.id } as const;
  const actors: WorkActor[] = [person, bot, { type: "person", id: bot.id }, { type: "agent", id: person.id }];
  const other = crypto.randomUUID();
  for (const assignees of [[], [person], [bot], [person, bot, bot]]) {
    const issue = await createIssue({ db, pubsub }, { type: "person", userId: owner.id }, org.id, {
      title: "Review",
      assignees,
    });
    for (const actor of actors) {
      const expected = issue.assignees.some((a) => a.type === actor.type && a.id === actor.id);
      expect(await isAssigned(db, issue.id, actor)).toBe(expected);
      expect(await isAssigned(db, issue.id, actor, org.id.toUpperCase())).toBe(expected);
      expect(await isAssigned(db, issue.id, actor, other)).toBe(false);
    }
    if (assignees.includes(bot))
      expect(await isAssigned(db, issue.id, { ...bot, id: bot.id.toUpperCase() }, org.id)).toBe(true);
  }
});
