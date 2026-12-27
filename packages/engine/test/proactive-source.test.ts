import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import type { ProactiveSource } from "@dougbot/ui/proactivity";
import { createBoard, createCard, rondaChanges } from "../src";
import { claimReply } from "../src/mail/reply-claim";
import { currentSources, sourceStamp } from "../src/proactive-source";
import { connectorSignals, noteGitHubPull } from "../src/ronda-connectors";
import { grantScopes } from "../src/tools/scopes";
import { addMember, type Fixture, setup } from "./fixtures";
import { giveMail, imapAccount, type MailFixture, mailSetup, runContext } from "./mail-fixtures";
import { minutesFromNow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

async function scan(allowedSources: ProactiveSource[], mail?: MailFixture) {
  const { signals = [] } = await rondaChanges(f.db, {
    orgId: f.org.id,
    agentId: f.agent.id,
    personId: f.owner.id,
    since: minutesFromNow(-60),
    now: minutesFromNow(1),
    allowedSources,
    mail: mail?.deps,
  });
  const items = signals.map((s) => {
    if (!s.sourceRef) throw Error(`Missing reference for ${s.source}`);
    return { id: s.key, agentId: f.agent.id, sourceRef: JSON.parse(JSON.stringify(s.sourceRef)) as typeof s.sourceRef };
  });
  const valid = (userId = f.owner.id) => f.db.transaction((tx) => currentSources(tx, f.org.id, userId, items));
  expect(await valid()).toEqual(new Set(items.map((x) => x.id)));
  return { items, valid };
}

test("a shared file must remain shared and at the same version, and legacy rows pass through", async () => {
  f = await setup();
  const orgId = f.org.id;
  await f.db.insert(schema.artifacts).values({
    orgId,
    kind: "file",
    title: "Annual plan",
    share: "everyone",
    createdByType: "person",
    createdById: f.owner.id,
    updatedByType: "person",
    updatedById: f.owner.id,
  });
  const { items, valid } = await scan(["drive"]);
  expect(items).toHaveLength(1);
  const old = { id: "old", agentId: f.agent.id };
  expect(await currentSources(f.db, orgId, "outsider", [...items, old])).toEqual(new Set(["old"]));
  await f.db.update(schema.artifacts).set({ share: "people" });
  expect((await valid()).size).toBe(0);
  await f.db.update(schema.artifacts).set({ share: "everyone", currentVersion: 4 });
  expect((await valid()).size).toBe(0);
});

test("rechecks the original question, edits, deletions and each commitment separately across scans", async () => {
  f = await setup();
  const orgId = f.org.id;
  const other = await addMember(f.db, orgId, "member", "bia");
  let offset = -30;
  async function say(body: string, authorUserId = f.owner.id, threadId?: string) {
    const [row] = await f.db
      .insert(schema.messages)
      .values({
        orgId,
        channelId: f.general.id,
        authorType: "person",
        authorUserId,
        body,
        threadId,
        createdAt: minutesFromNow(offset++),
      })
      .returning();
    if (!row) throw Error("No message");
    return row.id;
  }
  const first = await say("Vou enviar a proposta");
  await say("I'll review the budget");
  const question = await say("Pode responder?", other.id);
  const removed = await say("Can you help?", other.id);
  const edited = await say("Can you confirm?", other.id);
  const { items, valid } = await scan(["channels"]);
  expect(items).toHaveLength(5);
  await say("Done", other.id);
  await say("Just looking", f.owner.id, removed);
  expect((await valid()).size).toBe(4);
  await say("Já respondi", f.owner.id, question);
  await say("Done");
  await f.db.update(schema.messages).set({ body: "Resolved" }).where(eq(schema.messages.id, edited));
  expect(await valid()).toEqual(new Set(items.filter((x) => x.sourceRef.id === first).map((x) => x.id)));
  await f.db.insert(schema.threads).values({ orgId, channelId: f.general.id, rootMessageId: first, state: "closed" });
  expect((await valid()).size).toBe(0);
  await f.db.update(schema.threads).set({ state: "open" });
  expect((await valid()).size).toBe(1);
  await f.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, first));
  expect((await valid()).size).toBe(0);
});

