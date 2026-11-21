import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  buildRunContext,
  listSessions,
  openPersonAgentDm,
  postPersonMessage,
  reopenSession,
  sessionMessages,
  startSession,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/** "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md): a boundary the agent's context respects. */

let f = undefined as unknown as Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

const tick = () => new Promise((r) => setTimeout(r, 15));

/** A person's message in their DM with the fixture's agent, and the run it started. */
async function say(dmId: string, body: string) {
  const message = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dmId, { body });
  const [run] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(and(eq(schema.agentRuns.orgId, f.org.id), eq(schema.agentRuns.triggerMessageId, message.id)));
  if (!run) throw new Error("no run");
  await tick();
  return { message, run };
}

const historyOf = async (run: typeof schema.agentRuns.$inferSelect) =>
  JSON.stringify((await buildRunContext(f.db, run, f.agent, { maxMessages: 30 })).messages);

describe("a conversation's sessions", () => {
  test("a new session starts the agent fresh; the earlier one stays listed and reopens", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    expect(await listSessions(f.db, f.owner.id, f.org.id, dm.id)).toEqual([]);
    const before = await say(dm.id, "O código do cofre é 4417");
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, before.run.id));

    const started = await startSession(f.db, f.owner.id, f.org.id, dm.id);
    expect(started).toMatchObject({ current: true, heldRunIds: [] });
    await tick();
    const after = await say(dm.id, "Bom dia, monta o relatório");
    const fresh = await historyOf(after.run);
    expect(fresh).toContain("monta o relatório");
    expect(fresh).not.toContain("4417");
    // The first session, named after what the person said in it, and the current one, first.
    const sessions = await listSessions(f.db, f.owner.id, f.org.id, dm.id);
    expect(sessions.map((s) => [s.id === null ? "first" : "new", s.current, s.title])).toEqual([
      ["new", true, "Bom dia, monta o relatório"],
      ["first", false, "O código do cofre é 4417"],
    ]);
    const earlier = await sessionMessages(f.db, f.owner.id, f.org.id, dm.id, null);
    expect(earlier.map((m) => m.body)).toEqual(["O código do cofre é 4417"]);

    // Reopened: the earlier session is in the next run's context again, and the one before it stays listed.
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, after.run.id));
    await reopenSession(f.db, f.owner.id, f.org.id, dm.id, null);
    await tick();
    const again = await say(dm.id, "Qual era o código mesmo?");
    const reopened = await historyOf(again.run);
    expect(reopened).toContain("4417");
    expect(reopened).not.toContain("monta o relatório");
    expect((await listSessions(f.db, f.owner.id, f.org.id, dm.id)).map((s) => s.title)).toEqual([
      "Qual era o código mesmo?",
      "Bom dia, monta o relatório",
      "O código do cofre é 4417",
    ]);
  });

  test("a run at work keeps the session it started in", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const working = await say(dm.id, "Pesquisa os preços do fornecedor 77");
    const started = await startSession(f.db, f.owner.id, f.org.id, dm.id);
    expect(started?.heldRunIds).toEqual([working.run.id]);
    await tick();
    // Read again after the boundary (a run that waited and goes on): it still has what it was asked.
    expect(await historyOf(working.run)).toContain("fornecedor 77");
  });

  test("only who reads the conversation starts, lists or reopens its sessions", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const other = await addMember(f.db, f.org.id, "member", "Caio");
    await expect(startSession(f.db, other.id, f.org.id, dm.id)).rejects.toThrow();
    await expect(listSessions(f.db, other.id, f.org.id, dm.id)).rejects.toThrow();
    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    // The current session isn't "reopened".
    const [current] = await listSessions(f.db, f.owner.id, f.org.id, dm.id);
    await expect(reopenSession(f.db, f.owner.id, f.org.id, dm.id, current?.id ?? null)).rejects.toThrow();
  });
});
