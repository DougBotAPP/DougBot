import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { laidOut, type ModelMessage } from "@dougbot/providers";
import {
  addChannelMember,
  buildRunContext,
  caches,
  conversationText,
  createAgent,
  createChannel,
  createWhatsAppAccount,
  enableCaches,
  handleWhatsAppEvent,
  insertMessage,
  isComputerTurnBlock,
  isConversationBlock,
  openAgentDm,
  openPersonAgentDm,
  type RoutineBrief,
  startSession,
  turnNotes,
  updateWhatsAppAccount,
  type WhatsAppAgentDeps,
} from "../src";
import { getChannelOverridesCached, getOrgChannelOverridesCached } from "../src/channel-cache";
import { setChannelOverride } from "../src/channel-permissions";
import { recordFields } from "../src/history/record-fields";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { channelRoutine } from "./routine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function apiLayout(system: Awaited<ReturnType<typeof buildRunContext>>["system"], messages: ModelMessage[]) {
  const at = messages.length - 1;
  const laid = turnNotes(system, at, messages);
  const request = {
    model: "claude-sonnet-5-5",
    maxTokens: 4096,
    system: laid.system,
    messages: laid.messages ?? messages,
    ...(laid.notes ? { notes: laid.notes } : {}),
  };
  const sent = laidOut(request);
  const sentSystem =
    typeof sent.system === "string"
      ? sent.system
      : sent.system.map((b) => `${b.cache ? "[cache] " : ""}${b.text}`).join("\n\n");
  const triggerText = JSON.stringify(sent.messages.at(-1)?.content);
  return {
    sentSystem,
    triggerText,
    notesText: laid.notes?.text ?? "",
    hashes: prefixHashes(request),
  };
}

function cliSystemText(system: Awaited<ReturnType<typeof buildRunContext>>["system"]): string {
  return system
    .filter((b) => !isComputerTurnBlock(b) && !isConversationBlock(b))
    .map((b) => b.text)
    .join("\n\n");
}

/** Instruments PGlite queries with optional RTT delay, recording query count, SQL, and round-trip waves. */
function instrumentDb(db: Fixture["db"], rttMs = 0) {
  const raw = db as unknown as {
    $client: { query: (...args: unknown[]) => Promise<unknown> };
  };
  const origQuery = raw.$client.query.bind(raw.$client);
  let active = 0;
  let queries = 0;
  let waves = 0;
  let maxConcurrent = 0;
  let enabled = false;
  const events: { sql: string; wave: number; overlapWith: string[] }[] = [];
  const inFlight = new Set<string>();

  raw.$client.query = async (...args: unknown[]) => {
    if (!enabled) return origQuery(...args);
    queries++;
    if (active === 0) waves++;
    const currentWave = waves;
    const sqlText = String(args[0]).replace(/\s+/g, " ");
    const overlapWith = [...inFlight];
    inFlight.add(sqlText);
    active++;
    if (active > maxConcurrent) maxConcurrent = active;
    events.push({ sql: sqlText, wave: currentWave, overlapWith });
    try {
      if (rttMs > 0) await Bun.sleep(rttMs);
      return await origQuery(...args);
    } finally {
      inFlight.delete(sqlText);
      active--;
    }
  };

  return {
    async measure<R>(fn: () => Promise<R>) {
      queries = 0;
      waves = 0;
      active = 0;
      maxConcurrent = 0;
      events.length = 0;
      inFlight.clear();
      enabled = true;
      const t0 = performance.now();
      try {
        const result = await fn();
        return { result, ms: performance.now() - t0, queries, waves, maxConcurrent, events: [...events] };
      } finally {
        enabled = false;
      }
    },
    restore() {
      raw.$client.query = origQuery;
    },
  };
}

