import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  createRoutine,
  createWhatsAppToolSource,
  deleteRoutine,
  drainOutbox,
  ensureConnectionReviews,
  executeRoutineRun,
  grantScopes,
  locksTurn,
  runAuthorityById,
  type ToolContext,
  toolPolicy,
  updateProactivity,
} from "../src";
import { reviewInstructions, reviewOwner } from "../src/connection-review";
import { rightHandRondaBrief } from "../src/right-hand-ronda";
import { connectDatabase, databaseSetup, giveDatabase } from "./database-fixtures";
import { type Fixture, setup } from "./fixtures";
import { giveMail, imapAccount, mailSetup } from "./mail-fixtures";
import { agentRunRow, fire, minutesFromNow, routineDeps, routineRunRow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as never;
});

const sweep = () => ensureConnectionReviews(routineDeps(f), minutesFromNow(5));

async function start(id: string) {
  await executeRoutineRun(routineDeps(f), id);
  let slot = await routineRunRow(f, id);
  if (slot.trigger === "schedule") {
    // The automatic check uses no agent. Only the person's explicit run may use the tools below.
    expect(slot.agentRunId).toBeNull();
    expect(["silent", "skipped", "reported"]).toContain(slot.status);
    slot = await fire(f, slot.routineId, minutesFromNow(6), "manual");
  }
  const run = await agentRunRow(f, slot.agentRunId);
  await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, run.id));
  const ctx: ToolContext = {
    db: f.db,
    orgId: f.org.id,
    agentId: run.agentId,
    runId: run.id,
    channelId: run.channelId,
    triggerMessageId: run.triggerMessageId,
    threadRootId: run.threadRootId,
    background: true,
  };
  return ctx;
}

test("a mailbox waits for an explicit reader, starts once per account and loses access at once", async () => {
  const m = await mailSetup();
  f = m.f;
  const a = await imapAccount(m);
  const b = await imapAccount(m, "sales@example.com");
  expect(await sweep()).toBe(0);
  await giveMail(m, a.id, "read_write");
  await giveMail(m, b.id, "read");
  expect(await sweep()).toBe(2);
  expect(await sweep()).toBe(0);
  const rows = await f.db.select().from(schema.routines);
  const r = rows.find((x) => x.proactivity?.reviewId === a.id);
  if (!r) throw new Error("Missing mailbox review");
  expect(r).toMatchObject({
    createdByUserId: f.owner.id,
    agentId: f.agent.id,
    cron: "0 8 * * *",
    target: { type: "dm" },
  });
  const [slot] = await f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, r.id));
  const ctx = await start(slot?.id ?? "");
  const names = (await m.tools.list(ctx)).map((t) => t.name);
  expect(names).toContain("mail_support_search");
  expect(names).not.toContain("mail_support_send");
  expect(names).not.toContain("mail_sales_read");
  const read = await m.tools.invoke(ctx, { toolUseId: "read", name: "mail_support_search", input: {} });
  expect(read).toMatchObject({ type: "result" });
  const steps = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, ctx.runId));
  expect(steps.some((s) => s.data.reviewRead === a.id)).toBe(true);
  expect(await locksTurn(f.db, f.agent, { orgId: f.org.id, runId: ctx.runId })).toBe(true);
  await giveMail(m, a.id, "none");
  expect(await reviewOwner(f.db, f.org.id, f.owner.id, a.id)).toBeNull();
  expect((await fire(f, r.id, minutesFromNow(10), "schedule")).status).toBe("skipped");
  await deleteRoutine(routineDeps(f), f.owner.id, f.org.id, r.id);
  await giveMail(m, a.id, "read");
  expect(await sweep()).toBe(0);
});

test("a legacy initial review is not an explicit run, a new opt-in upgrades it and a revoked grant stops it", async () => {
  const m = await mailSetup();
  f = m.f;
  const a = await imapAccount(m);
  await giveMail(m, a.id, "read");
  expect(await sweep()).toBe(1);
  const [slot] = await f.db.select().from(schema.routineRuns);
  if (!slot) throw new Error("Missing first slot");
  // The old connection dialog queued a manual turn without any affirmative choice.
  await f.db.update(schema.routineRuns).set({ trigger: "manual" }).where(eq(schema.routineRuns.id, slot.id));
  await executeRoutineRun(routineDeps(f), slot.id);
  expect((await routineRunRow(f, slot.id)).status).toBe("skipped");
  const explicit = await createRoutine(routineDeps(f), f.owner.id, f.org.id, {
    agentId: f.agent.id,
    reviewId: a.id,
    reviewAi: true,
    name: "Mail",
    prompt: "Review mail",
    target: { type: "dm" },
    trigger: { type: "schedule", phrase: "todo dia às 8h" },
  });
  expect(explicit.id).toBe(slot.routineId);
  expect(explicit.reviewAi).toBe(true);
  const first = (await f.db.select().from(schema.routineRuns)).find((r) => r.id !== slot.id);
  if (!first) throw new Error("Missing explicit run");
  await executeRoutineRun(routineDeps(f), first.id);
  expect((await routineRunRow(f, first.id)).agentRunId).not.toBeNull();
  await giveMail(m, a.id, "none");
  await drainOutbox(f.db, f.handlers);
  expect((await routineRunRow(f, first.id)).status).toBe("canceled");
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
});

