import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  buildRunContext,
  createAgent,
  createToolGateway,
  createWhatsAppAccount,
  createWhatsAppToolSource,
  decideApproval,
  handleWhatsAppEvent,
  type InvokeResult,
  insertMessage,
  openPersonAgentDm,
  RIGHT_HAND,
  type RoutineBrief,
  type ToolContext,
  updateWhatsAppAccount,
  type WhatsAppAgentDeps,
} from "../src";
import { missingConnectors } from "../src/connectors/listing";
import { whatsappRoutineLine } from "../src/whatsapp/routine-line";
import { addMember, type Fixture, setup } from "./fixtures";
import { channelRoutine, routineRow } from "./routine-fixtures";

/**
 * A routine sends on WhatsApp as its agent does in a conversation: with a card, unless "Sempre nesta tarefa
 * que se repete" was chosen, on the numbers of its agent or its creator, never any other of the workspace
 * (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-12-23).
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const CLIENT = "5511999990000@s.whatsapp.net";
const WHY = "The order went out and the client asked to be told as soon as it did.";

let seq = 0;
type Gateway = ReturnType<typeof createToolGateway>;
const invoke = (gateway: Gateway, ctx: ToolContext, name: string, input: object) =>
  gateway.invoke(ctx, { toolUseId: `call-${++seq}`, name, input: input as Record<string, unknown> });
function answered(result: InvokeResult) {
  if (result.type !== "result") throw new Error(`expected a result, got ${JSON.stringify(result)}`);
  return result.output;
}
function asked(result: InvokeResult) {
  if (result.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(result)}`);
  return result.approval;
}
const names = async (gateway: Gateway, ctx: ToolContext) => (await gateway.list(ctx)).map((t) => t.name);

/** The WhatsApp gateway and numbers on it: `agentId` answers one, `people` are on it, with one client conversation. */
async function whatsapp() {
  const wa = createFakeWhatsAppGateway();
  const deps: WhatsAppAgentDeps & { mayStartChat: () => Promise<boolean> } = {
    db: f.db,
    gateway: wa,
    keyWrappers: [f.keyWrapper],
    pubsub: f.pubsub,
    hookBase: "http://agentes:3000",
    models: f.gateway,
    machines: null,
    context: f.context,
    sleep: async () => {},
    mayStartChat: async () => true,
  };
  let n = 0;
  const number = async (label: string, set: { agentId: string | null; people: string[] }) => {
    n += 1;
    const account = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label });
    const secret = wa.last("connect")?.webhookUrl.split("/").at(-1) as string;
    const post = (payload: unknown) => handleWhatsAppEvent(deps, secret, payload);
    await post({
      event: "Connected",
      data: { status: "open", jid: `551191111222${n}:3@s.whatsapp.net`, pushName: label },
      instanceId: `instance-${n}`,
    });
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentId: set.agentId, agentOn: false });
    await f.db
      .update(schema.whatsappAccounts)
      .set({ people: set.people })
      .where(eq(schema.whatsappAccounts.id, account.id));
    await post({
      event: "Message",
      data: {
        Info: {
          Chat: CLIENT,
          Sender: CLIENT,
          IsFromMe: false,
          ID: `IN${n}`,
          PushName: "Cliente",
          Timestamp: new Date().toISOString(),
        },
        Message: { conversation: "Me avisa quando sair o pedido" },
      },
      instanceId: `instance-${n}`,
    });
    const [chat] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.accountId, account.id));
    if (!chat) throw new Error("no chat");
    return { id: account.id, chatId: chat.id };
  };
  const gateway = createToolGateway({
    sources: [createWhatsAppToolSource(deps)],
    catalog: { oauthApps: {}, mail: {} } as never,
  });
  const sent = () => wa.calls.filter((c) => c.op === "send").map((c) => c.text);
  return { gateway, number, sent };
}

const briefOf = (routineId: string, creatorUserId = f.owner.id): RoutineBrief => ({
  routineId,
  routineRunId: crypto.randomUUID(),
  name: "Avaliações",
  creatorUserId,
  deliverTo: { channelId: f.general.id, threadId: null },
  access: "act",
  report: "always",
  trigger: "event",
  dueAt: new Date().toISOString(),
});

