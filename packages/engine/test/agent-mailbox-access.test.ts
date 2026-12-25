import { afterEach, expect, test } from "bun:test";
import { AGENT_MAIL_HEADERS, createFakeEmailSender, createMemoryBlobStore, signAgentMail } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createAgent,
  createAgentMailAdapter,
  createAgentMailbox,
  isSensitive,
  NEW_AGENT_DEFAULTS,
  receiveAgentMail,
  type ToolContext,
} from "../src";
import { giveMail, type MailFixture, mailSetup, runContext } from "./mail-fixtures";

// Who may use which mailbox, on a server with Composio and IMAP off: an agent's own mailbox
// (docs/adr/doug-0134-agent-mailbox.md) beside a Gmail connected through Google's own sign-in, each on its own path.
// Both have mail tools there; each mailbox's grants, turned-off actions and asking before a send hold on their own,
// for what the agent is offered and for a call it makes by name all the same, and nothing goes out unless allowed.

const SECRET = "k".repeat(40);
const DOMAIN = "agents.example.com";
const WHY = "The customer asked for the quote twice; this sends it once, to the address they wrote from.";
const SEND = { to: ["cliente@acme.com"], subject: "Orçamento", body: "Segue o orçamento." };

let m: MailFixture;
afterEach(async () => {
  await m?.f.close();
  m = undefined as never;
});

/** Composio and IMAP off; the agent mailboxes' path and Google's own, each sending into a list of its own. */
async function setupPaths() {
  m = await mailSetup({ composio: false, imap: false });
  const email = createFakeEmailSender();
  m.mail.agentMail = createAgentMailAdapter({
    db: m.f.db,
    blobs: createMemoryBlobStore(),
    email,
    domain: DOMAIN,
    secret: SECRET,
  });
  m.mail.google = {
    connector: m.box.connector,
    poller: m.poller.poller,
    watch: async () => ({ historyId: "1", expiration: new Date(Date.now() + 86_400_000) }),
  };
  const deps = { ...m.deps, routines: { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail } };
  /** What left through the agent's own mailbox, and through the Gmail. */
  const sent = () => ({ agentMailbox: email.sent.length, gmail: m.box.state.sent.length });
  return { email, deps, sent };
}

/** A Gmail on Google's own path, active, connected by the owner; no agent has it until `giveMail`. */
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
  return row;
}

async function agentMailbox(deps: Awaited<ReturnType<typeof setupPaths>>["deps"], local = "doug") {
  const view = await createAgentMailbox(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, { local });
  if (!view.mailbox) throw new Error("no agent mailbox");
  return view.mailbox;
}

const enc = (s: string) => new TextEncoder().encode(s);

/** A message to the agent's address, as the Email Worker posts it; returns the read tool the routine's news names. */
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
  return { messageId: got.messageId, prefix: readTool.slice(0, -"read".length) };
}

const names = async (ctx: ToolContext) =>
  (await m.tools.list(ctx)).map((t) => t.name).filter((n) => n.startsWith("mail_"));
const invoke = (ctx: ToolContext, name: string, input: Record<string, unknown>) =>
  m.tools.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });

/** Refused for the agent's access: the tool exists, this agent may not use it. */
const NO_ACCESS = { refusal: "noAccess" };
/** Not a tool of this run at all: the mailbox isn't usable, or the action is off. */
const UNKNOWN = { code: "tool.unknown" };

/** A call by name that must not run: refused as `why`, never an approval, and none of `secret` in what it says. */
async function refused(
  ctx: ToolContext,
  name: string,
  input: Record<string, unknown>,
  why: typeof NO_ACCESS | typeof UNKNOWN,
  secret?: string,
) {
  const out = await invoke(ctx, name, input);
  if (out.type !== "result") throw new Error(`expected a refusal for ${name}, got ${out.type}`);
  expect(out.output.isError).toBe(true);
  expect(out.output.data).toMatchObject(why);
  if (secret) expect(out.output.content).not.toContain(secret);
}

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

test("access to the agent's own mailbox gives none to a Gmail beside it, which follows its own grant", async () => {
  const { deps, sent } = await setupPaths();
  const gmail = await googleMailbox();
  const box = await agentMailbox(deps);
  const { prefix } = await deliver(box.address, box.routine?.id ?? "");
  const ctx = await runContext(m.f);

  // Not given: the Gmail has no tools, and a call by name neither reads nor sends.
  const own = await names(ctx);
  expect(own).toContain(`${prefix}send`);
  expect(own.some((n) => n.startsWith("mail_team_"))).toBe(false);
  await refused(ctx, "mail_team_search", {}, NO_ACCESS);
  await refused(ctx, "mail_team_send", SEND, NO_ACCESS);

  // Reading only: the Gmail's read tools, no send, and a send by name is refused.
  await giveMail(m, gmail.id, "read");
  const reading = await names(ctx);
  expect(reading).toContain("mail_team_read");
  expect(reading).not.toContain("mail_team_send");
  await refused(ctx, "mail_team_send", SEND, NO_ACCESS);

  // Reading and writing: its send is offered, and asks a person.
  await giveMail(m, gmail.id, "read_write");
  const gmailSend = (await m.tools.list(ctx)).find((t) => t.name === "mail_team_send");
  expect(gmailSend && isSensitive(gmailSend)).toBe(true);
  const asked = await invoke(ctx, "mail_team_send", { ...SEND, why: WHY });
  expect(asked.type).toBe("approval");

  // The agent's own mailbox kept its tools all along.
  expect((await names(ctx)).filter((n) => n.startsWith(prefix))).toEqual(own.filter((n) => n.startsWith(prefix)));
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });
});

