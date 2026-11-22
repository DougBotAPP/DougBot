import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import type { ToolSource } from "../src";
import {
  buildRunContext,
  createConnectionRequestToolSource,
  drainOutbox,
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

/**
 * A message sent right after the pencil while the agent's run from before still works or waits (here on a connection)
 * starts a run of its own in the new session: the old run never reads it, the model call for it carries only the new
 * session, and its reply is the new session's (`inCurrentSession`, run-scope.ts).
 */
describe("a message after the pencil never joins the session before's run", () => {
  const text = (req: ModelRequest) => JSON.stringify(req.messages);
  const callsWith = (marker: string) => f.provider.calls.filter((c) => text(c.request).includes(marker));

  /** The new message's own run, its meta, and its reply as the new session shows it. */
  async function afterThePencil(dmId: string, oldRunId: string, newId: string) {
    const [message] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, newId));
    expect(message?.meta.steeredRunIds).toBeUndefined();
    const [old] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, oldRunId));
    expect(old?.pendingMessageIds ?? []).not.toContain(newId);
    const [own] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, f.org.id), eq(schema.agentRuns.triggerMessageId, newId)));
    if (!own) throw new Error("the new message started no run");
    const [current] = await listSessions(f.db, f.owner.id, f.org.id, dmId);
    expect(current?.current).toBe(true);
    expect(current?.heldRunIds).toEqual([oldRunId]);
    // Its reply is the new session's: after its start, from a run the session doesn't hold away.
    const replies = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.agentRunId, own.id)));
    const reply = replies.find((m) => m.authorType === "agent" && !m.meta.notice);
    expect(reply && current && reply.createdAt >= new Date(current.startedAt)).toBe(true);
    expect(current?.heldRunIds).not.toContain(own.id);
    expect(reply?.body).toBe("Resposta nova.");
    return own;
  }

  test("a run at work: it finishes in the session before, the new message gets its own run and answer", async () => {
    let dmId = "";
    let newId = "";
    const slow: ToolSource = {
      name: "slow",
      tools: async () => [
        {
          name: "research",
          description: "Research the supplier",
          scope: "",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          async execute() {
            // While the run works: the pencil, then a new message.
            await startSession(f.db, f.owner.id, f.org.id, dmId);
            await tick();
            newId = (
              await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dmId, {
                body: "MARK-NEW outra coisa agora",
              })
            ).id;
            return { content: "pesquisa ok" };
          },
        },
      ],
    };
    f = await setup({
      toolSources: [slow],
      reply: (req: ModelRequest) => {
        const all = text(req);
        if (all.includes("MARK-NEW")) return { chunks: ["Resposta nova."] };
        if (all.includes("pesquisa ok")) return { chunks: ["Pesquisa feita."] };
        return { chunks: ["Pesquisando."], toolUses: [{ name: "research", input: {} }] };
      },
    });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    dmId = dm.id;
    const before = await say(dm.id, "MARK-OLD pesquisa o fornecedor 77");
    await drainOutbox(f.db, f.handlers);
    await drainOutbox(f.db, f.handlers);

    await afterThePencil(dm.id, before.run.id, newId);
    // Every call that read the new message read only the new session; the old run never read it.
    const fresh = callsWith("MARK-NEW");
    expect(fresh.length).toBeGreaterThan(0);
    for (const call of fresh) expect(text(call.request)).not.toContain("MARK-OLD");
    const [old] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, before.run.id));
    expect(old?.status).toBe("done");
  });

  test("a run parked on a connection: the new message starts its own run, the parked one waits on", async () => {
    f = await setup({
      reply: ((req: ModelRequest) => {
        const all = text(req);
        if (all.includes("MARK-NEW")) return { chunks: ["Resposta nova."] };
        if (all.includes("tool_result")) return { chunks: ["ok"] };
        return {
          chunks: [],
          toolUses: [
            {
              name: "request_connection",
              input: { service: "GitHub", why: "Para ler as issues abertas.", next: "list the open issues" },
            },
          ],
        };
      }) as never,
      toolSources: [createConnectionRequestToolSource({ pubsub: undefined, catalog: { oauthApps: {} } })],
    });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const before = await say(dm.id, "MARK-OLD list the open github issues");
    await drainOutbox(f.db, f.handlers);
    const [parked] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, before.run.id));
    expect(parked?.status).toBe("waiting_input");

    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    await tick();
    const next = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, {
      body: "MARK-NEW e agora?",
    });
    await drainOutbox(f.db, f.handlers);

    await afterThePencil(dm.id, before.run.id, next.id);
    const fresh = callsWith("MARK-NEW");
    expect(fresh.length).toBeGreaterThan(0);
    for (const call of fresh) expect(text(call.request)).not.toContain("MARK-OLD");
    const [still] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, before.run.id));
    expect(still?.status).toBe("waiting_input");
  });

  test("the new session's run never hears of the one before's task still at work beside it", async () => {
    f = await setup();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const before = await say(dm.id, "MARK-OLD pesquisa o fornecedor 77");
    await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, before.run.id));
    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    await tick();
    const after = await say(dm.id, "MARK-NEW outra coisa agora");
    expect(after.run.id).not.toBe(before.run.id);
    const [built] = [await buildRunContext(f.db, after.run, f.agent, { maxMessages: 30 })];
    const everything = JSON.stringify(built);
    expect(everything).toContain("MARK-NEW");
    expect(everything).not.toContain("MARK-OLD");
  });
});