/** The background run a webhook call starts for the routine, by `agentId`. */
async function webhookRun(routineId: string, agentId = f.agent.id, creatorUserId = f.owner.id): Promise<ToolContext> {
  const msg = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: creatorUserId },
    body: "Pedido enviado",
    meta: { routineBrief: briefOf(routineId, creatorUserId), background: true },
  });
  return runOn(msg.id, agentId, true);
}

/** The run a teammate starts on the question a routine's run asked it (`ask_agent`). */
async function askedRun(routineRun: ToolContext, agentId: string): Promise<ToolContext> {
  const msg = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "agent", agentId: routineRun.agentId, runId: routineRun.runId, hop: 0 },
    body: "Avisa o cliente que o pedido saiu",
  });
  return runOn(msg.id, agentId, false);
}

async function runOn(messageId: string, agentId: string, background: boolean): Promise<ToolContext> {
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId: f.general.id,
      threadRootId: messageId,
      triggerMessageId: messageId,
      trigger: "mention",
      hop: background ? 0 : 1,
      background,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId: f.general.id,
    threadRootId: messageId,
    triggerMessageId: messageId,
    ...(background ? { background: true } : {}),
  };
}

const teammate = async (handle: string) => {
  const agent = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: handle, handle, credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: agent.id });
  return agent;
};
const decide = (id: string, always = false) =>
  decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, id, {
    decision: "approve",
    ...(always ? { always: true } : {}),
  });