test("a WhatsApp handover, latest incoming message and number access are checked again even for admins", async () => {
  f = await setup();
  const orgId = f.org.id;
  const [account] = await f.db
    .insert(schema.whatsappAccounts)
    .values({
      orgId,
      label: "Support",
      people: [f.owner.id],
      status: "connected",
      instanceId: "test",
      tokenCiphertext: "c",
      wrappedDataKey: "w",
      kekId: "k",
      hookHash: "test",
      createdBy: f.owner.id,
    })
    .returning();
  if (!account) throw Error("No account");
  const message = { orgId, accountId: account.id, lastText: "Can you help?", lastAt: minutesFromNow(-40) };
  const [one, two] = await f.db
    .insert(schema.whatsappChats)
    .values([
      { ...message, jid: "1@s.whatsapp.net" },
      { ...message, jid: "2@s.whatsapp.net", needsPerson: true },
      { ...message, jid: "3@s.whatsapp.net" },
    ])
    .returning();
  if (!one || !two) throw Error("No chats");
  const { items, valid } = await scan(["whatsapp"]);
  expect(items).toHaveLength(3);
  await f.db.update(schema.whatsappChats).set({ lastFromMe: true }).where(eq(schema.whatsappChats.id, one.id));
  await f.db.update(schema.whatsappChats).set({ needsPerson: false }).where(eq(schema.whatsappChats.id, two.id));
  expect((await valid()).size).toBe(1);
  await f.db.update(schema.whatsappAccounts).set({ people: [] });
  expect((await valid()).size).toBe(0);
  expect((await scan(["whatsapp"])).items).toHaveLength(0);
});

test("board visibility, a terminal stage and completion retire cards and list bottlenecks", async () => {
  f = await setup();
  const orgId = f.org.id;
  const deps = { db: f.db, pubsub: f.pubsub };
  const actor = { type: "person" as const, userId: f.owner.id };
  const board = await createBoard(deps, actor, orgId, { name: "Sales", lists: ["Negotiating"] });
  const listId = board.lists[0]?.id ?? "";
  const first = await createCard(deps, actor, orgId, board.id, { listId, title: "First" });
  await createCard(deps, actor, orgId, board.id, { listId, title: "Second" });
  await f.db.update(schema.kanbanCards).set({ stageEnteredAt: minutesFromNow(-72 * 60) });
  const { items, valid } = await scan(["kanban"]);
  expect(items).toHaveLength(3);
  const other = await addMember(f.db, orgId, "member", "bia");
  expect((await valid(other.id)).size).toBe(3);
  await f.db.update(schema.kanbanBoards).set({ audienceMode: "owner" });
  expect((await valid(other.id)).size).toBe(0);
  await f.db.update(schema.kanbanCards).set({ done: true }).where(eq(schema.kanbanCards.id, first.id));
  expect((await valid()).size).toBe(1);
  await f.db.update(schema.kanbanLists).set({ stageKind: "won" });
  expect((await valid()).size).toBe(0);
});

test("portal posts and pending approvals clear on archive, state change, decision or loss of authority", async () => {
  f = await setup();
  const orgId = f.org.id;
  const client = "acme";
  const [post] = await f.db
    .insert(schema.portalPosts)
    .values([
      { orgId, client, status: "adjust_requested" },
      { orgId, client, status: "approved" },
    ])
    .returning();
  if (!post) throw Error("No post");
  await f.db.insert(schema.approvals).values({
    orgId,
    agentId: f.agent.id,
    channelId: f.general.id,
    threadRootId: Bun.randomUUIDv7(),
    toolUseId: "test",
    tool: "request_approval",
    scope: "test",
    params: {},
    actionHash: "test",
    title: "Release",
    createdAt: minutesFromNow(-13 * 60),
    expiresAt: minutesFromNow(120),
    ownerUserId: f.owner.id,
  });
  const { items, valid } = await scan(["portal", "approvals"]);
  expect(items).toHaveLength(3);
  await f.db.insert(schema.portalPostArchive).values({ orgId, client, postId: post.id });
  expect((await valid()).size).toBe(2);
  await f.db.update(schema.portalPosts).set({ status: "published" }).where(eq(schema.portalPosts.status, "approved"));
  expect((await valid()).size).toBe(1);
  const other = await addMember(f.db, orgId, "member", "bia");
  expect((await valid(other.id)).size).toBe(0);
  await f.db.update(schema.approvals).set({ status: "approved" });
  expect((await valid()).size).toBe(0);
});

