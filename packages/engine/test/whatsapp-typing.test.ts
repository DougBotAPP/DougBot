import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, type WhatsAppGateway, WhatsAppGatewayError } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { ProviderError } from "@dougbot/providers";
import {
  answerWhatsAppChat,
  cancelRun,
  createJobHandlers,
  createWhatsAppAccount,
  drainOutbox,
  executeRun,
  handleWhatsAppEvent,
  mirrorAgentReply,
  openPersonAgentDm,
  postPersonMessage,
  rightHandId,
  runGroupAutopilot,
  setWhatsAppContact,
  setWhatsAppGroupConfig,
  startWhatsAppTyping,
  updateWhatsAppAccount,
  WHATSAPP_AGENT_JOB,
  type WhatsAppAgentDeps,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * WhatsApp typing presence (`composing` / `paused`) across direct WhatsApp agent replies, relayed member DM runs,
 * and group autopilot runs.
 */

let f = undefined as unknown as Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

const ANA = "5511999990000@s.whatsapp.net";
const GROUP = "120363041234567890@g.us";
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    await wait(10);
  }
}

const answerOf =
  (over: { action?: "reply" | "handoff" | "wait"; messages?: string[]; note?: string } = {}) =>
  () => ({
    chunks: [
      JSON.stringify({
        action: over.action ?? "reply",
        messages: over.messages ?? ["Oi!"],
        note: over.note ?? "",
      }),
    ],
  });

async function setupWhatsApp(
  options: {
    agentOn?: boolean;
    teamDoug?: boolean;
    typingRefreshMs?: number;
    gateway?: ReturnType<typeof createFakeWhatsAppGateway>;
  } = {},
) {
  const gateway = options.gateway ?? createFakeWhatsAppGateway();
  const deps: WhatsAppAgentDeps = {
    db: f.db,
    gateway,
    keyWrappers: [f.keyWrapper],
    pubsub: f.pubsub,
    hookBase: "http://dougbot:3000",
    models: f.gateway,
    machines: null,
    context: f.context,
    sleep: async () => {},
    typingRefreshMs: options.typingRefreshMs ?? 50,
    relay: (userId, orgId, channelId, input) =>
      postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, orgId, channelId, input),
  };
  const account = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Principal" });
  const secret = gateway.last("connect")?.webhookUrl.split("/").at(-1) as string;
  const post = (payload: unknown) => handleWhatsAppEvent(deps, secret, payload);
  await post({
    event: "Connected",
    data: { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "DougBot" },
    instanceId: "instance-1",
  });
  if (options.agentOn !== false) {
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, {
      agentId: f.agent.id,
      agentOn: true,
      ...(options.teamDoug ? { teamDoug: true } : {}),
    });
  } else if (options.teamDoug) {
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { teamDoug: true });
  }
  let seq = 0;
  const hears = async (
    text: string,
    over: { chat?: string; sender?: string; name?: string } = {},
  ): Promise<{ chatId: string; messageId: string; waId: string }> => {
    const waId = `IN${++seq}`;
    const chatJid = over.chat ?? ANA;
    await post({
      event: "Message",
      data: {
        Info: {
          Chat: chatJid,
          Sender: over.sender ?? chatJid,
          IsFromMe: false,
          ID: waId,
          PushName: over.name ?? "Ana",
          Timestamp: new Date(Date.now() + seq * 1000).toISOString(),
        },
        Message: { conversation: text },
      },
      instanceId: "instance-1",
    });
    const [stored] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, waId));
    if (!stored) throw new Error("inbound message not stored");
    return { chatId: stored.chatId, messageId: stored.id, waId };
  };
  return { gateway, deps, account, hears };
}

