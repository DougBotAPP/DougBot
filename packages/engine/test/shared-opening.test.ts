import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  bridgeToolsFor,
  computerPrompt,
  createChannel,
  createJobHandlers,
  drainOutbox,
  grantScopes,
  mcpListing,
  openPersonAgentDm,
  postPersonMessage,
  SANDBOX_SCOPE,
  SESSION_PLACEHOLDER,
} from "../src";
import { deliverNotice } from "../src/delivery";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * What a new conversation opens with is the same as the agent's last one (doug-0068 addendum 2026-12-23): the tools
 * come first in what a provider caches, then the system text, so one byte of the conversation in either makes every
 * new session pay for all of it again (measured on a Claude Max plan: 32.6k tokens written, none read).
 */

let f: Fixture;
afterEach(() => f?.close());

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

for (const cliSession of [true, false]) {
  test(`two conversations of one agent open with the same tools and system text (cliSession ${cliSession})`, async () => {
    f = await setup({ contextTools: true, askUser: true, sayNow: true, machines: true, artifactTools: true });
    const machineId = await cliAgent(f, { cliSession });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: SANDBOX_SCOPE }]);
    const opened: { tools: string; system: string; prompt: string; root?: string }[] = [];
    const { brain } = scriptedCli(async function* (_n, turn) {
      const tools = await bridgeToolsFor(
        { db: f.db, pubsub: f.pubsub, tools: f.tools },
        { orgId: f.org.id, agentId: f.agent.id, runId: turn.runId, machineId },
      );
      opened.push({
        tools: JSON.stringify(mcpListing(tools)),
        system: turn.system,
        prompt: computerPrompt(turn),
        ...(turn.threadRootId ? { root: turn.threadRootId } : {}),
      });
      yield { type: "done", text: "ok" };
    });
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id, { protocol: MACHINE_PROTOCOL_VERSION }) },
    });
    const first = await post(f, "@dev prepara o relatório de vendas");
    await drainOutbox(f.db, handlers);
    await post(f, "e os números do Sul?", first.id);
    await drainOutbox(f.db, handlers);
    await post(f, "@dev revisa a planilha de custos");
    await drainOutbox(f.db, handlers);
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "me ajuda aqui" });
    await drainOutbox(f.db, handlers);

    expect(opened.length).toBeGreaterThanOrEqual(3);
    expect(new Set(opened.map((o) => o.root)).size).toBeGreaterThanOrEqual(3);
    expect(opened[0]?.tools).toContain("run_code");
    expect(new Set(opened.map((o) => o.tools)).size).toBe(1);
    expect(new Set(opened.map((o) => o.system)).size).toBe(1);
    expect(opened[0]?.tools.match(ID)).toBeNull();
    // `run_code` fills the conversation's id in as it runs: no turn says it.
    expect(opened[0]?.tools).toContain(SESSION_PLACEHOLDER);
    for (const o of opened) expect(o.prompt).not.toContain(String(o.root));
  });
}

async function rightHandOnPlan(plan?: string) {
  f = await setup({ rightHand: true, contextTools: true, machines: true, artifactTools: true, issueTools: true });
  const hand = (await f.db.select().from(schema.agents).where(eq(schema.agents.orgId, f.org.id))).find(
    (a) => a.builtin,
  );
  if (!hand) throw new Error("no right hand");
  f.agent = hand as typeof f.agent;
  const machineId = await cliAgent(f, { model: "auto" });
  const account = crypto.randomUUID();
  await f.db.insert(schema.machineAccounts).values({
    id: account,
    orgId: f.org.id,
    machineId,
    kind: "claude_code",
    label: "Claude",
    status: "active",
    createdBy: f.owner.id,
    shared: true,
    ...(plan ? { plan } : {}),
  });
  await f.db.update(schema.agents).set({ brainAccountId: account }).where(eq(schema.agents.id, hand.id));
  const listings: string[] = [];
  const { brain, seen } = scriptedCli(async function* (_n, turn) {
    const tools = await bridgeToolsFor(
      { db: f.db, pubsub: f.pubsub, tools: f.tools },
      { orgId: f.org.id, agentId: hand.id, runId: turn.runId, machineId },
    );
    listings.push(JSON.stringify(mcpListing(tools)));
    yield { type: "done", text: "ok" };
  });
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id, { protocol: MACHINE_PROTOCOL_VERSION }) },
  });
  return { hand, handlers, seen, listings };
}