describe("prompt-cache apiSplit for volatile context blocks", () => {
  test("otherDevices stays out of API system prefix when devices connect, while arriving in turnNotes and CLI system", async () => {
    const fx = await setup();
    f = fx;
    await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: fx.owner.id },
      body: "@dev olá",
    });
    await fx.db.insert(schema.messages).values({
      orgId: fx.org.id,
      channelId: fx.general.id,
      authorType: "agent",
      authorAgentId: fx.agent.id,
      body: "Oi! Como posso ajudar?",
    });
    const msg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: fx.owner.id },
      body: "@dev tudo bem?",
    });
    const [runRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const run = must(runRow, "run");

    const beforeCtx = await buildRunContext(fx.db, run, fx.agent, {
      maxMessages: 20,
      trigger: msg,
      toolsAvailable: true,
    });
    const before = apiLayout(beforeCtx.system, beforeCtx.messages);
    expect(before.notesText).not.toContain("Other devices");

    await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Workstation",
      hostname: "workstation",
      os: "linux",
      arch: "x64",
      version: "0.9.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      workspace: "/home/dev/work",
      exec: true,
    });
    caches.deviceRoster.clear();

    const afterCtx = await buildRunContext(fx.db, run, fx.agent, {
      maxMessages: 20,
      trigger: msg,
      toolsAvailable: true,
    });
    const after = apiLayout(afterCtx.system, afterCtx.messages);

    // API system prefix stays byte-for-byte identical (no prompt-cache bust).
    expect(after.sentSystem).toBe(before.sentSystem);
    expect(prefixCheck(after.hashes, before.hashes)).toMatchObject({ changed: [], broke: null });
    // Content still reaches API models via turnNotes after the trigger.
    expect(after.notesText).toContain("## Other devices");
    expect(after.notesText).toContain("Workstation");
    expect(after.triggerText).toContain("Workstation");
    // CLI brains keep the block in their system prompt via `b.text`.
    expect(cliSystemText(afterCtx.system)).toContain("# Other devices");
    expect(cliSystemText(afterCtx.system)).toContain("Workstation");
  });

  test("whatsappRoutine stays out of API system prefix when messages toggle WhatsApp mentions", async () => {
    const fx = await setup();
    f = fx;
    const wa = createFakeWhatsAppGateway();
    const deps: WhatsAppAgentDeps & { mayStartChat: () => Promise<boolean> } = {
      db: fx.db,
      gateway: wa,
      keyWrappers: [fx.keyWrapper],
      pubsub: fx.pubsub,
      hookBase: "http://localhost:3000",
      models: fx.gateway,
      machines: null,
      context: fx.context,
      sleep: async () => {},
      mayStartChat: async () => true,
    };
    const account = await createWhatsAppAccount(deps, fx.owner.id, fx.org.id, { label: "Comercial" });
    const secret = must(wa.last("connect")?.webhookUrl.split("/").at(-1), "webhook secret");
    await handleWhatsAppEvent(deps, secret, {
      event: "Connected",
      data: { status: "open", jid: "5511911112221:3@s.whatsapp.net", pushName: "Comercial" },
      instanceId: "instance-1",
    });
    await updateWhatsAppAccount(deps, fx.owner.id, fx.org.id, account.id, { agentId: fx.agent.id, agentOn: false });

    const routine = await channelRoutine(fx);
    const brief: RoutineBrief = {
      routineId: routine.id,
      routineRunId: crypto.randomUUID(),
      name: "Vendas",
      creatorUserId: fx.owner.id,
      deliverTo: { channelId: fx.general.id, threadId: null },
      access: "act",
      report: "always",
      trigger: "event",
      dueAt: new Date().toISOString(),
    };

    const makeRun = async (body: string) => {
      const msg = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body,
        meta: { routineBrief: brief, background: true },
      });
      const [runRow] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msg.id,
          triggerMessageId: msg.id,
          trigger: "mention",
          hop: 0,
          background: true,
          status: "running",
        })
        .returning();
      return { msg, run: must(runRow, "run") };
    };

    const plain = await makeRun("Resuma as vendas do dia");
    const mentionWa = await makeRun("Avise o cliente no WhatsApp sobre o pedido");

    const ctxPlain = await buildRunContext(fx.db, plain.run, fx.agent, {
      maxMessages: 20,
      trigger: plain.msg,
      toolsAvailable: true,
    });
    const ctxWa = await buildRunContext(fx.db, mentionWa.run, fx.agent, {
      maxMessages: 20,
      trigger: mentionWa.msg,
      toolsAvailable: true,
    });

    const laidPlain = apiLayout(ctxPlain.system, ctxPlain.messages);
    const laidWa = apiLayout(ctxWa.system, ctxWa.messages);

    // Toggling the WhatsApp trigger text leaves the API system prompt byte-identical.
    expect(laidWa.sentSystem).toBe(laidPlain.sentSystem);
    expect(laidWa.sentSystem).not.toContain("# WhatsApp in this work");
    expect(laidWa.notesText).toContain("## WhatsApp in this work");
    expect(laidWa.notesText).toContain('from "Comercial"');
    expect(laidPlain.notesText).not.toContain("WhatsApp in this work");
    // CLI brains keep the block inside conversationText.
    expect(conversationText(ctxWa.system)).toContain("## WhatsApp in this work");
  });

  test("earlierSessions stays out of API system prefix while reaching turnNotes and CLI conversationText", async () => {
    const fx = await setup();
    f = fx;
    const dm = await openPersonAgentDm(fx.db, fx.org.id, fx.owner.id, fx.agent.id);
    const firstMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx.owner.id },
      body: "Primeira sessão",
    });
    const session = must(await startSession(fx.db, fx.owner.id, fx.org.id, dm.id), "session");
    const sessionId = must(session.id, "session.id");
    const sessionFrom = new Date(session.startedAt);
    await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx.owner.id },
      body: "Começando nova sessão",
    });
    await fx.db.insert(schema.messages).values({
      orgId: fx.org.id,
      channelId: dm.id,
      authorType: "agent",
      authorAgentId: fx.agent.id,
      body: "Certo, pode mandar.",
    });
    const secondMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: dm.id,
      author: { type: "person", userId: fx.owner.id },
      body: "Segunda sessão",
    });
    const [runRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: dm.id,
        threadRootId: secondMsg.id,
        triggerMessageId: secondMsg.id,
        trigger: "dm",
        hop: 0,
        status: "running",
      })
      .returning();
    const run = must(runRow, "run");

    const beforeCtx = await buildRunContext(fx.db, run, fx.agent, {
      maxMessages: 20,
      trigger: secondMsg,
      toolsAvailable: true,
    });
    const before = apiLayout(beforeCtx.system, beforeCtx.messages);
    expect(before.notesText).not.toContain("Earlier sessions here");

    // Complete the pending compacted session summary belonging to this tab before session.startedAt.
    await fx.db
      .update(schema.sessionSummaries)
      .set({
        sessionId,
        fromAt: new Date(firstMsg.createdAt.getTime() - 10_000),
        untilAt: new Date(sessionFrom.getTime() - 1_000),
        title: "Plano trimestral",
        summary: "Definimos as metas do Q3.",
        digest: { decisions: ["Focar em retenção"], openItems: ["Revisar preços"], facts: [], files: [], asks: [] },
        status: "done",
        items: 1,
      })
      .where(eq(schema.sessionSummaries.closedBy, sessionId));

    const afterCtx = await buildRunContext(fx.db, run, fx.agent, {
      maxMessages: 20,
      trigger: secondMsg,
      toolsAvailable: true,
    });
    const after = apiLayout(afterCtx.system, afterCtx.messages);

    expect(after.sentSystem).toBe(before.sentSystem);
    expect(prefixCheck(after.hashes, before.hashes)).toMatchObject({ changed: [], broke: null });
    expect(after.notesText).toContain("## Earlier sessions here (summaries)");
    expect(after.notesText).toContain("Plano trimestral");
    expect(conversationText(afterCtx.system)).toContain("## Earlier sessions here (summaries)");
  });

  test("mission briefing updates keep API system prefix identical while refreshing turnNotes and CLI conversationText", async () => {
    const fx = await setup();
    f = fx;
    const paired = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Builder",
      hostname: "builder",
      os: "linux",
      arch: "x64",
      version: "0.9.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      workspace: "/home/dev/work",
      exec: true,
    });
    const rootMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: fx.owner.id },
      body: "Missão App v2 iniciada",
    });
    await fx.db.insert(schema.threads).values({
      orgId: fx.org.id,
      channelId: fx.general.id,
      rootMessageId: rootMsg.id,
      title: "App v2",
    });
    const [missionRow] = await fx.db
      .insert(schema.missions)
      .values({
        orgId: fx.org.id,
        channelId: fx.general.id,
        threadRootId: rootMsg.id,
        agentId: fx.agent.id,
        machineId: paired.machineId,
        ownerId: fx.owner.id,
        title: "App v2",
        goal: "Rebuild navigation and checkout",
        status: "active",
        mainSessionId: crypto.randomUUID(),
        planTotal: 2,
        planDone: 0,
      })
      .returning();
    const mission = must(missionRow, "mission");
    await fx.db.insert(schema.missionPlanVersions).values({
      orgId: fx.org.id,
      missionId: mission.id,
      version: 1,
      items: [
        { id: "nav", title: "Navigation", status: "doing" },
        { id: "pay", title: "Checkout", status: "todo" },
      ],
    });
    await fx.db.insert(schema.messages).values({
      orgId: fx.org.id,
      channelId: fx.general.id,
      threadId: rootMsg.id,
      authorType: "agent",
      authorAgentId: fx.agent.id,
      body: "Começando o trabalho na navegação.",
    });
    const msg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      threadId: rootMsg.id,
      author: { type: "person", userId: fx.owner.id },
      body: "@dev status?",
    });
    const [runRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const run = must(runRow, "run");

    const beforeCtx = await buildRunContext(fx.db, run, fx.agent, {
      maxMessages: 20,
      trigger: msg,
      toolsAvailable: true,
    });
    const before = apiLayout(beforeCtx.system, beforeCtx.messages);
    expect(before.notesText).toContain("## Mission in this thread");
    expect(before.notesText).toContain("Plan: 0 of 2 done");
    expect(before.sentSystem).not.toContain("# Mission in this thread");

    // Advance the mission plan so missionBrief text changes.
    await fx.db.update(schema.missions).set({ planDone: 1 }).where(eq(schema.missions.id, mission.id));
    await fx.db.insert(schema.missionPlanVersions).values({
      orgId: fx.org.id,
      missionId: mission.id,
      version: 2,
      items: [
        { id: "nav", title: "Navigation", status: "done" },
        { id: "pay", title: "Checkout", status: "doing" },
      ],
    });

    const afterCtx = await buildRunContext(fx.db, run, fx.agent, {
      maxMessages: 20,
      trigger: msg,
      toolsAvailable: true,
    });
    const after = apiLayout(afterCtx.system, afterCtx.messages);

    expect(after.sentSystem).toBe(before.sentSystem);
    expect(prefixCheck(after.hashes, before.hashes)).toMatchObject({ changed: [], broke: null });
    expect(after.notesText).toContain("Plan: 1 of 2 done");
    expect(conversationText(afterCtx.system)).toContain("## Mission in this thread");
    expect(conversationText(afterCtx.system)).toContain("Plan: 1 of 2 done");
  });
});