describe("startWhatsAppTyping", () => {
  test("starts composing immediately, refreshes on interval, and stops cleanly with paused", async () => {
    const gateway = createFakeWhatsAppGateway();
    const handle = startWhatsAppTyping(gateway, "tok", { chat: ANA, messageId: "wamid.1" }, { refreshMs: 25 });
    expect(handle.active).toBe(true);
    expect(gateway.calls).toEqual([{ op: "typing", token: "tok", chat: ANA, typing: true, messageId: "wamid.1" }]);

    await waitUntil(() => gateway.calls.filter((c) => c.op === "typing" && c.typing).length >= 2);
    const composingCount = gateway.calls.filter((c) => c.op === "typing" && c.typing).length;
    expect(composingCount).toBeGreaterThanOrEqual(2);

    await handle.stop();
    expect(handle.active).toBe(false);
    // Idempotent: a second stop sends nothing more.
    await handle.stop();
    const afterStopCount = gateway.calls.length;
    expect(gateway.calls.at(-1)).toEqual({ op: "typing", token: "tok", chat: ANA, typing: false });

    // No leaked timer fires after stop.
    await wait(70);
    expect(gateway.calls.length).toBe(afterStopCount);
  });

  test("serializes paused strictly after an in-flight composing call and swallows gateway errors", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    const flakyGateway: Pick<WhatsAppGateway, "setTyping"> = {
      async setTyping(_token, input) {
        call++;
        events.push(`start:${input.typing ? "composing" : "paused"}`);
        if (call === 1) {
          await firstBlocked;
          events.push("end:composing");
          throw new WhatsAppGatewayError(500, "gateway hiccup");
        }
        events.push("end:paused");
        throw new WhatsAppGatewayError(500, "paused hiccup");
      },
    };

    const handle = startWhatsAppTyping(flakyGateway, "tok", { chat: ANA }, { refreshMs: 50 });
    const stopPromise = handle.stop();
    await wait(15);
    // `paused` must not overtake the in-flight `composing`.
    expect(events).toEqual(["start:composing"]);
    releaseFirst();
    await stopPromise;
    expect(events).toEqual(["start:composing", "end:composing", "start:paused", "end:paused"]);
  });

  test("aborts immediately when AbortSignal fires and does nothing if already aborted", async () => {
    const gateway = createFakeWhatsAppGateway();
    const already = new AbortController();
    already.abort();
    const noop = startWhatsAppTyping(gateway, "tok", { chat: ANA }, { refreshMs: 20, signal: already.signal });
    expect(noop.active).toBe(false);
    expect(gateway.calls).toEqual([]);

    const controller = new AbortController();
    const handle = startWhatsAppTyping(gateway, "tok", { chat: ANA }, { refreshMs: 25, signal: controller.signal });
    expect(handle.active).toBe(true);
    controller.abort();
    expect(handle.active).toBe(false);
    await handle.stop();
    expect(gateway.calls.at(-1)).toEqual({ op: "typing", token: "tok", chat: ANA, typing: false });
  });
});

