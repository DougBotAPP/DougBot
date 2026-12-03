import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  type ApprovalEdits,
  actionHash,
  type ConnectorDeps,
  createApiKeyConnection,
  createNativeConnectorToolSource,
  createWhatsAppAccount,
  createWhatsAppToolSource,
  decideApproval,
  getApproval,
  handleWhatsAppEvent,
  isOutboundMessageTool,
  listApprovals,
  operatorAudit,
  type ToolContext,
  type ToolGateway,
  updateMailAccount,
  updateWhatsAppAccount,
  type WhatsAppAgentDeps,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup, runContext } from "./mail-fixtures";

/** An approver's edits to an outbound message (docs/adr/doug-0131-editable-approval-drafts.md). */

let m: MailFixture | undefined;
let f: Fixture | undefined;
afterEach(async () => {
  await m?.f.close();
  await f?.close();
  m = undefined;
  f = undefined;
});

const WHY = "The customer is waiting for this answer, so sending it closes their question.";
let calls = 0;

async function ask(tools: ToolGateway, ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const r = await tools.invoke(ctx, { toolUseId: `tu_${++calls}`, name, input: { ...input, why: WHY } });
  if (r.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(r)}`);
  return r.approval;
}

const deps = (fx: Fixture) => ({ db: fx.db, pubsub: fx.pubsub });
const row = async (fx: Fixture, id: string) => {
  const [a] = await fx.db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
  if (!a) throw new Error("no approval");
  return a;
};
const view = (fx: Fixture, id: string) => getApproval(fx.db, fx.owner.id, fx.org.id, id);
const approve = (fx: Fixture, id: string, edits: unknown) =>
  decideApproval(deps(fx), fx.owner.id, fx.org.id, id, { decision: "approve", edits: edits as ApprovalEdits });

/** Refused with `code`, and the request still waits exactly as it was asked. */
async function refusedEdit(fx: Fixture, id: string, edits: unknown, code: string) {
  const before = await row(fx, id);
  await expect(approve(fx, id, edits)).rejects.toMatchObject({ code });
  expect(await row(fx, id)).toEqual(before);
}

async function mail() {
  m = await mailSetup();
  const account = await imapAccount(m);
  await updateMailAccount(m.deps, m.f.owner.id, m.f.org.id, account.id, { aliases: ["hello@example.com"] });
  await giveMail(m, account.id, "read_write", { allowedRecipients: ["@acme.com", "@client.com"] }, true);
  return { box: m.box, tools: m.tools, fx: m.f, account, ctx: await runContext(m.f) };
}

describe("a mailbox's emails", () => {
  test("subject, text, Bcc and From are edited, hashed again and sent as edited", async () => {
    const { box, tools, fx, ctx } = await mail();
    const asked = await ask(tools, ctx, "mail_support_send", {
      to: ["ana@acme.com"],
      subject: "Hi",
      body: "Hello there",
    });
    expect((await view(fx, asked.id)).editableDraft).toEqual({
      subject: { value: "Hi", maxLength: 500, required: true },
      body: { value: "Hello there", maxLength: 100_000, required: true },
      bcc: { value: [], max: 50 },
      from: { value: "support@example.com", options: ["support@example.com", "hello@example.com"] },
    });

    const long = `Dear Ana,\r\n${"A line of the longer answer. ".repeat(80)}`;
    const text = long.replace("\r\n", "\n");
    const decided = await approve(fx, asked.id, {
      subject: "Your order",
      body: long,
      bcc: ["Boss@Acme.com", "boss@acme.com"],
      from: "hello@example.com",
    });
    expect(decided.status).toBe("approved");
    expect(decided.title).toBe('Send email to ana@acme.com, boss@acme.com: "Your order"');
    expect(decided.email).toMatchObject({
      from: "hello@example.com",
      to: ["ana@acme.com"],
      bcc: ["boss@acme.com"],
      subject: "Your order",
    });
    expect(decided.editableDraft).toBeNull();

    const stored = await row(fx, asked.id);
    expect(stored.params).toEqual({
      to: ["ana@acme.com"],
      subject: "Your order",
      body: text,
      bcc: ["boss@acme.com"],
      from: "hello@example.com",
    });
    expect(stored.actionHash).not.toBe(asked.actionHash);
    expect(stored.actionHash).toBe(
      actionHash({ tool: stored.tool, scope: stored.scope, connectionId: stored.connectionId, params: stored.params }),
    );

    // The audit says which fields the approver changed, never what they now say.
    const [audit] = await fx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "approval.approved"));
    expect(audit?.details.edited).toEqual(["from", "subject", "body", "bcc"]);
    expect(JSON.stringify(audit?.details)).not.toContain("A line of the longer answer");
    // Nor does the Operator API's reading of the log carry a word of the message.
    const operator = JSON.stringify(await operatorAudit(fx.db, fx.org.id, { limit: 100 }));
    expect(operator).toContain("approval.approved");
    for (const words of ["Your order", "A line of the longer answer", "boss@acme.com"]) {
      expect(operator).not.toContain(words);
    }

    const out = await tools.executeApproved(ctx, stored);
    expect(out.isError).toBeUndefined();
    expect(box.state.sent).toEqual([
      { from: "hello@example.com", to: ["ana@acme.com"], cc: [], bcc: ["boss@acme.com"], subject: "Your order", text },
    ]);
    // The agent reads what really went out, also when the same result is read again.
    expect(out.content).toContain("edited it first (from, subject, body, bcc)");
    expect(out.content).toContain("Subject: Your order");
    expect(out.content).toContain("Dear Ana,");
    expect((await tools.executeApproved(ctx, await row(fx, asked.id))).content).toContain("edited it first");
    expect(box.state.sent).toHaveLength(1);
  });

  test("a reply keeps its thread's subject; its text is edited and answers the same message", async () => {
    const { box, tools, fx, ctx } = await mail();
    box.add({
      id: "t1",
      from: { address: "ana@client.com" },
      to: [{ address: "support@example.com" }],
      subject: "Help",
      date: new Date().toISOString(),
    });
    const asked = await ask(tools, ctx, "mail_support_reply", { message_id: "t1", body: "On it" });
    expect((await view(fx, asked.id)).editableDraft?.subject).toBeNull();
    await refusedEdit(fx, asked.id, { subject: "Another thread" }, "approval.field_not_editable");
    const decided = await approve(fx, asked.id, { body: "On it, you'll have it today." });
    expect(decided.email).toMatchObject({
      to: ["ana@client.com"],
      subject: "Re: Help",
      body: "On it, you'll have it today.",
      original: { subject: "Help", from: "ana@client.com" },
    });
    await tools.executeApproved(ctx, await row(fx, asked.id));
    expect(box.state.sent).toMatchObject([
      { to: ["ana@client.com"], subject: "Re: Help", text: "On it, you'll have it today.", inReplyTo: "t1" },
    ]);
  });

  test("recipients, the call itself and values the mailbox refuses are never edited", async () => {
    const { box, tools, fx, ctx } = await mail();
    const asked = await ask(tools, ctx, "mail_support_send", { to: ["ana@acme.com"], subject: "Hi", body: "Hello" });
    for (const key of ["to", "cc", "tool", "scope", "connectionId", "accountId", "message_id", "in_reply_to"]) {
      await refusedEdit(fx, asked.id, { [key]: "eve@evil.com" }, "approval.field_not_editable");
    }
    await refusedEdit(fx, asked.id, { body: "x", to: ["eve@evil.com"] }, "approval.field_not_editable");
    await refusedEdit(fx, asked.id, { bcc: ["not an address"] }, "approval.bcc_invalid");
    await refusedEdit(fx, asked.id, { bcc: ["eve@evil.com"] }, "approval.recipient_not_allowed");
    await refusedEdit(fx, asked.id, { from: "ceo@acme.com" }, "approval.from_not_allowed");
    await refusedEdit(fx, asked.id, { body: "   " }, "approval.body_required");
    await refusedEdit(fx, asked.id, { subject: "" }, "approval.subject_required");
    await refusedEdit(fx, asked.id, { subject: "Hi\nBcc: eve@evil.com" }, "approval.subject_one_line");
    await refusedEdit(fx, asked.id, { subject: "x".repeat(501) }, "approval.text_too_long");
    await expect(
      decideApproval(deps(fx), fx.owner.id, fx.org.id, asked.id, { decision: "refuse", edits: { body: "No" } }),
    ).rejects.toMatchObject({ code: "approval.edits_on_refuse" });
    expect((await row(fx, asked.id)).status).toBe("pending");

    // Nothing changed is a plain approval: the same hash, and nothing said about an edit.
    await approve(fx, asked.id, { body: "Hello", subject: "Hi", bcc: [] });
    const stored = await row(fx, asked.id);
    expect(stored.actionHash).toBe(asked.actionHash);
    const out = await tools.executeApproved(ctx, stored);
    expect(out.content).not.toContain("edited it first");
    expect(box.state.sent).toMatchObject([{ to: ["ana@acme.com"], text: "Hello" }]);
  });

  test("a pinned From offers no choice, and only who may decide is told what can be edited", async () => {
    const { tools, fx, ctx, account } = await mail();
    await giveMail(m as MailFixture, account.id, "read_write", { fromAddress: "hello@example.com" });
    const asked = await ask(tools, ctx, "mail_support_send", { to: ["ana@acme.com"], subject: "Hi", body: "Hello" });
    expect((await view(fx, asked.id)).editableDraft?.from).toBeNull();
    const caio = await addMember(fx.db, fx.org.id, "member", "Caio");
    await fx.db.insert(schema.channelMembers).values({ orgId: fx.org.id, channelId: fx.general.id, userId: caio.id });
    const theirs = (await listApprovals(fx.db, caio.id, fx.org.id)).find((a) => a.id === asked.id);
    expect(theirs).toMatchObject({ canDecide: false, editableDraft: null });
    await expect(
      decideApproval(deps(fx), caio.id, fx.org.id, asked.id, { decision: "approve", edits: { body: "Mine" } }),
    ).rejects.toThrow("can decide this");
  });

  test("an action that writes no message has nothing to edit", async () => {
    const { box, tools, fx, ctx } = await mail();
    box.add({ id: "t1", from: { address: "ana@client.com" }, date: new Date().toISOString() });
    const trash = await ask(tools, ctx, "mail_support_trash", { message_id: "t1" });
    expect((await view(fx, trash.id)).editableDraft).toBeNull();
    await refusedEdit(fx, trash.id, { body: "x" }, "approval.not_editable");
    // A command, whatever its values are called.
    const [command] = await fx.db
      .insert(schema.approvals)
      .values({
        ...trash,
        id: crypto.randomUUID(),
        toolUseId: "tu_code",
        tool: "run_code",
        scope: "sandbox:run",
        connectionId: null,
        params: { code: "rm -rf /", body: "x", text: "y" },
      })
      .returning();
    expect((await view(fx, command?.id ?? "")).editableDraft).toBeNull();
    await refusedEdit(fx, command?.id ?? "", { body: "echo" }, "approval.not_editable");
  });
});

test("a WhatsApp message's text is edited and sent so; who it goes to never changes", async () => {
  const gateway = createFakeWhatsAppGateway();
  let wa: WhatsAppAgentDeps | undefined;
  f = await setup({
    toolSources: [{ name: "whatsapp", tools: async (ctx) => createWhatsAppToolSource(wa ?? null).tools(ctx) }],
  });
  const fx = f;
  wa = {
    db: fx.db,
    gateway,
    keyWrappers: [fx.keyWrapper],
    pubsub: fx.pubsub,
    hookBase: "http://agentes:3000",
    models: fx.gateway,
    machines: null,
    context: fx.context,
    sleep: async () => {},
  };
  const account = await createWhatsAppAccount(wa, fx.owner.id, fx.org.id, { label: "Comercial" });
  const secret = gateway.last("connect")?.webhookUrl.split("/").at(-1) as string;
  await handleWhatsAppEvent(wa, secret, {
    event: "Connected",
    data: { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "Ana" },
    instanceId: "instance-1",
  });
  await updateWhatsAppAccount(wa, fx.owner.id, fx.org.id, account.id, { agentId: fx.agent.id });
  await handleWhatsAppEvent(wa, secret, {
    event: "Message",
    data: {
      Info: {
        Chat: "5511999990000@s.whatsapp.net",
        Sender: "5511999990000@s.whatsapp.net",
        IsFromMe: false,
        ID: "IN1",
        PushName: "Bia",
        Timestamp: new Date().toISOString(),
      },
      Message: { conversation: "pode me mandar o link?" },
    },
    instanceId: "instance-1",
  });
  const [chat] = await fx.db.select().from(schema.whatsappChats);
  const ctx = await runContext(fx);
  const tools = fx.tools as ToolGateway;
  const asked = await ask(tools, ctx, "whatsapp_send", { conversation: chat?.id, text: "Segue o link" });
  expect((await view(fx, asked.id)).editableDraft).toEqual({
    subject: null,
    body: { value: "Segue o link", maxLength: 4096, required: true },
    bcc: null,
    from: null,
  });
  for (const key of ["conversation", "phone", "number", "file", "subject", "bcc"]) {
    await refusedEdit(fx, asked.id, { [key]: "x" }, "approval.field_not_editable");
  }
  await refusedEdit(fx, asked.id, { body: "x".repeat(4097) }, "approval.text_too_long");
  const decided = await approve(fx, asked.id, { body: "Oi Bia, segue o link: https://x.y" });
  expect(decided.detail).toBe("Oi Bia, segue o link: https://x.y");
  const out = await tools.executeApproved(ctx, await row(fx, asked.id));
  expect(out.isError).toBeFalsy();
  expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual([
    "Oi Bia, segue o link: https://x.y",
  ]);
});

test("a connected app's message is edited by its text alone, within the app's own limits", async () => {
  const sent: Record<string, unknown>[] = [];
  const http = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").at(-1);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "getMe") return Response.json({ ok: true, result: { id: 9, is_bot: true, username: "acme_bot" } });
    if (method === "sendMessage") {
      sent.push(body);
      return Response.json({ ok: true, result: { message_id: 7, chat: { id: body.chat_id }, date: 1 } });
    }
    return Response.json({ ok: true, result: true });
  }) as typeof fetch;
  const connectorDeps = (): ConnectorDeps => ({
    db: (f as Fixture).db,
    keyWrappers: [(f as Fixture).keyWrapper],
    publicUrl: "https://chat.example.com",
    http,
    resolveHost: async () => ["93.184.216.34"],
  });
  f = await setup({
    toolSources: [{ name: "native", tools: (ctx) => createNativeConnectorToolSource(connectorDeps()).tools(ctx) }],
  });
  const fx = f;
  await createApiKeyConnection(connectorDeps(), fx.owner.id, fx.org.id, {
    connector: "telegram",
    apiKey: "123456:fake-fixture-bot-token",
  });
  await fx.db.update(schema.agents).set({ approvalsLevel: "always" }).where(eq(schema.agents.id, fx.agent.id));
  const ctx = await runContext(fx);
  const tools = fx.tools as ToolGateway;
  const asked = await ask(tools, ctx, "telegram_send_message", { chat_id: "5150", text: "Abrimos às 9h." });
  expect((await view(fx, asked.id)).editableDraft).toEqual({
    subject: null,
    body: { value: "Abrimos às 9h.", maxLength: 4096, required: true },
    bcc: null,
    from: null,
  });
  await refusedEdit(fx, asked.id, { chat_id: "666" }, "approval.field_not_editable");
  await refusedEdit(fx, asked.id, { text: "oi" }, "approval.field_not_editable");
  await refusedEdit(fx, asked.id, { body: "x".repeat(4097) }, "approval.text_too_long");
  const decided = await approve(fx, asked.id, { body: "Abrimos às 10h." });
  expect(decided.params).toEqual({ chat_id: "5150", text: "Abrimos às 10h." });
  expect(decided.detail).toContain("text=Abrimos às 10h.");
  await tools.executeApproved(ctx, await row(fx, asked.id));
  expect(sent).toEqual([{ chat_id: "5150", text: "Abrimos às 10h." }]);

  const remove = await ask(tools, ctx, "telegram_delete_message", { chat_id: "5150", message_id: 7 });
  expect((await view(fx, remove.id)).editableDraft).toBeNull();
});

test("only calls that say words to someone count as messages", () => {
  for (const name of [
    "send_message",
    "gmail_send",
    "gmail_reply",
    "gmail_forward",
    "gmail_create_draft",
    "create_post",
    "reply",
    "SLACK_SEND_MESSAGE",
    "SLACK_CHAT_POST_MESSAGE",
    "GMAIL_CREATE_EMAIL_DRAFT",
    "LINKEDIN_CREATE_LINKED_IN_POST",
  ]) {
    expect({ name, message: isOutboundMessageTool(name) }).toEqual({ name, message: true });
  }
  for (const name of [
    "delete_post",
    "delete_message",
    "get_post",
    "list_posts",
    "edit_message",
    "pin_message",
    "merge_pull_request",
    "create_pull_request",
    "deploy",
    "run_code",
    "run_as_admin",
    "send_invoice",
    "send_money",
    "send_payment",
    "create_ad",
    "send_request",
    "COMPOSIO_PROXY_EXECUTE",
    "COMPOSIO_REMOTE_BASH_TOOL",
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "drive_share_file",
    "ban_member",
    "update_post",
    "calendar_create_event",
    "add_reply_to_pull_request_comment",
  ]) {
    expect({ name, message: isOutboundMessageTool(name) }).toEqual({ name, message: false });
  }
});