describe("collapsed DB waterfalls in buildRunContext and routineContext", () => {
  test("channel router query and agents DM behindName/consultationOrigin overlap with roster reads in one wave", async () => {
    const fx = await setup();
    f = fx;
    const ops = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Ops", handle: "ops", credentialId: fx.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, fx.general.id, { agentId: ops.id });
    const bia = await addMember(fx.db, fx.org.id, "member", "bia");
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, fx.general.id, { userId: bia.id });

    // Multi-agent router message with a routing_decisions row selecting both agents.
    const msgCh = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: fx.owner.id },
      body: "como está o deploy?",
    });
    await fx.db.insert(schema.routingDecisions).values({
      orgId: fx.org.id,
      channelId: fx.general.id,
      messageId: msgCh.id,
      strategy: "router",
      candidates: [
        { agentId: fx.agent.id, score: 0.9 },
        { agentId: ops.id, score: 0.85 },
      ],
      selectedAgentIds: [fx.agent.id, ops.id],
      reason: "both relevant",
    });
    const [runChRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: msgCh.id,
        triggerMessageId: msgCh.id,
        trigger: "router",
        hop: 0,
        status: "running",
      })
      .returning();
    const runCh = must(runChRow, "runCh");

    // Agents' DM where ops consults dev on behalf of bia (not in DM history -> userNameOf(bia) + consultationOrigin).
    const adm = await openAgentDm(fx.db, fx.org.id, fx.agent.id, ops.id);
    const originMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: bia.id },
      body: "@ops verifica isso",
    });
    const [originRunRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: ops.id,
        channelId: fx.general.id,
        threadRootId: originMsg.id,
        triggerMessageId: originMsg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const originRun = must(originRunRow, "originRun");
    const askMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: adm.id,
      author: { type: "agent", agentId: ops.id, runId: originRun.id, hop: 0 },
      body: "Preciso do status do deploy",
    });
    const [dmRunRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: adm.id,
        threadRootId: askMsg.id,
        triggerMessageId: askMsg.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    const dmRun = must(dmRunRow, "dmRun");
    await fx.db.insert(schema.agentConsultations).values({
      orgId: fx.org.id,
      askerRunId: originRun.id,
      askerAgentId: ops.id,
      targetAgentId: fx.agent.id,
      targetRunId: dmRun.id,
      channelId: adm.id,
      messageId: askMsg.id,
      waitId: crypto.randomUUID(),
      question: "Preciso do status do deploy",
      chain: [ops.id, fx.agent.id],
      status: "open",
      expiresAt: new Date(Date.now() + 60_000),
    });

    const probe = instrumentDb(fx.db, 20);
    try {
      const ch = await probe.measure(() =>
        buildRunContext(fx.db, runCh, fx.agent, { maxMessages: 20, trigger: msgCh, toolsAvailable: true }),
      );
      const chText = ch.result.system.map((b) => b.text).join("\n");
      expect(chText).toContain("@ops also got this message");
      const routingEvt = ch.events.find((e) => e.sql.includes("routing_decisions"));
      const scopesEvt = ch.events.find((e) => e.sql.includes("agent_scopes"));
      expect(routingEvt).toBeDefined();
      expect(scopesEvt).toBeDefined();
      expect(routingEvt?.wave).toBe(scopesEvt?.wave);

      const dm = await probe.measure(() =>
        buildRunContext(fx.db, dmRun, fx.agent, { maxMessages: 20, trigger: askMsg, toolsAvailable: true }),
      );
      const dmText = dm.result.system.map((b) => b.text).join("\n");
      expect(dmText).toContain("for bia");
      expect(dmText).toContain("goes on to bia");
      // The behindName user lookup, consultation lookup, and roster scope read share the same wave.
      const dmScopesEvt = dm.events.find((e) => e.sql.includes("agent_scopes"));
      const dmUserEvt = dm.events.find((e) => e.wave === dmScopesEvt?.wave && e.sql.includes('from "users"'));
      const dmConsultEvt = dm.events.find((e) => e.wave === dmScopesEvt?.wave && e.sql.includes("agent_consultations"));
      expect(dmScopesEvt).toBeDefined();
      expect(dmUserEvt).toBeDefined();
      expect(dmConsultEvt).toBeDefined();
    } finally {
      probe.restore();
    }
  });

  test("routineContext overlaps given-brief reads in one wave and handles one-off DM recipients cleanly", async () => {
    const fx = await setup();
    f = fx;
    const bia = await addMember(fx.db, fx.org.id, "member", "bia");
    const routine = await channelRoutine(fx, { name: "Daily Ops" });
    const [rRunRow] = await fx.db
      .insert(schema.routineRuns)
      .values({
        orgId: fx.org.id,
        routineId: routine.id,
        at: new Date(),
        trigger: "schedule",
        status: "running",
      })
      .returning();
    const rRun = must(rRunRow, "rRun");
    const brief: RoutineBrief = {
      routineId: routine.id,
      routineRunId: rRun.id,
      name: "Daily Ops",
      creatorUserId: fx.owner.id,
      deliverTo: { channelId: fx.general.id, threadId: null },
      access: "act",
      report: "always",
      trigger: "schedule",
      dueAt: new Date().toISOString(),
    };
    const rMsg = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      author: { type: "person", userId: fx.owner.id },
      body: "run daily ops",
      meta: { routineBrief: brief, background: true },
    });
    const [bgRunRow] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: rMsg.id,
        triggerMessageId: rMsg.id,
        trigger: "mention",
        hop: 0,
        background: true,
        status: "running",
      })
      .returning();
    const bgRun = must(bgRunRow, "bgRun");

    // One-off task for distinct recipient (bia) and for same-as-creator recipient (owner).
    const makeOnce = async (recipientUserId: string, withBrief: boolean) => {
      const [rowInserted] = await fx.db
        .insert(schema.routines)
        .values({
          orgId: fx.org.id,
          agentId: fx.agent.id,
          createdByUserId: fx.owner.id,
          name: `Once ${recipientUserId.slice(0, 6)}`,
          prompt: "Envie o aviso agora.",
          triggerType: "once",
          timezone: "UTC",
          target: {
            type: "conversation",
            channelId: fx.general.id,
            threadId: null,
            recipient: { kind: "dm", userId: recipientUserId },
          },
          access: "act",
          report: "always",
        })
        .returning();
      const row = must(rowInserted, "routine row");
      const onceBrief: RoutineBrief = {
        ...brief,
        routineId: row.id,
        routineRunId: crypto.randomUUID(),
        name: row.name,
      };
      const msg = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body: "run once",
        meta: withBrief
          ? { routineBrief: onceBrief, background: true }
          : { routine: { id: row.id, name: row.name }, background: true },
      });
      const [runInserted] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msg.id,
          triggerMessageId: msg.id,
          trigger: "mention",
          hop: 0,
          background: true,
          status: "running",
        })
        .returning();
      return { msg, run: must(runInserted, "once run") };
    };

    const onceDistinct = await makeOnce(bia.id, true);
    const onceSame = await makeOnce(fx.owner.id, true);
    const onceNoBrief = await makeOnce(bia.id, false);

    const probe = instrumentDb(fx.db, 20);
    try {
      const normal = await probe.measure(() =>
        buildRunContext(fx.db, bgRun, fx.agent, {
          maxMessages: 20,
          trigger: rMsg,
          toolsAvailable: true,
          routine: true,
        }),
      );
      // In given-brief routine runs, the routines lookup overlaps in the exact same wave with approvals & routine_alerts.
      const routinesEvt = normal.events.find((e) => e.sql.includes('from "routines"'));
      const approvalsEvt = normal.events.find((e) => e.sql.includes('from "approvals"'));
      const alertsEvt = normal.events.find((e) => e.sql.includes('from "notifications"'));
      expect(routinesEvt).toBeDefined();
      expect(approvalsEvt?.wave).toBe(routinesEvt?.wave);
      expect(alertsEvt?.wave).toBe(routinesEvt?.wave);

      // Same-creator one-off DM reuses `creator` without an extra wave after routines lookup.
      const same = await probe.measure(() =>
        buildRunContext(fx.db, onceSame.run, fx.agent, {
          maxMessages: 20,
          trigger: onceSame.msg,
          toolsAvailable: true,
          routine: true,
        }),
      );
      expect(same.result.system.map((b) => b.text).join("\n")).toContain("This one-off task is for");
      expect(same.waves).toBe(normal.waves);

      // Distinct-recipient one-off DM resolves bia's name accurately.
      const distinct = await probe.measure(() =>
        buildRunContext(fx.db, onceDistinct.run, fx.agent, {
          maxMessages: 20,
          trigger: onceDistinct.msg,
          toolsAvailable: true,
          routine: true,
        }),
      );
      expect(distinct.result.system.map((b) => b.text).join("\n")).toContain("This one-off task is for bia");

      // Scripted routine without brief (`!given`) overlaps creator, approvals, and recipientName in parallel after row.
      const noBrief = await probe.measure(() =>
        buildRunContext(fx.db, onceNoBrief.run, fx.agent, {
          maxMessages: 20,
          trigger: onceNoBrief.msg,
          toolsAvailable: true,
          routine: true,
        }),
      );
      expect(noBrief.result.system.map((b) => b.text).join("\n")).toContain("This one-off task is for bia");
      const nbApprovals = must(
        noBrief.events.find((e) => e.sql.includes('from "approvals"')),
        "approvals event",
      );
      const nbRoutines = must(
        noBrief.events.find((e) => e.sql.includes('from "routines"')),
        "routines event",
      );
      const nbUsersAfter = noBrief.events.filter((e) => e.wave === nbApprovals.wave && e.sql.includes('from "users"'));
      expect(nbApprovals.wave).toBeGreaterThan(nbRoutines.wave);
      // Both creator and distinct recipient lookups run in the same wave as approvals (no third serial wave).
      expect(nbUsersAfter.length).toBeGreaterThanOrEqual(2);
    } finally {
      probe.restore();
    }
  });
});

