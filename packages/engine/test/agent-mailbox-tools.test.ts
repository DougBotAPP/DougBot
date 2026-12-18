import { afterEach, expect, test } from "bun:test";
import { AGENT_MAIL_HEADERS, createFakeEmailSender, createMemoryBlobStore, signAgentMail } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createAgent,
  createAgentMailAdapter,
  createAgentMailbox,
  insertMessage,
  isSensitive,
  NEW_AGENT_DEFAULTS,
  receiveAgentMail,
  type ToolContext,
} from "../src";
import { giveMail, type MailFixture, mailSetup, runContext } from "./mail-fixtures";

// An agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md) and its mail tools, on servers with Composio and IMAP
// on or off, beside a Gmail connected through Google's own sign-in.

const SECRET = "k".repeat(40);
const DOMAIN = "agents.example.com";
const WHY = "The customer asked for the quote twice; this sends it once, to the address they wrote from.";
const SEND = { to: ["cliente@acme.com"], subject: "Orçamento", body: "Segue o orçamento." };

let m: MailFixture;
afterEach(async () => {
  await m?.f.close();
  m = undefined as never;
});

type Paths = { composio?: boolean; imap?: boolean; agentMail?: boolean; google?: boolean };

/** The mail fixture with the paths asked for: Composio and IMAP from `mailSetup`, the agent's own mailbox, Google. */
async function setupPaths(paths: Paths) {
  m = await mailSetup({ composio: paths.composio ?? false, imap: paths.imap ?? false });
  const email = createFakeEmailSender();
  if (paths.agentMail !== false) {
    m.mail.agentMail = createAgentMailAdapter({
      db: m.f.db,
      blobs: createMemoryBlobStore(),
      email,
      domain: DOMAIN,
      secret: SECRET,
    });
  }
  if (paths.google) {
    m.mail.google = {
      connector: m.box.connector,
      poller: m.poller.poller,
      watch: async () => ({ historyId: "1", expiration: new Date(Date.now() + 86_400_000) }),
    };
  }
  const deps = { ...m.deps, routines: { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail } };
  return { email, deps };
}

/** A Gmail mailbox on Google's own path, active, that the agent may read and write. */
async function googleMailbox(address = "team@client.com") {
  const [row] = await m.f.db
    .insert(schema.mailAccounts)
    .values({
      orgId: m.f.org.id,
      provider: "gmail",
      via: "google",
      address,
      status: "active",
      createdByUserId: m.f.owner.id,
    })
    .returning();
  if (!row) throw new Error("no google mailbox");
  await giveMail(m, row.id, "read_write");
  return row;
}

async function agentMailbox(deps: Awaited<ReturnType<typeof setupPaths>>["deps"], local = "doug") {
  const view = await createAgentMailbox(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, { local });
  if (!view.mailbox) throw new Error("no agent mailbox");
  return view.mailbox;
}

const enc = (s: string) => new TextEncoder().encode(s);

/** A message to `to`, as the Email Worker posts it; returns the read tool the routine's news names. */
async function deliver(to: string, routineId: string) {
  const id = crypto.randomUUID();
  const body = enc(
    [
      'From: "Ana" <ana@acme.com>',
      `To: ${to}`,
      "Subject: Orçamento",
      `Message-ID: <${id}@acme.com>`,
      "Date: Thu, 03 Dec 2026 10:00:00 +0000",
      "",
      "Pode mandar o orçamento?",
    ].join("\r\n"),
  );
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = new Headers({
    [AGENT_MAIL_HEADERS.timestamp]: timestamp,
    [AGENT_MAIL_HEADERS.delivery]: id,
    [AGENT_MAIL_HEADERS.to]: to,
    [AGENT_MAIL_HEADERS.from]: "ana@acme.com",
    [AGENT_MAIL_HEADERS.signature]: signAgentMail(SECRET, timestamp, id, to, body),
  });
  const got = await receiveAgentMail({ db: m.f.db, mail: m.mail }, headers, body);
  if (got.outcome !== "stored") throw new Error(`not stored: ${got.outcome}`);
  const [run] = await m.f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, routineId));
  const summary = (run?.event as { summary?: string } | undefined)?.summary ?? "";
  const readTool = /mail_[a-z0-9]+_read/.exec(summary)?.[0];
  if (!readTool) throw new Error(`no read tool in ${summary}`);
  return { messageId: got.messageId, readTool };
}