describe("direct WhatsApp agent typing (answerWhatsAppChat)", () => {
  test("displays composing while thinking, refreshes during slow model calls, and clears paused on reply", async () => {
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    let typingCallsWhileThinking = 0;
    let gatewayRef: ReturnType<typeof createFakeWhatsAppGateway> | null = null;

    f = await setup({
      reply: () => ({
        chunks: [JSON.stringify({ action: "reply", messages: ["Pronto!"], note: "" })],
        hold: modelGate.then(() => {
          typingCallsWhileThinking = gatewayRef?.calls.filter((c) => c.op === "typing" && c.typing).length ?? 0;
        }),
      }),
    });
    const { gateway, deps, hears } = await setupWhatsApp({ typingRefreshMs: 25 });
    gatewayRef = gateway;
    const msg = await hears("pode checar isso?");

    const run = answerWhatsAppChat(deps, { chatId: msg.chatId, messageId: msg.messageId });
    await waitUntil(() => gateway.calls.filter((c) => c.op === "typing" && c.typing).length >= 2);
    // Typing must already be active and refreshed BEFORE the model finishes.
    expect(gateway.calls.filter((c) => c.op === "typing" && c.typing).length).toBeGreaterThanOrEqual(2);
    expect(gateway.calls.some((c) => c.op === "send")).toBe(false);

    releaseModel();
    expect(await run).toBe("reply");
    expect(typingCallsWhileThinking).toBeGreaterThanOrEqual(2);
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual(["Pronto!"]);
    expect(gateway.last("typing")).toMatchObject({ chat: ANA, typing: false });

    const countAfter = gateway.calls.length;
    await wait(60);
    expect(gateway.calls.length).toBe(countAfter);
  });

  test("clears typing (paused) on silent wait, model failure, and interruption", async () => {
    // 1. Silent wait
    f = await setup({ reply: answerOf({ action: "wait", messages: [] }) });
    {
      const { gateway, deps, hears } = await setupWhatsApp({ typingRefreshMs: 50 });
      const msg = await hears("obrigada!");
      expect(await answerWhatsAppChat(deps, { chatId: msg.chatId, messageId: msg.messageId })).toBe("wait");
      const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
      expect(typing[0]).toBe(true);
      expect(typing.at(-1)).toBe(false);
    }
    await f.close();

    // 2. Final-attempt failure
    f = await setup({
      reply: () => {
        throw new ProviderError("outage", true, 503);
      },
    });
    {
      const { gateway, deps, hears } = await setupWhatsApp({ typingRefreshMs: 50 });
      const msg = await hears("oi?");
      expect(
        await answerWhatsAppChat(deps, { chatId: msg.chatId, messageId: msg.messageId }, { finalAttempt: true }),
      ).toBe("failed");
      const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
      expect(typing[0]).toBe(true);
      expect(typing.at(-1)).toBe(false);
    }
    await f.close();

    // 3. Interrupted mid-think by a newer message
    let onHold: (() => Promise<unknown>) | null = null;
    f = await setup({
      reply: () => {
        const trigger = onHold;
        onHold = null;
        return { chunks: [JSON.stringify({ action: "reply", messages: ["Sim"], note: "" })], hold: trigger?.() };
      },
    });
    {
      const { gateway, deps, hears } = await setupWhatsApp({ typingRefreshMs: 50 });
      const msg = await hears("primeira");
      onHold = () => hears("segunda");
      expect(await answerWhatsAppChat(deps, { chatId: msg.chatId, messageId: msg.messageId })).toBe("interrupted");
      const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
      expect(typing[0]).toBe(true);
      expect(typing.at(-1)).toBe(false);
    }
  });

  test("delivers the reply even when setTyping fails at the gateway", async () => {
    f = await setup({ reply: answerOf({ messages: ["Tudo certo!"] }) });
    const gateway = createFakeWhatsAppGateway();
    gateway.setTyping = async () => {
      throw new WhatsAppGatewayError(503, "presence endpoint unavailable");
    };
    const { deps, hears } = await setupWhatsApp({ gateway, typingRefreshMs: 25 });
    const msg = await hears("consegue me responder?");
    expect(await answerWhatsAppChat(deps, { chatId: msg.chatId, messageId: msg.messageId })).toBe("reply");
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual(["Tudo certo!"]);
  });
});