test("a reviewed MCP needs a granted read, respects preferences, and the first run is durable", async () => {
  const id = Bun.randomUUIDv7();
  const read = { name: "new_list_projects", connectionId: id, scope: `custom:${id}:read` };
  f = await setup({
    handOff: true,
    toolSources: [
      {
        name: "mcp",
        tools: async () => [
          {
            ...read,
            description: "List projects",
            inputSchema: { type: "object" },
            external: true,
            execute: async () => ({ content: "Launch needs review" }),
          },
        ],
      },
    ],
  });
  const orgId = f.org.id,
    user = f.owner.id;
  await f.db.insert(schema.connectorConnections).values({
    id,
    orgId,
    connector: `custom:${id}`,
    toolPrefix: "new",
    label: "New",
    serverUrl: "https://example.com/mcp",
    authType: "none",
    createdByUserId: user,
  });
  await grantScopes(f.db, orgId, f.agent.id, [{ connectionId: id, scope: "connector:*" }]);
  await f.db.insert(schema.customTools).values({ orgId, connectionId: id, name: "list_projects", access: "write" });
  expect(await sweep()).toBe(0);
  await f.db.update(schema.customTools).set({ access: "read" });
  await updateProactivity(f.db, user, orgId, { sources: ["whatsapp"] });
  expect(await sweep()).toBe(0);
  await updateProactivity(f.db, user, orgId, { sources: ["connectors"] });
  await f.db.update(schema.connectorConnections).set({ ownerUserId: user });
  expect(await sweep()).toBe(0);
  const r = await createRoutine(routineDeps(f), user, orgId, {
    agentId: f.agent.id,
    reviewId: id,
    reviewAi: true,
    target: { type: "dm" },
    prompt: "Summarize",
    trigger: { type: "schedule", phrase: "todo dia às 8h" },
  });
  expect(r.reviewId).toBe(id);
  expect(await sweep()).toBe(0);
  const [slot] = await f.db.select().from(schema.routineRuns);
  const ctx = await start(slot?.id ?? "");
  const authority = await runAuthorityById(f.db, orgId, ctx.runId);
  expect(authority).toMatchObject({ kind: "routine", brief: { review: { id, kind: "connectors" } } });
  if (!authority || !f.tools) throw new Error("Missing review authority");
  expect(toolPolicy(authority, read, "never").action).toBe("allow");
  for (const tool of [
    { ...read, connectionId: Bun.randomUUIDv7() },
    { ...read, scope: `custom:${id}:write` },
    { ...read, sensitive: true },
    { ...read, destructiveHint: true },
    { name: "run_approved_action", scope: "" },
    { name: "tell_agent", scope: "" },
  ]) {
    expect(toolPolicy(authority, tool, "never")).toMatchObject({ action: "refuse" });
  }
  expect(await f.tools.invoke(ctx, { toolUseId: "one", name: read.name, input: {} })).toMatchObject({
    type: "result",
    output: { content: expect.stringContaining("Launch needs review") },
  });
  await f.db.update(schema.connectorConnections).set({ revokedAt: new Date() });
  expect(
    await f.tools.invoke(ctx, { toolUseId: "two", name: "hand_off", input: { message: "Launch needs review" } }),
  ).toMatchObject({ output: { isError: true } });
  expect(rowsOf(await f.db.execute(sql`select id from proactive_initiatives`))).toHaveLength(0);
  expect(await reviewOwner(f.db, orgId, user, id)).toBeNull();
});