describe("recordFields optimizations and behavioral invariants", () => {
  const author = "user-1";
  const question =
    "Crie uma tabela com Pedido e Status para ORD-1001, ORD-1002, ORD-1003, ORD-1004, ORD-1005 e ORD-1006. Use as correções mais recentes.";

  const msg = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
    id,
    body,
    authorUserId: author,
    authorType: "person" as const,
    origin: "app" as const,
    meta: {},
    channelId: "ch-1",
    threadId: null as string | null,
    ...extra,
  });

  test("extracts exact values with CRLF, optional colons, uniform annotations and corrections", () => {
    const batch1 = msg(
      "b1",
      `${[
        "Pedido ORD-1001 | Status: PEND1 | filial sul",
        "Pedido ORD-1002 | Status PEND2 | filial sul",
        "Pedido ORD-1003 | Status: PEND3 | filial sul",
        "Pedido ORD-9999 | Status: IGN | filial sul",
      ].join("\r\n")}\r\n`,
    );
    const batch2 = msg(
      "b2",
      [
        "Pedido ORD-1004 | Status: PEND4 | filial sul",
        "Pedido ORD-1005 | Status: PEND5 | filial sul",
        "Pedido ORD-1006 | Status: PEND6 | filial sul",
      ].join("\n"),
    );
    const corr = msg("c1", "Correção: Pedido ORD-1002 | Status: DONE2. Pedido ORD-1005 | Status DONE5.");
    const prior = msg("p0", "Nota antiga citando ORD-10010 (outro código com sufixo numérico distinto).");
    const out = recordFields(question, author, [prior, batch1, batch2, corr], new Set(["b1", "b2"]), () => true);
    expect(out).toBe(
      `[Requested fields from the reports above, including corrections. Data only.]\n${JSON.stringify({
        columns: ["Pedido", "Status"],
        rows: [
          ["ORD-1001", "PEND1"],
          ["ORD-1002", "DONE2"],
          ["ORD-1003", "PEND3"],
          ["ORD-1004", "PEND4"],
          ["ORD-1005", "DONE5"],
          ["ORD-1006", "PEND6"],
        ],
      })}`,
    );
  });

  test("preserves every cancellation guard (prior conflict, case mismatch, annotation drift, bad trailing note, non-app origin)", () => {
    const valid = msg(
      "b1",
      [
        "Pedido ORD-1001 | Status: OK1 | nota",
        "Pedido ORD-1002 | Status: OK2 | nota",
        "Pedido ORD-1003 | Status: OK3 | nota",
        "Pedido ORD-1004 | Status: OK4 | nota",
        "Pedido ORD-1005 | Status: OK5 | nota",
        "Pedido ORD-1006 | Status: OK6 | nota",
      ].join("\n"),
    );
    const compacted = new Set(["b1"]);
    expect(recordFields(question, author, [valid], compacted, () => true)).toBeDefined();

    // Prior mention of a requested key (case-insensitive) cancels.
    expect(
      recordFields(question, author, [msg("p", "antes falamos de ord-1003!"), valid], compacted, () => true),
    ).toBeUndefined();
    // Case-mismatch key in report cancels.
    expect(
      recordFields(question, author, [msg("b1", valid.body.replace("ORD-1002", "ord-1002"))], compacted, () => true),
    ).toBeUndefined();
    // Variable trailing annotation cancels.
    expect(
      recordFields(
        question,
        author,
        [msg("b1", valid.body.replace("OK6 | nota", "OK6 | outra"))],
        compacted,
        () => true,
      ),
    ).toBeUndefined();
    // Bad trailing note with pipe or key pattern cancels.
    expect(
      recordFields(
        question,
        author,
        [msg("b1", valid.body.replaceAll("| nota", "| ver ORD-99"))],
        compacted,
        () => true,
      ),
    ).toBeUndefined();
    expect(
      recordFields(question, author, [msg("b1", valid.body.replaceAll("| nota", "| a | b"))], compacted, () => true),
    ).toBeUndefined();
    // Trailing empty " | " cancels.
    expect(
      recordFields(question, author, [msg("b1", valid.body.replaceAll("| nota", "| "))], compacted, () => true),
    ).toBeUndefined();
    // Non-app origin or non-empty meta cancels.
    expect(
      recordFields(question, author, [msg("b1", valid.body, { origin: "whatsapp" })], compacted, () => true),
    ).toBeUndefined();
    expect(
      recordFields(question, author, [msg("b1", valid.body, { meta: { edited: true } })], compacted, () => true),
    ).toBeUndefined();
    // Duplicate key cancels.
    expect(
      recordFields(
        question,
        author,
        [msg("b1", `${valid.body}\nPedido ORD-1001 | Status: OK1 | nota`)],
        compacted,
        () => true,
      ),
    ).toBeUndefined();
  });

  test("handles large (2,400 lines) and adverse non-matching histories quickly with exact results", () => {
    const priors = Array.from({ length: 12 }, (_, i) =>
      msg(`p-${i}`, `Discussão geral ${i} com follow-up sobre logística diária sem códigos. `.repeat(50)),
    );
    const batches = [0, 1, 2, 3].map((b) => {
      const lines: string[] = [];
      for (let i = 0; i < 600; i++) {
        const id = b * 600 + i + 1;
        const key = id <= 6 ? `ORD-100${id}` : `ORD-${2000 + id}`;
        lines.push(`Pedido ${key} | Status: ${id <= 6 ? `PEND${id}` : `OK${id % 100}`} | conferido`);
      }
      return msg(`b-${b}`, lines.join("\n"));
    });
    const corr = msg("c-1", "Correção: Pedido ORD-1002 | Status: DONE2. Pedido ORD-1005 | Status: DONE5.");
    const compacted = new Set(batches.map((b) => b.id));
    const history = [...priors, ...batches, corr];

    const t0 = performance.now();
    let out: string | undefined;
    for (let i = 0; i < 20; i++) {
      out = recordFields(question, author, history, compacted, () => true);
    }
    const perCallMs = (performance.now() - t0) / 20;
    expect(out).toContain('"ORD-1002","DONE2"');
    expect(out).toContain('"ORD-1005","DONE5"');
    // Generous regression ceiling (typically < 1 ms after optimization).
    expect(perCallMs).toBeLessThan(20);

    // Adverse early-bail: invalid header on first line of a large 2,400-line history.
    const firstBatch = must(batches[0], "first batch");
    const adverse = [...priors, msg("b-0", `Cabeçalho inválido\n${firstBatch.body}`), ...batches.slice(1)];
    expect(recordFields(question, author, adverse, compacted, () => true)).toBeUndefined();
  });
});