const names = async (ctx: ToolContext) =>
  (await m.tools.list(ctx)).map((t) => t.name).filter((n) => n.startsWith("mail_"));
const prefixOf = (readTool: string) => readTool.slice(0, -"read".length);
const invoke = (ctx: ToolContext, name: string, input: Record<string, unknown>) =>
  m.tools.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });

/** A run of `agentId` in #general that a person started, as the Tool Gateway sees it. */
async function runOf(agentId: string): Promise<ToolContext> {
  const ctx = await runContext(m.f);
  const [run] = await m.f.db
    .insert(schema.agentRuns)
    .values({
      orgId: m.f.org.id,
      agentId,
      channelId: m.f.general.id,
      threadRootId: ctx.threadRootId,
      triggerMessageId: ctx.triggerMessageId,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  return { ...ctx, agentId, runId: run?.id ?? "" };
}

/** The run a routine's report woke: nobody behind it, fed by what the routine read. */
async function reportRun(): Promise<ToolContext> {
  const { f } = m;
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
    body: "Answer the new mail.",
    meta: {
      notice: { kind: "routine_handoff", text: "1 new mail", from: "Routine", refs: { runId: crypto.randomUUID() } },
    },
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: run.id,
    channelId: f.general.id,
    triggerMessageId: trigger.id,
    threadRootId: trigger.id,
  };
}

test("with Composio and IMAP off, the agent's own mailbox has its tools, and they work", async () => {
  const { deps } = await setupPaths({});
  const box = await agentMailbox(deps);
  const got = await deliver(box.address, box.routine?.id ?? "");
  const ctx = await runContext(m.f);
  const listed = await names(ctx);
  const prefix = prefixOf(got.readTool);
  for (const verb of ["search", "read", "send"]) expect(listed).toContain(`${prefix}${verb}`);
  const found = await invoke(ctx, `${prefix}search`, {});
  if (found.type !== "result") throw new Error("expected a result");
  expect(found.output.content).toContain(`id: ${got.messageId}`);
});

test("with Composio and IMAP off, a Gmail on Google's own path stays without tools beside the agent's mailbox", async () => {
  const { deps } = await setupPaths({ google: true });
  const gmail = await googleMailbox();
  const box = await agentMailbox(deps);
  const { readTool } = await deliver(box.address, box.routine?.id ?? "");
  const listed = await names(await runContext(m.f));
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.every((n) => n.startsWith(prefixOf(readTool)))).toBe(true);
  expect(listed.some((n) => n.startsWith("mail_team_"))).toBe(false);
  expect(gmail.status).toBe("active");
});

test("with Composio and IMAP off and no agent mailbox, a Gmail on Google's own path has no tools", async () => {
  // Agent mailboxes off on the server.
  await setupPaths({ google: true, agentMail: false });
  await googleMailbox();
  expect(await names(await runContext(m.f))).toEqual([]);
  await m.f.close();
  // Agent mailboxes on, but this workspace has none.
  await setupPaths({ google: true });
  await googleMailbox();
  expect(await names(await runContext(m.f))).toEqual([]);
});

test("when a Gmail took the name first, the agent's mailbox's tools carry the name its news gives", async () => {
  const { deps } = await setupPaths({ google: true });
  await googleMailbox(`doug.acme@client.com`);
  const box = await agentMailbox(deps);
  const { readTool, messageId } = await deliver(box.address, box.routine?.id ?? "");
  // The Gmail came first, so it keeps the plain name even with no tools here; the agent's mailbox gets another.
  expect(readTool).not.toBe("mail_dougacme_read");
  const ctx = await runContext(m.f);
  const listed = await names(ctx);
  expect(listed).toContain(readTool);
  expect(listed.some((n) => n.startsWith("mail_dougacme_"))).toBe(false);
  const read = await invoke(ctx, readTool, { message_id: messageId });
  if (read.type !== "result") throw new Error("expected a result");
  expect(read.output.content).toContain("Pode mandar o orçamento?");
});

