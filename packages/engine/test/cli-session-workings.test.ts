import { afterEach, expect, test } from "bun:test";
import { createJobHandlers, drainOutbox, postPersonMessage } from "../src";
import { cliAgent, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { GOAL, INSTRUCTION, keep, MEMORY, ownedAgent } from "./workings-fixtures";

/**
 * A CLI session keeps the text it started with and all it read, so who the agent's workings were kept from never
 * resumes its owner's (docs/adr/doug-0201-agents-answer-the-whole-team.md §3), in a conversation they share too.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** Four messages in one thread, the owner's and Bia's in turn, and what each turn of the CLI received. */
async function inTurns(cliSession: boolean) {
  f = await setup();
  const { bia } = await ownedAgent(f);
  await keep(f, `The owner's calendar: ${MEMORY}.`);
  await cliAgent(f, { cliSession });
  const { brain, seen } = scriptedCli((n) => [{ type: "done", text: `answer ${n}` }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const say = async (userId: string, body: string, threadId?: string) => {
    const posted = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, f.general.id, {
      body,
      ...(threadId ? { threadId } : {}),
    });
    await drainOutbox(f.db, handlers);
    return posted;
  };
  const root = await say(f.owner.id, "@dev what is this week?");
  await say(bia.id, "@dev and for me?", root.id);
  await say(f.owner.id, "@dev and next week?", root.id);
  await say(bia.id, "@dev and tomorrow?", root.id);
  expect(seen).toHaveLength(4);
  const [owner, teammate, ownerAgain, teammateAgain] = seen;

  const everything = (turn: unknown) => JSON.stringify(turn);
  for (const mark of [INSTRUCTION, GOAL, MEMORY]) {
    expect(everything(owner)).toContain(mark);
    expect(everything(teammate)).not.toContain(mark);
    expect(everything(teammateAgain)).not.toContain(mark);
  }
  const ids = (turns: (typeof seen)[number][]) => turns.map((t) => t.session?.id);
  expect(teammate?.session?.resume).toBe(false);
  expect(
    ids(seen.filter((_, n) => n % 2 === 0)).some((id) => ids([seen[1], seen[3]].flatMap((t) => t ?? [])).includes(id)),
  ).toBe(false);
  return { owner, teammate, ownerAgain, teammateAgain };
}

test("as a CLI session, the owner and a teammate each go on in a session of their own", async () => {
  const { owner, teammate, ownerAgain, teammateAgain } = await inTurns(true);
  expect(ownerAgain?.session).toMatchObject({ id: owner?.session?.id, resume: true });
  expect(teammateAgain?.session).toMatchObject({ id: teammate?.session?.id, resume: true });
});

test("with the default session rules, neither resumes the other's", async () => {
  await inTurns(false);
});