// Hold the person and privacy boundary fixed: a DM and a public channel deliberately have different rules.
test("the right hand opens separate threads for one person with byte-identical listings and system text", async () => {
  const { hand, handlers, seen, listings } = await rightHandOnPlan();
  for (const body of ["prepara o relatório de vendas", "revisa a planilha de custos"]) {
    const root = await post(f, body);
    await post(f, `@${hand.handle} ${body}`, root.id);
    await drainOutbox(f.db, handlers);
  }
  expect(seen).toHaveLength(2);
  expect(new Set(seen.map((t) => t.threadRootId)).size).toBe(2);
  expect(new Set(seen.map((t) => t.session?.id)).size).toBe(2);
  expect(seen.every((t) => t.session?.resume === false)).toBe(true);
  expect(seen[0]?.system).toContain("# Your cards");
  expect(seen[0]?.conversation).toContain("Never paste budgets");
  expect(seen[0]?.conversation).not.toContain("# Their own computer");
  expect(seen[1]?.system).toBe(seen[0]?.system);
  expect(listings[0]).toContain("tool_call");
  expect(listings[0]?.match(ID)).toBeNull();
  expect(listings[1]).toBe(listings[0]);
});

test("the right hand opens on the same system text for an owner, a member, a channel and nobody", async () => {
  const { hand, handlers, seen } = await rightHandOnPlan();
  const member = await addMember(f.db, f.org.id, "member", "Ana");
  const notices = await createChannel(f.db, f.owner.id, f.org.id, { name: "avisos" });
  await f.db
    .insert(schema.channelMembers)
    .values({ orgId: f.org.id, channelId: notices.id, agentId: hand.id })
    .onConflictDoNothing();
  for (const userId of [f.owner.id, member.id]) {
    const dm = await openPersonAgentDm(f.db, f.org.id, userId, hand.id);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, dm.id, { body: "prepara o relatório" });
    await drainOutbox(f.db, handlers);
  }
  await post(f, `@${hand.handle} prepara o relatório`);
  await drainOutbox(f.db, handlers);
  await f.db.transaction((tx) =>
    deliverNotice(tx, {
      orgId: f.org.id,
      channelId: notices.id,
      threadId: null,
      agentId: hand.id,
      hop: 0,
      stretchId: null,
      notice: { kind: "agent_note", text: "O agente parou" },
    }),
  );
  await drainOutbox(f.db, handlers);

  expect(seen).toHaveLength(4);
  expect(seen.every((t) => t.session?.resume === false)).toBe(true);
  expect(new Set(seen.map((t) => t.system)).size).toBe(1);
  const [owner, ana, channel, nobody] = seen.map((t) => t.conversation ?? "");
  // What is each one's own opens the conversation, and nobody reads another's.
  expect(owner).toContain("an owner of this workspace");
  expect(owner).toContain("# Their own computer");
  expect(ana).toContain("Ana. You act with their permissions");
  expect(ana).toContain("They can't:");
  expect(ana).not.toContain("# Their own computer");
  expect(channel).toContain("A channel others read");
  expect(nobody).toContain("Nobody: another agent or the system started this run");
  expect(nobody).not.toContain("You act with their permissions");
});

for (const [plan, model] of [
  ["pro", "sonnet"],
  ["max", "opus"],
] as const)
  test(`the right hand on "Automático" thinks with ${model} on a ${plan} plan, and a chosen model stays`, async () => {
    const { hand, handlers, seen } = await rightHandOnPlan(plan);
    await post(f, `@${hand.handle} prepara o relatório de vendas`);
    await drainOutbox(f.db, handlers);
    expect(seen[0]?.model).toBe(model);
    await f.db.update(schema.agents).set({ brainModel: "opus" }).where(eq(schema.agents.id, hand.id));
    await post(f, `@${hand.handle} revisa a planilha de custos`);
    await drainOutbox(f.db, handlers);
    expect(seen[1]?.model).toBe("opus");
  });