test("made the other way round, the news and the tools still agree, and the Gmail still has no tools", async () => {
  const { deps } = await setupPaths({ google: true });
  const box = await agentMailbox(deps);
  await googleMailbox(`doug.acme@client.com`);
  const { readTool, messageId } = await deliver(box.address, box.routine?.id ?? "");
  // Which mailbox keeps the plain name depends on the order; only the news and the tools must agree.
  const ctx = await runContext(m.f);
  const listed = await names(ctx);
  expect(listed).toContain(readTool);
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.every((n) => n.startsWith(prefixOf(readTool)))).toBe(true);
  const read = await invoke(ctx, readTool, { message_id: messageId });
  if (read.type !== "result") throw new Error("expected a result");
  expect(read.output.content).toContain("Pode mandar o orçamento?");
});

for (const paths of [
  { name: "IMAP alone", composio: false, imap: true },
  { name: "Composio alone", composio: true, imap: false },
  { name: "Composio and IMAP", composio: true, imap: true },
]) {
  test(`with ${paths.name} on, a Gmail on Google's own path and the agent's mailbox both have their tools`, async () => {
    const { deps } = await setupPaths({ ...paths, google: true });
    await googleMailbox();
    const box = await agentMailbox(deps);
    const { readTool } = await deliver(box.address, box.routine?.id ?? "");
    const listed = await names(await runContext(m.f));
    expect(listed).toContain("mail_team_send");
    expect(listed).toContain(readTool);
  });
}

for (const google of [true, false]) {
  test(`with Composio, IMAP and agent mailboxes off and Google's path ${google ? "on" : "off"}, no mailbox has tools`, async () => {
    const { deps } = await setupPaths({ google: true });
    await googleMailbox();
    await agentMailbox(deps);
    m.mail.agentMail = null;
    if (!google) m.mail.google = null;
    expect(await names(await runContext(m.f))).toEqual([]);
  });
}

test("an agent mailbox that is not active, or was taken away, has no tools", async () => {
  const { deps } = await setupPaths({});
  const box = await agentMailbox(deps);
  const ctx = await runContext(m.f);
  expect((await names(ctx)).length).toBeGreaterThan(0);
  await m.f.db
    .update(schema.mailAccounts)
    .set({ status: "needs_reconnect" })
    .where(eq(schema.mailAccounts.id, box.accountId));
  expect(await names(ctx)).toEqual([]);
  await m.f.db
    .update(schema.mailAccounts)
    .set({ status: "active", revokedAt: new Date() })
    .where(eq(schema.mailAccounts.id, box.accountId));
  expect(await names(ctx)).toEqual([]);
});

test("an action turned off for the agent's mailbox never becomes a tool", async () => {
  const { deps } = await setupPaths({});
  const box = await agentMailbox(deps);
  const { readTool } = await deliver(box.address, box.routine?.id ?? "");
  const prefix = prefixOf(readTool);
  await m.f.db
    .update(schema.mailAccounts)
    .set({ offActions: ["send"] })
    .where(eq(schema.mailAccounts.id, box.accountId));
  const listed = await names(await runContext(m.f));
  expect(listed).toContain(`${prefix}search`);
  expect(listed).not.toContain(`${prefix}send`);
});

test("reading only, the agent has no send tool, and a send is refused without going out", async () => {
  const { deps, email } = await setupPaths({});
  const box = await agentMailbox(deps);
  const { readTool } = await deliver(box.address, box.routine?.id ?? "");
  const prefix = prefixOf(readTool);
  await giveMail(m, box.accountId, "read");
  const ctx = await runContext(m.f);
  const listed = await names(ctx);
  expect(listed).toContain(`${prefix}read`);
  expect(listed).not.toContain(`${prefix}send`);
  const sent = await invoke(ctx, `${prefix}send`, SEND);
  if (sent.type !== "result") throw new Error(`expected a refusal, got ${sent.type}`);
  expect(sent.output).toMatchObject({ isError: true, data: { refusal: "noAccess" } });
  expect(email.sent).toEqual([]);
});