describe("a webhook routine sends on WhatsApp", () => {
  test("it has the tool; the first send is a card where it reports, and Sempre nesta tarefa lets the next go", async () => {
    f = await setup();
    const wa = await whatsapp();
    const own = await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    const routine = await channelRoutine(f);
    const run = await webhookRun(routine.id);
    expect(await names(wa.gateway, run)).toContain("whatsapp_send");
    const input = { conversation: own.chatId, text: "Seu pedido saiu!", why: WHY };
    const card = asked(await invoke(wa.gateway, run, "whatsapp_send", input));
    expect(card).toMatchObject({ status: "pending", channelId: f.general.id, tool: "whatsapp_send" });
    expect(card.approveAlways).toEqual({
      tool: "whatsapp_send",
      actions: ["whatsapp_send"],
      routineId: routine.id,
    });
    expect(wa.sent()).toEqual([]);

    await decide(card.id, true);
    const [approved] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, card.id));
    if (!approved) throw new Error("no approval");
    expect((await wa.gateway.executeApproved(run, approved)).isError).toBeFalsy();
    expect(wa.sent()).toEqual(["Seu pedido saiu!"]);
    expect((await routineRow(f, routine.id)).ownActions).toEqual(["whatsapp_send"]);

    const next = await webhookRun(routine.id);
    const out = answered(
      await invoke(wa.gateway, next, "whatsapp_send", { conversation: own.chatId, text: "Outro pedido saiu!" }),
    );
    expect(out.isError).toBeFalsy();
    expect(wa.sent()).toEqual(["Seu pedido saiu!", "Outro pedido saiu!"]);
    // Another routine of the same agent still asks.
    const other = await channelRoutine(f, { name: "Outra" });
    asked(await invoke(wa.gateway, await webhookRun(other.id), "whatsapp_send", input));
    expect(wa.sent()).toHaveLength(2);
  });

  test("approved once, only that message goes: the next one asks again", async () => {
    f = await setup();
    const wa = await whatsapp();
    const own = await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    const routine = await channelRoutine(f);
    const run = await webhookRun(routine.id);
    const card = asked(
      await invoke(wa.gateway, run, "whatsapp_send", { conversation: own.chatId, text: "Um", why: WHY }),
    );
    await decide(card.id);
    asked(await invoke(wa.gateway, run, "whatsapp_send", { conversation: own.chatId, text: "Dois", why: WHY }));
    expect(wa.sent()).toEqual([]);
  });

  test("an agent that never asks still asks before a routine's send", async () => {
    f = await setup();
    const wa = await whatsapp();
    const own = await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    await f.db.update(schema.agents).set({ approvalsLevel: "never" }).where(eq(schema.agents.id, f.agent.id));
    const routine = await channelRoutine(f);
    const run = await webhookRun(routine.id);
    asked(await invoke(wa.gateway, run, "whatsapp_send", { conversation: own.chatId, text: "Oi", why: WHY }));
    expect(wa.sent()).toEqual([]);
  });

  test("the right hand at never sends alone on the number it answers, and asks on its creator's", async () => {
    f = await setup({ rightHand: true });
    const [hand] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, RIGHT_HAND));
    if (!hand) throw new Error("no right hand");
    await f.db.update(schema.agents).set({ approvalsLevel: "never" }).where(eq(schema.agents.id, hand.id));
    const wa = await whatsapp();
    const own = await wa.number("Do Doug", { agentId: hand.id, people: [] });
    const lent = await wa.number("Do criador", { agentId: null, people: [f.owner.id] });
    // In a channel its "never" already reads as "risky": here it works in its person's DM.
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, hand.id);
    const run = { ...(await webhookRun((await channelRoutine(f)).id, hand.id)), channelId: dm.id };
    asked(await invoke(wa.gateway, run, "whatsapp_send", { conversation: lent.chatId, text: "Um", why: WHY }));
    expect(wa.sent()).toEqual([]);
    const out = answered(await invoke(wa.gateway, run, "whatsapp_send", { conversation: own.chatId, text: "Dois" }));
    expect(out.isError).toBeFalsy();
    expect(wa.sent()).toEqual(["Dois"]);
  });

  test("the numbers are the agent's and the creator's, never another person's", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const wa = await whatsapp();
    const creators = await wa.number("Do criador", { agentId: null, people: [f.owner.id] });
    const others = await wa.number("Da Bia", { agentId: null, people: [bia.id] });
    const routine = await channelRoutine(f);
    const run = await webhookRun(routine.id);
    asked(await invoke(wa.gateway, run, "whatsapp_send", { conversation: creators.chatId, text: "Oi", why: WHY }));
    const refused = answered(
      await invoke(wa.gateway, run, "whatsapp_send", { conversation: others.chatId, text: "Oi", why: WHY }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("another agent");
    const cards = await f.db.select().from(schema.approvals);
    expect(cards).toHaveLength(1);
    // Nor any number once the creator left the workspace.
    await f.db.delete(schema.organizationMembers).where(eq(schema.organizationMembers.userId, f.owner.id));
    expect(await names(wa.gateway, await webhookRun(routine.id))).not.toContain("whatsapp_send");
  });

  test("a number that isn't connected says so at once, with no card nobody could use", async () => {
    f = await setup();
    const wa = await whatsapp();
    const own = await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    await f.db
      .update(schema.whatsappAccounts)
      .set({ status: "disconnected" })
      .where(eq(schema.whatsappAccounts.id, own.id));
    const run = await webhookRun((await channelRoutine(f)).id);
    const out = answered(
      await invoke(wa.gateway, run, "whatsapp_send", { conversation: own.chatId, text: "Oi", why: WHY }),
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain("isn't connected now");
    expect(out.content).toContain("hand_off");
    expect(await f.db.select().from(schema.approvals)).toEqual([]);
  });

  test("a number the payload brings is new: a person says yes each time, always or not", async () => {
    f = await setup();
    const wa = await whatsapp();
    await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    const routine = await channelRoutine(f);
    await f.db
      .update(schema.routines)
      .set({ ownActions: ["whatsapp_send"] })
      .where(eq(schema.routines.id, routine.id));
    const run = await webhookRun(routine.id);
    const card = asked(
      await invoke(wa.gateway, run, "whatsapp_send", { phone: "+5511988887777", text: "Oi", why: WHY }),
    );
    expect(card.approveAlways).toBeNull();
    expect(wa.sent()).toEqual([]);
    await decide(card.id);
    const [approved] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, card.id));
    if (!approved) throw new Error("no approval");
    expect((await wa.gateway.executeApproved(run, approved)).isError).toBeFalsy();
    expect(wa.sent()).toEqual(["Oi"]);
  });

  test("the agent can't list the send as one the routine does alone: a person says so on the card", async () => {
    f = await setup();
    await expect(channelRoutine(f, { ownActions: ["whatsapp_send"] })).rejects.toMatchObject({
      code: "routine.action_on_card",
    });
  });
});