test("each mailbox's tools go with its own path: turning one path off leaves the other mailbox its tools", async () => {
  const { deps, sent } = await setupPaths();
  const gmail = await googleMailbox();
  await giveMail(m, gmail.id, "read_write");
  const box = await agentMailbox(deps);
  const { prefix } = await deliver(box.address, box.routine?.id ?? "");
  const ctx = await runContext(m.f);
  const both = await names(ctx);
  expect(both).toContain(`${prefix}send`);
  expect(both).toContain("mail_team_send");

  // Agent mailboxes off on the server: only the Gmail's tools, and the agent mailbox's send by name does nothing.
  const agentMail = m.mail.agentMail;
  m.mail.agentMail = null;
  const withoutAgentMail = await names(ctx);
  expect(withoutAgentMail.some((n) => n.startsWith(prefix))).toBe(false);
  expect(withoutAgentMail).toContain("mail_team_send");
  await refused(ctx, `${prefix}send`, { ...SEND, why: WHY }, UNKNOWN);

  // Google's own path off instead: only the agent mailbox's tools.
  m.mail.agentMail = agentMail;
  m.mail.google = null;
  const withoutGoogle = await names(ctx);
  expect(withoutGoogle).toContain(`${prefix}send`);
  expect(withoutGoogle.some((n) => n.startsWith("mail_team_"))).toBe(false);
  await refused(ctx, "mail_team_send", { ...SEND, why: WHY }, UNKNOWN);
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });
});

test("an agent mailbox that is not active, or was taken away, has no tools, and a send by name doesn't go out", async () => {
  const { deps, sent } = await setupPaths();
  const box = await agentMailbox(deps);
  const { prefix } = await deliver(box.address, box.routine?.id ?? "");
  await giveMail(m, box.accountId, "read_write", { sendWithoutAsking: true, allowedRecipients: ["@acme.com"] });
  const ctx = await runContext(m.f);
  expect(await names(ctx)).toContain(`${prefix}send`);

  await m.f.db
    .update(schema.mailAccounts)
    .set({ status: "needs_reconnect" })
    .where(eq(schema.mailAccounts.id, box.accountId));
  expect(await names(ctx)).toEqual([]);
  await refused(ctx, `${prefix}send`, SEND, UNKNOWN);

  await m.f.db
    .update(schema.mailAccounts)
    .set({ status: "active", revokedAt: new Date() })
    .where(eq(schema.mailAccounts.id, box.accountId));
  expect(await names(ctx)).toEqual([]);
  await refused(ctx, `${prefix}send`, SEND, UNKNOWN);
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });
});

test("an action turned off for the agent's mailbox is neither offered nor run by name", async () => {
  const { deps, sent } = await setupPaths();
  const box = await agentMailbox(deps);
  const { prefix } = await deliver(box.address, box.routine?.id ?? "");
  await giveMail(m, box.accountId, "read_write", { sendWithoutAsking: true, allowedRecipients: ["@acme.com"] });
  await m.f.db
    .update(schema.mailAccounts)
    .set({ offActions: ["send"] })
    .where(eq(schema.mailAccounts.id, box.accountId));
  const ctx = await runContext(m.f);
  const listed = await names(ctx);
  expect(listed).toContain(`${prefix}search`);
  expect(listed).not.toContain(`${prefix}send`);
  await refused(ctx, `${prefix}send`, SEND, UNKNOWN);
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });
});

test("reading only, the agent has no send tool, and a send by name is refused without going out", async () => {
  const { deps, sent } = await setupPaths();
  const box = await agentMailbox(deps);
  const { prefix } = await deliver(box.address, box.routine?.id ?? "");
  await giveMail(m, box.accountId, "read");
  const ctx = await runContext(m.f);
  const listed = await names(ctx);
  expect(listed).toContain(`${prefix}read`);
  expect(listed).not.toContain(`${prefix}send`);
  await refused(ctx, `${prefix}send`, SEND, NO_ACCESS);
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });
});

test("a mailbox that asks before sending keeps its send tool; the send waits for a person, then goes once", async () => {
  const { deps, email, sent } = await setupPaths();
  const box = await agentMailbox(deps);
  const { prefix } = await deliver(box.address, box.routine?.id ?? "");
  // The agent's own mailbox starts asking before every send.
  const ctx = await runContext(m.f);
  const tool = (await m.tools.list(ctx)).find((t) => t.name === `${prefix}send`);
  expect(tool && isSensitive(tool)).toBe(true);
  const asked = await invoke(ctx, `${prefix}send`, { ...SEND, why: WHY });
  if (asked.type !== "approval") throw new Error(`expected an approval, got ${asked.type}`);
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });

  const out = await m.tools.executeApproved(ctx, { ...asked.approval, status: "approved" });
  expect(out.isError).toBeFalsy();
  expect(sent()).toEqual({ agentMailbox: 1, gmail: 0 });
  expect(email.sent[0]).toMatchObject({ to: ["cliente@acme.com"], subject: "Orçamento" });
  expect(email.sent[0]?.from).toContain(`<${box.address}>`);
});

test("another agent, with no access to the mailbox, neither sees its tools nor can call them", async () => {
  const { deps, sent } = await setupPaths();
  const box = await agentMailbox(deps);
  const { prefix, messageId } = await deliver(box.address, box.routine?.id ?? "");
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
    [`${prefix}search`, {}],
    [`${prefix}send`, SEND],
  ] as const) {
    await refused(ctx, name, input, NO_ACCESS, "Pode mandar o orçamento?");
  }
  expect(sent()).toEqual({ agentMailbox: 0, gmail: 0 });
});