test("a mailbox that asks before sending keeps its send tool, and a send waits for a person", async () => {
  const { deps, email } = await setupPaths({});
  const box = await agentMailbox(deps);
  const { readTool } = await deliver(box.address, box.routine?.id ?? "");
  const prefix = prefixOf(readTool);
  // The agent's own mailbox starts asking before every send.
  const ctx = await runContext(m.f);
  const tool = (await m.tools.list(ctx)).find((t) => t.name === `${prefix}send`);
  expect(tool && isSensitive(tool)).toBe(true);
  const asked = await invoke(ctx, `${prefix}send`, { ...SEND, why: WHY });
  expect(asked.type).toBe("approval");
  expect(email.sent).toEqual([]);
});

test("another agent, with no access to the mailbox, neither sees its tools nor can call them", async () => {
  const { deps, email } = await setupPaths({});
  const box = await agentMailbox(deps);
  const { readTool, messageId } = await deliver(box.address, box.routine?.id ?? "");
  const prefix = prefixOf(readTool);
  const theo = await createAgent(
    m.f.db,
    m.f.owner.id,
    m.f.org.id,
    { name: "Theo", handle: "theo" },
    NEW_AGENT_DEFAULTS,
  );
  const ctx = await runOf(theo.id);
  expect((await names(ctx)).some((n) => n.startsWith(prefix))).toBe(false);
  for (const [name, input] of [
    [`${prefix}read`, { message_id: messageId }],
    [`${prefix}send`, SEND],
  ] as const) {
    const out = await invoke(ctx, name, input);
    if (out.type !== "result") throw new Error(`expected a refusal, got ${out.type}`);
    expect(out.output).toMatchObject({ isError: true, data: { refusal: "noAccess" } });
    expect(out.output.content).not.toContain("Pode mandar o orçamento?");
  }
  expect(email.sent).toEqual([]);
});

test("sending without asking: only to allowed recipients, and only up to the day's limit", async () => {
  const { deps, email } = await setupPaths({});
  const box = await agentMailbox(deps);
  const { readTool } = await deliver(box.address, box.routine?.id ?? "");
  const prefix = prefixOf(readTool);
  await giveMail(m, box.accountId, "read_write", {
    allowedRecipients: ["@acme.com"],
    sendWithoutAsking: true,
    dailySendCap: 1,
  });
  const ctx = await runContext(m.f);
  const outside = await invoke(ctx, `${prefix}send`, { ...SEND, to: ["x@other.com"] });
  if (outside.type !== "result") throw new Error(`expected a refusal, got ${outside.type}`);
  expect(outside.output.isError).toBe(true);
  expect(outside.output.content).toContain("not an allowed recipient");
  expect(email.sent).toEqual([]);

  const first = await invoke(ctx, `${prefix}send`, SEND);
  if (first.type !== "result") throw new Error(`expected a result, got ${first.type}`);
  expect(first.output.isError).toBeFalsy();
  expect(email.sent).toHaveLength(1);
  expect(email.sent[0]).toMatchObject({ to: ["cliente@acme.com"], subject: "Orçamento" });
  expect(email.sent[0]?.from).toContain(`<${box.address}>`);

  const second = await invoke(ctx, `${prefix}send`, SEND);
  if (second.type !== "result") throw new Error(`expected a refusal, got ${second.type}`);
  expect(second.output.isError).toBe(true);
  expect(second.output.content).toContain("limit of 1 emails a day");
  expect(email.sent).toHaveLength(1);
});

test("the run a routine's report woke asks before a send from the agent's mailbox, whatever it allows", async () => {
  const { deps, email } = await setupPaths({});
  const box = await agentMailbox(deps);
  const { readTool } = await deliver(box.address, box.routine?.id ?? "");
  const prefix = prefixOf(readTool);
  await giveMail(m, box.accountId, "read_write", { allowedRecipients: ["@acme.com"], sendWithoutAsking: true });
  const ctx = await reportRun();
  const tool = (await m.tools.list(ctx)).find((t) => t.name === `${prefix}send`);
  expect(tool && isSensitive(tool)).toBe(true);
  const asked = await invoke(ctx, `${prefix}send`, { ...SEND, why: WHY });
  expect(asked.type).toBe("approval");
  expect(email.sent).toEqual([]);
});