describe("what the run reads of WhatsApp", () => {
  test("that it sends with a card, or that it can't and says so instead of trying another way", async () => {
    f = await setup();
    const line = async (run: ToolContext, text = "Avise o cliente no WhatsApp") =>
      whatsappRoutineLine(f.db, { id: run.runId, orgId: f.org.id, agentId: run.agentId }, text);
    const routine = await channelRoutine(f);
    expect(await line(await webhookRun(routine.id))).toContain("has no WhatsApp number");
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const wa = await whatsapp();
    await wa.number("Da Bia", { agentId: null, people: [bia.id] });
    const none = await line(await webhookRun(routine.id));
    expect(none).toContain("none is yours nor of this routine's creator");
    expect(none).toContain("Don't pass it to another agent");
    await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    const run = await webhookRun(routine.id);
    expect(await line(run)).toContain('from "Comercial"');
    expect(await line(run, "Resuma as vendas")).toBeNull();
    // It is in the prompt of the routine's run.
    await f.db
      .update(schema.routines)
      .set({ prompt: "Avise o cliente no WhatsApp" })
      .where(eq(schema.routines.id, routine.id));
    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId));
    if (!row) throw new Error("no run");
    const context = await buildRunContext(f.db, row, f.agent, { maxMessages: 10, toolsAvailable: true });
    expect(JSON.stringify(context)).toContain("# WhatsApp in this work");
  });
});

describe("handing the send to the agent of the number", () => {
  test("the asked agent keeps the tool, and its card opens where the routine reports", async () => {
    f = await setup();
    const zap = await teammate("zap");
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const wa = await whatsapp();
    const own = await wa.number("Do zap", { agentId: zap.id, people: [] });
    const others = await wa.number("Da Bia", { agentId: null, people: [bia.id] });
    const routine = await channelRoutine(f);
    const run = await askedRun(await webhookRun(routine.id), zap.id);
    expect(await names(wa.gateway, run)).toContain("whatsapp_send");
    const card = asked(
      await invoke(wa.gateway, run, "whatsapp_send", { conversation: own.chatId, text: "Oi", why: WHY }),
    );
    expect(card).toMatchObject({ status: "pending", channelId: f.general.id });
    expect(wa.sent()).toEqual([]);
    // No more than the original run: neither a stranger's number nor the routine's own yes.
    expect(card.approveAlways?.routineId).toBeUndefined();
    expect(
      answered(await invoke(wa.gateway, run, "whatsapp_send", { conversation: others.chatId, text: "Oi", why: WHY }))
        .isError,
    ).toBe(true);
  });
});

describe("WhatsApp read as not connected", () => {
  const catalog = { oauthApps: {}, mail: {} } as never;
  const state = async () => {
    const list = await missingConnectors(f.db, f.org.id, catalog, { usable: [], listed: [] });
    return list.find((c) => c.names.includes("whatsapp"))?.state;
  };

  test("the workspace's own numbers are WhatsApp here: connected, and whose they are is said", async () => {
    f = await setup();
    expect(await state()).toBe("unavailable");
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const wa = await whatsapp();
    await wa.number("Da Bia", { agentId: null, people: [bia.id] });
    expect(await state()).toBe("own_numbers");
    const run = await webhookRun((await channelRoutine(f)).id);
    const without = (await wa.gateway.reach(run, { queries: ["whatsapp"] })).notes.join("\n");
    expect(without).toContain("Connected: the workspace has its own WhatsApp numbers");
    expect(without).not.toContain("Not connected in this workspace");
    // With a number of its own, nothing is missing.
    await wa.number("Comercial", { agentId: f.agent.id, people: [] });
    const reached = await wa.gateway.reach(await webhookRun((await channelRoutine(f, { name: "Outra" })).id), {
      queries: ["whatsapp send"],
    });
    expect(reached.tools.map((t) => t.name)).toContain("whatsapp_send");
    expect(reached.notes.join("\n")).not.toContain("own WhatsApp numbers");
  });
});