test("WhatsApp waits for history, opens the right group and accepts only proposals backed by a real read", async () => {
  f = await setup({
    handOff: true,
    issueTools: true,
    toolSources: [
      {
        name: "whatsapp",
        tools: (ctx) =>
          createWhatsAppToolSource({ db: f.db, gateway: null, keyWrappers: [f.keyWrapper], hookBase: "x" }).tools(ctx),
      },
    ],
  });
  const orgId = f.org.id,
    user = f.owner.id;
  const id = Bun.randomUUIDv7();
  await f.db.insert(schema.whatsappAccounts).values({
    orgId,
    id,
    createdBy: user,
    people: [user],
    label: "Sales",
    agentId: f.agent.id,
    status: "connected",
    instanceId: id,
    tokenCiphertext: "",
    wrappedDataKey: "",
    kekId: "",
    hookHash: id,
  });
  expect(await sweep()).toBe(0);
  const [chat] = await f.db
    .insert(schema.whatsappChats)
    .values({
      orgId,
      accountId: id,
      jid: "123@g.us",
      group: true,
      name: "Project",
      lastAt: new Date(),
      lastText: "Pricing by Friday?",
    })
    .returning();
  if (!chat || !f.tools) throw new Error("Missing WhatsApp fixture");
  expect(await sweep()).toBe(0);
  const tools = f.tools;
  await f.db.insert(schema.whatsappMessages).values({
    orgId,
    accountId: id,
    chatId: chat.id,
    waId: "one",
    senderJid: "person",
    fromMe: false,
    body: "Pricing by Friday?",
    status: "received",
    at: new Date(),
  });
  expect(await sweep()).toBe(1);
  const [slot] = await f.db.select().from(schema.routineRuns);
  const ctx = await start(slot?.id ?? "");
  const names = (await tools.list(ctx)).map((t) => t.name);
  expect(names).toContain("whatsapp_read");
  expect(names).toContain("hand_off");
  expect(names).not.toContain("whatsapp_send");
  expect(names).not.toContain("whatsapp_suggest");
  expect(names).not.toContain("create_issue");
  const invoke = (name: string, input: Record<string, unknown>) =>
    tools.invoke(ctx, { toolUseId: Bun.randomUUIDv7(), name, input });
  const report = {
    message: "Project needs pricing by Friday.",
    proposals: [{ kind: "create_task", title: "Prepare pricing" }],
  };
  expect(await invoke("hand_off", report)).toMatchObject({ output: { isError: true } });
  expect(JSON.stringify(await invoke("whatsapp_read", { conversation: chat.id }))).toContain("Pricing by Friday");
  expect(await invoke("hand_off", { ...report, wake_me: true })).toMatchObject({ output: { isError: true } });
  await updateProactivity(f.db, user, orgId, { startHour: 0, endHour: 0 });
  expect(await invoke("hand_off", report)).not.toMatchObject({ output: { isError: true } });
  const reports = (await f.db.select().from(schema.messages)).filter((m) => m.meta.proactiveProposals);
  expect(reports).toHaveLength(1);
  expect(reports[0]?.body).toContain("pricing");
  expect(await f.db.select().from(schema.issues)).toHaveLength(0);
  expect(reviewInstructions({ kind: "whatsapp", id }, true)).toContain("private DougBot channel");
});

test("Doug greets in the morning, with no second good morning on a later pass", () => {
  const brief = (opening: boolean, localHour: number) => rightHandRondaBrief({ who: "Ana", opening, localHour });
  expect(brief(true, 8)).toContain("Bom dia");
  expect(brief(true, 8)).toContain("next meeting");
  expect(brief(true, 14)).not.toContain("Bom dia");
  expect(brief(false, 9)).not.toContain("Bom dia");
});

test("declining before a late grant keeps a mailbox off until explicitly selected, and legacy routines stay single", async () => {
  const m = await mailSetup();
  f = m.f;
  const a = await imapAccount(m),
    b = await imapAccount(m, "sales@example.com");
  const user = f.owner.id,
    orgId = f.org.id;
  await updateProactivity(f.db, user, orgId, { declineReview: a.id });
  await giveMail(m, a.id, "read");
  await giveMail(m, b.id, "read");
  const schedule = {
    agentId: f.agent.id,
    target: { type: "dm" as const },
    trigger: { type: "schedule" as const, phrase: "todo dia às 8h" },
  };
  await createRoutine(routineDeps(f), user, orgId, {
    ...schedule,
    name: "Emails que pedem resposta",
    prompt: "Só a caixa sales@example.com.",
    paused: true,
  });
  expect(await sweep()).toBe(0);
  const explicit = await createRoutine(routineDeps(f), user, orgId, {
    ...schedule,
    reviewId: a.id,
    prompt: "Resuma meus emails",
  });
  expect(explicit.reviewId).toBe(a.id);
  expect(await reviewOwner(f.db, orgId, user, a.id)).toMatchObject({ agentId: f.agent.id });
  expect(await sweep()).toBe(0);
});
test("a database needs an explicit read and the first run can make an aggregate query", async () => {
  const d = await databaseSetup();
  f = { ...d.f, close: d.close };
  const db = await connectDatabase(d);
  expect(await sweep()).toBe(0);
  await giveDatabase(d, db.id);
  expect(await sweep()).toBe(0);
  await createRoutine(routineDeps(f), f.owner.id, f.org.id, {
    agentId: f.agent.id,
    reviewId: db.id,
    reviewAi: true,
    target: { type: "dm" },
    prompt: "Count orders",
    trigger: { type: "schedule", phrase: "todo dia às 8h" },
  });
  const [slot] = await f.db.select().from(schema.routineRuns);
  const ctx = await start(slot?.id ?? "");
  const query = (await d.tools.list(ctx)).find((t) => t.name.endsWith("_query"));
  if (!query) throw new Error("Missing query tool");
  expect(
    await d.tools.invoke(ctx, { toolUseId: "query", name: query.name, input: { sql: "select count(*) from orders" } }),
  ).toMatchObject({ type: "result", output: { content: expect.stringContaining("700") } });
});