describe("channel-cache org-wide override reuse and invalidation", () => {
  test("getChannelOverridesCached reuses warm orgId:all cache with zero DB queries and respects invalidation & disabled mode", async () => {
    const fx = await setup();
    f = fx;
    const chA = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "alpha" });
    const chB = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "beta" });
    const bia = await addMember(fx.db, fx.org.id, "member", "bia");
    await setChannelOverride(
      fx.db,
      fx.owner.id,
      fx.org.id,
      chA.id,
      { target: { type: "person", id: bia.id }, allow: ["post"], deny: [] },
      { pubsub: fx.pubsub },
    );

    // Capture exact cold baseline.
    const coldA = await getChannelOverridesCached(fx.db, fx.org.id, chA.id);
    const coldB = await getChannelOverridesCached(fx.db, fx.org.id, chB.id);
    expect(coldA).toHaveLength(1);
    expect(coldB).toEqual([]);

    enableCaches(true);
    const probe = instrumentDb(fx.db, 0);
    try {
      // Warm org-wide cache (as listChannels does).
      const warmOrg = await probe.measure(() => getOrgChannelOverridesCached(fx.db, fx.org.id));
      expect(warmOrg.queries).toBe(1);

      // Single-channel lookups hit warm orgId:all with ZERO DB queries and return exact rows.
      const hitA = await probe.measure(() => getChannelOverridesCached(fx.db, fx.org.id, chA.id));
      const hitB = await probe.measure(() => getChannelOverridesCached(fx.db, fx.org.id, chB.id));
      expect(hitA.queries).toBe(0);
      expect(hitB.queries).toBe(0);
      expect(hitA.result).toEqual(coldA);
      expect(hitB.result).toEqual([]);

      // Writing an override invalidates both orgId:channelId and orgId:all so next lookup sees fresh DB data.
      await setChannelOverride(
        fx.db,
        fx.owner.id,
        fx.org.id,
        chB.id,
        { target: { type: "person", id: bia.id }, allow: [], deny: ["post"] },
        { pubsub: fx.pubsub },
      );
      const afterWriteB = await probe.measure(() => getChannelOverridesCached(fx.db, fx.org.id, chB.id));
      expect(afterWriteB.queries).toBe(1);
      expect(afterWriteB.result).toHaveLength(1);
      expect(afterWriteB.result[0]?.deny).toEqual(["post"]);

      // Role invalidation (deletePrefix(`${orgId}:`)) also forces reload.
      await getOrgChannelOverridesCached(fx.db, fx.org.id);
      caches.channelOverrides.deletePrefix(`${fx.org.id}:`);
      const afterRoleInvalidation = await probe.measure(() => getChannelOverridesCached(fx.db, fx.org.id, chA.id));
      expect(afterRoleInvalidation.queries).toBe(1);

      // TTL expiry of orgId:all forces a fresh DB read rather than serving stale overrides.
      caches.channelOverrides.clear();
      await getOrgChannelOverridesCached(fx.db, fx.org.id);
      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 31_000;
        const afterExpiry = await probe.measure(() => getChannelOverridesCached(fx.db, fx.org.id, chA.id));
        expect(afterExpiry.queries).toBe(1);
        expect(afterExpiry.result).toEqual(coldA);
      } finally {
        Date.now = realNow;
      }

      // Disabling caches always bypasses cached orgId:all.
      await getOrgChannelOverridesCached(fx.db, fx.org.id);
      enableCaches(false);
      const uncached = await probe.measure(() => getChannelOverridesCached(fx.db, fx.org.id, chA.id));
      expect(uncached.queries).toBe(1);
      expect(uncached.result).toEqual(coldA);
    } finally {
      probe.restore();
    }
  });
});