test("mail respects the current agent grant, owner, read policy and local reply receipt without opening a provider", async () => {
  const m = await mailSetup();
  f = m.f;
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read");
  for (const id of ["one", "two"]) m.box.add({ id, subject: "Can you help?", date: minutesFromNow(-15).toISOString() });
  const { items, valid } = await scan(["mail"], m);
  expect(items).toHaveLength(2);
  const opened = m.box.state.opened.length;
  const other = await addMember(f.db, f.org.id, "member", "bia");
  expect((await valid(other.id)).size).toBe(0);
  const ctx = await runContext(f);
  const sendId = Bun.randomUUIDv7();
  await claimReply(ctx, account.id, "one", sendId);
  expect((await valid()).size).toBe(2);
  await f.db.insert(schema.mailSends).values({
    id: sendId,
    orgId: f.org.id,
    accountId: account.id,
    agentId: f.agent.id,
    runId: ctx.runId,
    kind: "reply",
    recipients: ["sender@example.com"],
  });
  expect((await valid()).size).toBe(1);
  await giveMail(m, account.id, "read", { folders: ["Other"] });
  expect((await valid()).size).toBe(0);
  await giveMail(m, account.id, "none");
  expect((await valid()).size).toBe(0);
  await giveMail(m, account.id, "read");
  await f.db.update(schema.mailAccounts).set({ status: "needs_reconnect" });
  expect((await valid()).size).toBe(0);
  expect(m.box.state.opened).toHaveLength(opened);
});

test("currentSources batches connector receipts in constant SQL, guards non-UUID replySendId, and handles UUIDv4 messages", async () => {
  const m = await mailSetup();
  f = m.f;
  const orgId = f.org.id;
  const userId = f.owner.id;
  const agentId = f.agent.id;

  // 1. Batched connector validation (15 receipts in constant SQL, not N+1).
  await f.db.insert(schema.githubAppInstallations).values({
    orgId,
    installationId: 777,
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "all",
    createdByUserId: userId,
    updatedAt: minutesFromNow(-60),
  });
  const [conn] = await f.db
    .insert(schema.connectorConnections)
    .values({
      orgId,
      connector: "github",
      authType: "github_app",
      label: "GitHub",
      toolPrefix: "github",
      serverUrl: "https://api.github.com",
      status: "active",
      createdByUserId: userId,
    })
    .returning();
  await grantScopes(f.db, orgId, agentId, [{ connectionId: conn?.id ?? null, scope: "github:pr.read" }]);
  for (let i = 1; i <= 15; i++) {
    await noteGitHubPull(f.db, {
      action: "opened",
      installation: { id: 777 },
      repository: { full_name: "acme/api" },
      pull_request: { number: i, draft: false, state: "open", body: "PR" },
      sender: { type: "User" },
    });
  }
  const sigs = await connectorSignals(f.db, {
    orgId,
    agentId,
    personId: userId,
    since: minutesFromNow(-60),
    now: minutesFromNow(5),
  });
  expect(sigs).toHaveLength(15);
  const connItems = sigs.map((s) => ({ id: s.key, agentId, sourceRef: s.sourceRef }));
  const { result: validConns, queries: connSql } = await countQueries(() =>
    currentSources(f.db, orgId, userId, connItems),
  );
  expect(validConns.size).toBe(15);
  expect(connSql).toBeLessThanOrEqual(8);

  // 2. Non-UUID malformed replySendId in agent_run_steps never throws a cast error in currentMail.
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read");
  m.box.add({ id: "safe-mail", subject: "Can you help?", date: minutesFromNow(-10).toISOString() });
  const ctx = await runContext(f);
  await claimReply(ctx, account.id, "safe-mail", "not-a-valid-uuid");
  const { items: mailItems, valid: checkMail } = await scan(["mail"], m);
  expect(mailItems).toHaveLength(1);
  expect((await checkMail()).size).toBe(1);

  // 3. Non-UUIDv7 (UUIDv4) message IDs safely fall back to unpruned lookup.
  const v4Id = crypto.randomUUID();
  const body = "Vou enviar o contrato";
  await f.db.insert(schema.messages).values({
    id: v4Id,
    orgId,
    channelId: f.general.id,
    authorType: "person",
    authorUserId: userId,
    body,
    createdAt: minutesFromNow(-5),
  });
  const msgValid = await currentSources(f.db, orgId, userId, [
    {
      id: "v4-msg",
      agentId,
      sourceRef: { kind: "message", id: v4Id, stamp: sourceStamp(f.general.id, null, userId, body) },
    },
  ]);
  expect(msgValid).toEqual(new Set(["v4-msg"]));
});