test("an explicitly enabled AI review of a catalog connection reads, briefs once and stays quiet on the next pass", async () => {
  const id = Bun.randomUUIDv7();
  const seen: string[] = [];
  f = await setup({
    handOff: true,
    toolSources: [
      {
        name: "github",
        tools: async () => [
          {
            name: "github_list_pull_requests",
            description: "Read pull requests",
            scope: "github:pr.read",
            connectionId: id,
            inputSchema: { type: "object" },
            external: true,
            execute: async () => ({ content: "PR #217 is waiting for review." }),
          },
        ],
      },
    ],
    reply: (req, call) => {
      seen.push(JSON.stringify(req.system) + JSON.stringify(req.messages));
      if (call === 1 || call === 4) return { chunks: [], toolUses: [{ name: "github_list_pull_requests", input: {} }] };
      if (call === 2)
        return { chunks: [], toolUses: [{ name: "hand_off", input: { message: "PR #217 is waiting for review." } }] };
      return { chunks: ["Checked open requests."] };
    },
  });
  const orgId = f.org.id;
  await updateProactivity(f.db, f.owner.id, orgId, { startHour: 0, endHour: 0 });
  await f.db.insert(schema.connectorConnections).values({
    id,
    orgId,
    connector: "github",
    toolPrefix: "github",
    label: "GitHub",
    authType: "none",
    serverUrl: "https://github.example.com",
    createdByUserId: f.owner.id,
  });
  await grantScopes(f.db, orgId, f.agent.id, [{ connectionId: id, scope: "github:pr.read" }]);
  expect(await ensureConnectionReviews(routineDeps(f))).toBe(0);
  expect(await sweep()).toBe(0);
  await createRoutine(routineDeps(f), f.owner.id, orgId, {
    agentId: f.agent.id,
    reviewId: id,
    reviewAi: true,
    target: { type: "dm" },
    prompt: "Summarize",
    trigger: { type: "schedule", phrase: "todo dia às 8h" },
  });
  const [first] = await f.db.select().from(schema.routineRuns);
  if (!first) throw new Error("Missing first slot");
  await executeRoutineRun(routineDeps(f), first.id);
  await drainOutbox(f.db, f.handlers);
  expect(seen[0]).toContain("Give one initial summary now");
  expect((await routineRunRow(f, first.id)).status).toBe("reported");
  const second = await fire(f, first.routineId, minutesFromNow(10), "schedule");
  await drainOutbox(f.db, f.handlers);
  expect(seen.join(" ")).toContain("Compare with your previous record");
  expect((await routineRunRow(f, second.id)).status).toBe("silent");
  const messages = await f.db.select().from(schema.messages);
  expect(messages.filter((m) => m.body === "PR #217 is waiting for review.")).toHaveLength(1);
});

test("ensureConnectionReviews evaluates a batch of candidate accounts in constant SQL", async () => {
  const m = await mailSetup();
  f = m.f;
  await f.db
    .update(schema.agents)
    .set({ proactivity: { level: "off" } })
    .where(eq(schema.agents.id, f.agent.id));
  for (let i = 0; i < 10; i++) {
    const acc = await imapAccount(m, `batch-${i}@example.com`);
    await giveMail(m, acc.id, "read");
  }
  const { result, queries } = await countQueries(() => ensureConnectionReviews(routineDeps(f), minutesFromNow(5)));
  expect(result).toBe(0);
  expect(queries).toBeLessThanOrEqual(9);
});