describe("relayed member DM agent runs (executeRun + mirrorAgentReply)", () => {
  test("shows composing during a long agent run, refreshes on interval, and clears paused when reply is sent", async () => {
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    f = await setup({
      rightHand: true,
      reply: () => ({ chunks: ["Relatório pronto!"], hold: modelGate }),
    });
    const doug = (await rightHandId(f.db, f.org.id)) as string;
    const { gateway, deps, account, hears } = await setupWhatsApp({
      agentOn: false,
      teamDoug: true,
      typingRefreshMs: 25,
    });

    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    const asked = await hears("gera o relatório semanal");
    expect(await answerWhatsAppChat(deps, { chatId: asked.chatId, messageId: asked.messageId })).toBe("relayed");

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug);
    const [runRow] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.channelId, dm.id), eq(schema.agentRuns.agentId, doug)));
    if (!runRow) throw new Error("expected runRow");

    // Clear calls from relay handoff so we specifically observe `executeRun`'s own typing lifecycle.
    gateway.calls.length = 0;

    const jobDeps = { ...f.jobDeps, whatsapp: deps };
    const execPromise = executeRun(jobDeps, runRow.id, { finalAttempt: true });
    await waitUntil(() => gateway.calls.filter((c) => c.op === "typing" && c.typing).length >= 2);

    // While the run is active, WhatsApp receives composing + periodic refreshes.
    const composingWhileRunning = gateway.calls.filter((c) => c.op === "typing" && c.typing);
    expect(composingWhileRunning.length).toBeGreaterThanOrEqual(2);
    expect(composingWhileRunning[0]).toMatchObject({ chat: ANA, typing: true, messageId: asked.waId });

    releaseModel();
    await execPromise;

    // Run finished -> typing cleared (`paused`), no further interval ticks.
    expect(gateway.last("typing")).toMatchObject({ op: "typing", chat: ANA, typing: false });
    const countAfterFinish = gateway.calls.length;
    await wait(60);
    expect(gateway.calls.length).toBe(countAfterFinish);

    // Mirror posts the reply to WhatsApp cleanly.
    const [agentMsg] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, dm.id), eq(schema.messages.authorType, "agent")));
    if (!agentMsg) throw new Error("expected agentMsg");
    expect(await mirrorAgentReply(deps, agentMsg)).toBe(1);
    expect(gateway.last("send")?.text).toBe("Relatório pronto!");
  });

  test("clears typing (paused) when a relayed run completes silently (NO_REPLY)", async () => {
    f = await setup({ rightHand: true, reply: () => ({ chunks: ["NO_REPLY"] }) });
    const doug = (await rightHandId(f.db, f.org.id)) as string;
    const { gateway, deps, account, hears } = await setupWhatsApp({
      agentOn: false,
      teamDoug: true,
      typingRefreshMs: 50,
    });

    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    const asked = await hears("só anotando");
    expect(await answerWhatsAppChat(deps, { chatId: asked.chatId, messageId: asked.messageId })).toBe("relayed");

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug);
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.channelId, dm.id));
    if (!runRow) throw new Error("expected runRow");
    gateway.calls.length = 0;

    await executeRun({ ...f.jobDeps, whatsapp: deps }, runRow.id, { finalAttempt: true });

    const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
    expect(typing[0]).toBe(true);
    expect(typing.at(-1)).toBe(false);
    expect(gateway.calls.some((c) => c.op === "send")).toBe(false);
  });

  test("clears typing (paused) when a relayed run fails", async () => {
    f = await setup({
      rightHand: true,
      reply: () => {
        throw new ProviderError("boom", false, 400);
      },
    });
    const doug = (await rightHandId(f.db, f.org.id)) as string;
    const { gateway, deps, account, hears } = await setupWhatsApp({
      agentOn: false,
      teamDoug: true,
      typingRefreshMs: 50,
    });

    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    const asked = await hears("roda isso");
    expect(await answerWhatsAppChat(deps, { chatId: asked.chatId, messageId: asked.messageId })).toBe("relayed");

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug);
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.channelId, dm.id));
    if (!runRow) throw new Error("expected runRow");
    gateway.calls.length = 0;

    await executeRun({ ...f.jobDeps, whatsapp: deps }, runRow.id, { finalAttempt: true });

    const typing = gateway.calls.filter((c) => c.op === "typing").map((c) => c.typing);
    expect(typing[0]).toBe(true);
    expect(typing.at(-1)).toBe(false);
  });

  test("stops and clears typing (paused) when a relayed run is cancelled mid-flight", async () => {
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    f = await setup({
      rightHand: true,
      reply: () => ({ chunks: ["Nunca chega"], hold: modelGate }),
    });
    const doug = (await rightHandId(f.db, f.org.id)) as string;
    const { gateway, deps, account, hears } = await setupWhatsApp({
      agentOn: false,
      teamDoug: true,
      typingRefreshMs: 25,
    });

    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    const asked = await hears("pesquisa longa");
    expect(await answerWhatsAppChat(deps, { chatId: asked.chatId, messageId: asked.messageId })).toBe("relayed");

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug);
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.channelId, dm.id));
    if (!runRow) throw new Error("expected runRow");
    gateway.calls.length = 0;

    const execPromise = executeRun({ ...f.jobDeps, whatsapp: deps }, runRow.id, { finalAttempt: true });
    await waitUntil(() => gateway.calls.filter((c) => c.op === "typing" && c.typing).length >= 2);
    expect(gateway.calls.filter((c) => c.op === "typing" && c.typing).length).toBeGreaterThanOrEqual(2);

    // Cancel the running job while the model is still blocked!
    await cancelRun({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, runRow.id);
    // Typing stops immediately on abort without even waiting for the blocked promise to release.
    await waitUntil(() => gateway.last("typing")?.typing === false);
    expect(gateway.last("typing")).toMatchObject({ chat: ANA, typing: false });

    releaseModel();
    await execPromise;

    const countAfterCancel = gateway.calls.length;
    await wait(60);
    expect(gateway.calls.length).toBe(countAfterCancel);
  });

  test("does not show WhatsApp typing when the member switched to writing in the app", async () => {
    f = await setup({ rightHand: true, reply: () => ({ chunks: ["Resposta no app"] }) });
    const doug = (await rightHandId(f.db, f.org.id)) as string;
    const { gateway, deps, account, hears } = await setupWhatsApp({
      agentOn: false,
      teamDoug: true,
      typingRefreshMs: 50,
    });

    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    const asked = await hears("oi pelo zap");
    expect(await answerWhatsAppChat(deps, { chatId: asked.chatId, messageId: asked.messageId })).toBe("relayed");

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug);
    // Member writes directly in the app afterwards -> latest person message is no longer from WhatsApp.
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "continuei no app" });
    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.channelId, dm.id));
    if (!runRow) throw new Error("expected runRow");
    gateway.calls.length = 0;

    await executeRun({ ...f.jobDeps, whatsapp: deps }, runRow.id, { finalAttempt: true });
    expect(gateway.calls.filter((c) => c.op === "typing")).toEqual([]);
  });

  test("full outbox flow with WhatsApp group autopilot shows typing during run and clears on completion", async () => {
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    f = await setup({
      reply: () => ({ chunks: ["Feito no grupo!"], hold: modelGate }),
    });
    const { gateway, deps, account, hears } = await setupWhatsApp({ typingRefreshMs: 25 });

    // Link owner to ANA so team_only autopilot accepts ANA's group call.
    const dm = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, dm.chatId, { member: f.owner.id });
    const opening = await hears("oi grupo", { chat: GROUP, sender: ANA });
    await setWhatsAppGroupConfig(deps, f.owner.id, f.org.id, opening.chatId, {
      autopilotMode: "autopilot",
      triggerMode: "mention",
      senderPolicy: "team_only",
    });

    const called = await hears(`@${f.agent.handle} resume a semana`, { chat: GROUP, sender: ANA });
    expect(await runGroupAutopilot(deps, { chatId: called.chatId, messageId: called.messageId, called: true })).toBe(
      "posted",
    );

    const [runRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
    expect(runRow).toBeTruthy();
    gateway.calls.length = 0;

    const handlers = createJobHandlers({ ...f.jobDeps, whatsapp: deps });
    const drainPromise = drainOutbox(f.db, handlers, { maxBatches: 10 });
    await waitUntil(() => gateway.calls.filter((c) => c.op === "typing" && c.typing && c.chat === GROUP).length >= 2);
    expect(
      gateway.calls.filter((c) => c.op === "typing" && c.typing && c.chat === GROUP).length,
    ).toBeGreaterThanOrEqual(2);

    releaseModel();
    await drainPromise;

    expect(gateway.last("typing")).toMatchObject({ chat: GROUP, typing: false });
    expect(gateway.calls.some((c) => c.op === "send" && c.to === GROUP && c.text.includes("Feito no grupo!"))).toBe(
      true,
    );
    // Suppress unused import lint when WHATSAPP_AGENT_JOB isn't needed directly.
    expect(WHATSAPP_AGENT_JOB).toBe("whatsapp.agent_reply");
  });
});
