import { afterEach, expect, test } from "bun:test";
import { userTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  consolidateItem,
  createAgent,
  currentSessionTitle,
  DM_SURFACES,
  dmTabs,
  ForbiddenError,
  isPersonAgentDmKey,
  listDms,
  type NewContextItem,
  openDm,
  openPersonAgentDm,
  panelSessions,
  postPersonMessage,
  renameSession,
  retrieveForRun,
  setWorkspaceBusyMessageMode,
  startSession,
} from "../src";
import { findCandidates } from "../src/context/judgments";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  const open = fixture;
  fixture = undefined;
  await open?.close();
});

async function workspace() {
  fixture = await setup();
  return fixture;
}

const surfaces = [undefined, ...DM_SURFACES] as const;

test("afb5fd2aa7 b5200e6d0b b3776ee383: reusing tab ids across people, agents and surfaces preserves each directory", async () => {
  const { db, org, owner, agent, pubsub } = await workspace();
  const member = await addMember(db, org.id, "member");
  const qa = await createAgent(db, owner.id, org.id, { name: "QA", handle: "qa" }, { model: agent.model });
  const shared = await openDm(db, owner.id, org.id, { userId: member.id });
  const usedId = crypto.randomUUID();
  const emptyId = crypto.randomUUID();
  const groups = [];
  for (const [person, other] of [
    [owner, member],
    [member, owner],
  ] as const) {
    for (const surface of surfaces) {
      const human = await openDm(db, person.id, org.id, { userId: other.id }, { surface });
      expect(human.id).toBe(shared.id);
      for (const { id: agentId, handle } of [agent, qa]) {
        const open = (tabId?: string) => openDm(db, person.id, org.id, { agentId }, { surface, tabId });
        const base = await open();
        const used = await open(usedId);
        const empty = await open(emptyId);
        const label = `${person.name} ${handle} ${surface ?? "web"}`;
        const name = `Projeto ${label}`;
        const title = `Pedido ${label}`;
        await renameSession(db, person.id, org.id, used.id, null, name);
        await postPersonMessage({ db, pubsub }, person.id, org.id, used.id, { body: title });
        groups.push({ person, other, agentId, surface, open, base, used, empty, name, title });
      }
    }
  }
  const ids = groups.flatMap(({ base, used, empty }) => [base.id, used.id, empty.id]);
  expect(new Set(ids).size).toBe(ids.length);

  // Read only after every competing address exists. Even the workspace owner cannot rename a member's tab.
  for (const { person, other, agentId, surface, open, base, used, empty, name, title } of groups) {
    expect((await open(usedId)).id).toBe(used.id);
    expect(isPersonAgentDmKey(used.dmKey, person.id, agentId)).toBe(true);
    expect(isPersonAgentDmKey(used.dmKey, other.id, agentId)).toBe(false);
    await expect(renameSession(db, other.id, org.id, used.id, null, "Outro")).rejects.toBeInstanceOf(ForbiddenError);
    const tabs = await dmTabs(db, person.id, org.id, agentId, surface);
    expect(tabs.map((t) => t.id).sort()).toEqual([base.id, used.id, empty.id].sort());
    for (const tab of tabs) {
      const active = tab.id === used.id;
      expect(tab.lastAt !== null).toBe(active);
      expect([tab.name, tab.title, tab.used]).toEqual(active ? [name, title, true] : [null, null, false]);
    }
    if (!surface) expect((await openPersonAgentDm(db, org.id, person.id, agentId)).id).toBe(base.id);
  }
  for (const person of [owner, member]) {
    for (const surface of surfaces) {
      const listed = await listDms(db, person.id, org.id, undefined, surface);
      const bases = groups.filter((g) => g.person === person && g.surface === surface).map((g) => g.base.id);
      expect(listed.map((d) => d.channelId).sort()).toEqual([shared.id, ...bases].sort());
      expect(listed.every((d) => d.lastMessage === null)).toBe(true);
      for (const { base, used, empty, title } of groups) {
        const row = listed.find((d) => d.channelId === base.id);
        if (!row) continue;
        if (surface) expect(row.tabs).toBeUndefined();
        else {
          expect(row.tabs?.map((t) => t.channelId).sort()).toEqual([used.id, empty.id].sort());
          expect(row.tabs?.find((t) => t.channelId === used.id)?.lastMessage?.body).toBe(title);
        }
      }
    }
  }
});

test("b5200e6d0b 6af0722f5a: interleaved follow-ups reach only their own active run and channel", async () => {
  const { db, pubsub, org, owner, agent, listen } = await workspace();
  const key = crypto.randomUUID();
  const conversations = [];
  for (const surface of surfaces) {
    for (const tabId of [undefined, key]) {
      const { id } = await openDm(db, owner.id, org.id, { agentId: agent.id }, { surface, tabId });
      const events = listen(id);
      const post = (body: string, threadId?: string, panelSession = false) =>
        postPersonMessage({ db, pubsub }, owner.id, org.id, id, {
          body,
          threadId,
          fromBrowser: surface === "chrome",
          panelSession,
        });
      // Two panel threads and the main timeline share the original Chrome channel.
      for (const panel of surface === "chrome" && !tabId ? [true, false, true] : [false]) {
        const root = await post(`Pedido ${conversations.length}`, undefined, panel);
        const threadId = panel ? root.id : undefined;
        conversations.push({ id, events, root, threadId, follow: (body: string) => post(body, threadId) });
      }
    }
  }
  const runs = schema.agentRuns;
  await db.update(runs).set({ status: "running" }).where(eq(runs.agentId, agent.id));
  const pending = new Map<string, string>();
  for (const c of [...conversations].reverse()) pending.set(c.root.id, (await c.follow("Continue")).id);
  await setWorkspaceBusyMessageMode(db, owner.id, org.id, "queue");
  const queued = new Map<string, string>();
  for (const c of conversations) queued.set(c.root.id, (await c.follow("Depois revise")).id);

  const all = await db.select().from(runs).where(eq(runs.agentId, agent.id));
  expect(all).toHaveLength(conversations.length);
  for (const { id, events, root, threadId } of conversations) {
    const run = all.find((r) => r.triggerMessageId === root.id);
    expect(run).toMatchObject({
      channelId: id,
      threadRootId: root.id,
      replyInThread: Boolean(threadId),
      pendingMessageIds: [pending.get(root.id)],
      afterMessageIds: [queued.get(root.id)],
    });
    const steers = events.filter((e) => e.type === "agent.run.steered" && e.threadId === (threadId ?? null));
    expect(steers.map((e) => [e.runId, e.messageId])).toEqual([
      [run?.id, pending.get(root.id)],
      [run?.id, queued.get(root.id)],
    ]);
    if (!threadId) {
      const expected = conversations
        .filter((c) => c.id === id)
        .flatMap((c) => [c.root.id, pending.get(c.root.id), queued.get(c.root.id)]);
      const delivered = events.filter((e) => e.type === "message.created").map((e) => e.messageId);
      expect(delivered.sort()).toEqual(expected.sort());
    }
  }
});

test("481e8bb10c b5200e6d0b: panel roots neither name nor mark the main DM tab as used", async () => {
  const { db, pubsub, org, owner, agent } = await workspace();
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id }, { surface: "chrome" });
  const root = await postPersonMessage({ db, pubsub }, owner.id, org.id, dm.id, {
    body: "Conferir a página da encomenda",
    fromBrowser: true,
    panelSession: true,
  });
  const panels = await panelSessions(db, { orgId: org.id, userId: owner.id });
  expect(panels.map((p) => p.id)).toEqual([root.id]);
  const directory = async () =>
    (await dmTabs(db, owner.id, org.id, agent.id, "chrome")).map(({ id, title, used }) => ({ id, title, used }));
  const before = await directory();
  expect(await currentSessionTitle(db, org.id, dm.id)).toBeNull();
  const main = await postPersonMessage({ db, pubsub }, owner.id, org.id, dm.id, { body: "Revisar a agenda" });
  expect(await currentSessionTitle(db, org.id, dm.id)).toBe(main.body);
  expect([before, await directory()]).toEqual([
    [{ id: dm.id, title: null, used: false }],
    [{ id: dm.id, title: main.body, used: true }],
  ]);
});

test("714dbf07f0: identical facts in separate session tabs consolidate and return only within their own tab", async () => {
  const { db, context, org, owner, agent } = await workspace();
  const facts = [];
  for (const surface of surfaces) {
    const { id: channelId } = await openDm(db, owner.id, org.id, { agentId: agent.id }, { surface });
    const next = await startSession(db, owner.id, org.id, channelId);
    if (!next?.id) throw new Error("Missing session boundary");
    for (const sessionTab of ["first", next.id]) {
      // Start at the compaction writer's output. Pin every copy so relevance cannot hide a scope error.
      const input: NewContextItem = {
        orgId: org.id,
        kind: "fact",
        scopeType: "channel",
        scopeId: `${channelId}:tab:${sessionTab}`,
        channelIds: [channelId],
        subject: "prazo da entrega",
        content: "A entrega ficou para sexta-feira.",
        createdByKind: "job",
        pinned: true,
      };
      const { action, item } = await consolidateItem(db, input);
      expect(action).toBe("created");
      facts.push({ input, item, channelId, sessionTab });
    }
  }
  for (const { input, item, channelId, sessionTab } of facts) {
    expect((await findCandidates(db, input)).map((c) => c.id)).toEqual([item.id]);
    const merged = await consolidateItem(db, input);
    expect([merged.action, merged.item.id]).toEqual(["merged", item.id]);
    const memory = await retrieveForRun(context, { orgId: org.id, agentId: agent.id, channelId, sessionTab, text: "" });
    expect(memory.itemIds).toEqual([item.id]);
  }
});

test("2bd296343e afb5fd2aa7: UUID spelling preserves one agent conversation and one opener event per address", async () => {
  const { db, owner, org, agent, pubsub } = await workspace();
  const heard: string[] = [];
  pubsub.subscribe(userTopic(org.id, owner.id), (e) => {
    if (e.type === "channels.changed") heard.push(e.type);
  });
  let expected = 0;
  for (const surface of surfaces) {
    const created = [];
    for (const tabId of [undefined, crypto.randomUUID()]) {
      const open = (orgId: string, agentId: string, tab?: string) =>
        openDm(db, owner.id, orgId, { agentId }, { surface, tabId: tab, pubsub });
      const first = await open(org.id.toUpperCase(), agent.id.toUpperCase(), tabId?.toUpperCase());
      created.push(first.id);
      for (const agentId of [agent.id, agent.id.toUpperCase()]) {
        const next = await open(org.id, agentId, tabId);
        expect(next.id).toBe(first.id);
        expect(isPersonAgentDmKey(next.dmKey, owner.id, agentId)).toBe(true);
      }
      expect(heard).toHaveLength(++expected);
    }
    const [main] = created;
    if (!main) throw Error("missing main DM");
    for (const agentId of [agent.id, agent.id.toUpperCase()])
      expect((await dmTabs(db, owner.id, org.id, agentId, surface)).map((t) => t.id).sort()).toEqual(created.sort());
    if (!surface) expect((await openPersonAgentDm(db, org.id, owner.id, agent.id.toUpperCase())).id).toBe(main);
  }
});

test("d186eca24d: deletion allows existing DM addresses without restoring membership, creating tabs or sending events", async () => {
  const { db, org, agent, owner, pubsub } = await workspace();
  const peer = await addMember(db, org.id, "member", "peer");
  const heard: string[] = [];
  pubsub.subscribe(userTopic(org.id, owner.id), (e) => heard.push(e.type));
  const addresses = [];
  for (const surface of surfaces)
    for (const tabId of [undefined, crypto.randomUUID()]) {
      const open = (tab = tabId) =>
        openDm(db, owner.id, org.id, { agentId: agent.id }, { surface, tabId: tab, pubsub });
      const dm = await open();
      addresses.push({ open, dm });
      await db.delete(schema.channelMembers).where(eq(schema.channelMembers.channelId, dm.id));
    }
  await db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 86400000) })
    .where(eq(schema.organizations.id, org.id));
  heard.length = 0;
  for (const { open, dm } of addresses) {
    expect((await open()).id).toBe(dm.id);
    await expect(open(crypto.randomUUID())).rejects.toMatchObject({ code: "org.deleting" });
    expect(
      await db.select().from(schema.channelMembers).where(eq(schema.channelMembers.channelId, dm.id)),
    ).toHaveLength(0);
  }
  await expect(openDm(db, owner.id, org.id, { userId: peer.id }, { pubsub })).rejects.toMatchObject({
    code: "org.deleting",
  });
  expect(heard).toEqual([]);
});

test("abb746ac1d: a role that manages agents can open their DMs without the right to speak", async () => {
  const { db, org, agent, owner } = await workspace();
  const manager = await addMember(db, org.id, "member", "manager");
  const peer = await addMember(db, org.id, "member", "peer");
  await everyoneWithout(db, org.id, "talk_to_agents");
  const [role] = await db
    .insert(schema.orgRoles)
    .values({ orgId: org.id, name: "manager", permissions: ["manage_agents"] })
    .returning();
  if (!role) throw Error("missing role");
  await db.insert(schema.organizationMemberRoles).values({ orgId: org.id, userId: manager.id, roleId: role.id });
  for (const surface of surfaces)
    for (const tabId of [undefined, crypto.randomUUID()]) {
      const open = (id: string) => openDm(db, id, org.id, { agentId: agent.id }, { surface, tabId });
      await expect(open(peer.id)).rejects.toBeInstanceOf(ForbiddenError);
      const dm = await open(manager.id);
      expect(isPersonAgentDmKey(dm.dmKey, manager.id, agent.id)).toBe(true);
      expect((await open(owner.id)).id).not.toBe(dm.id);
    }
});

test("an older mixed-case address remains usable without folding the person's ID", async () => {
  const { db, org, agent, owner } = await workspace();
  const other = owner.id.toUpperCase();
  await db.insert(schema.users).values({ id: other, name: "Other", email: "other@example.com" });
  await db.insert(schema.organizationMembers).values({ orgId: org.id, userId: other, role: "member" });
  for (const surface of surfaces)
    for (const tabId of [undefined, crypto.randomUUID()]) {
      const dm = await openDm(db, owner.id, org.id, { agentId: agent.id }, { surface, tabId });
      if (!dm.dmKey) throw Error("missing key");
      const agentId = agent.id.toUpperCase();
      const key = dm.dmKey.replace(agent.id, agentId);
      await db.update(schema.channels).set({ dmKey: key }).where(eq(schema.channels.id, dm.id));
      expect((await openDm(db, owner.id, org.id, { agentId }, { surface, tabId })).id).toBe(dm.id);
      if (!surface && !tabId) expect((await openPersonAgentDm(db, org.id, owner.id, agentId)).id).toBe(dm.id);
      expect((await dmTabs(db, owner.id, org.id, agent.id, surface)).some((t) => t.id === dm.id)).toBe(true);
      expect(isPersonAgentDmKey(key, owner.id, agent.id)).toBe(true);
      expect(isPersonAgentDmKey(key, other, agent.id)).toBe(false);
      const separate = await openDm(db, other, org.id, { agentId }, { surface, tabId });
      expect(separate.id).not.toBe(dm.id);
      expect((await dmTabs(db, other, org.id, agent.id, surface)).some((t) => t.id === dm.id)).toBe(false);
    }
});

test("afb5fd2aa7: old tab addresses resolve from all devices and attach to the same parent", async () => {
  const { db, org, agent, owner } = await workspace();
  const open = (tabId?: string) => openDm(db, owner.id, org.id, { agentId: agent.id }, { tabId });
  const base = await open();
  const expected = [];
  for (const uppercaseAgent of [true, false]) {
    const tabId = crypto.randomUUID();
    const tab = await open(tabId);
    if (!tab.dmKey) throw Error("missing tab");
    const address = tab.dmKey
      .replace(agent.id, uppercaseAgent ? agent.id.toUpperCase() : agent.id)
      .replace(tabId, tabId.toUpperCase());
    await db.update(schema.channels).set({ dmKey: address }).where(eq(schema.channels.id, tab.id));
    expected.push({ tabId, id: tab.id });
  }
  for (const only of [undefined, base.id]) {
    const [main] = await listDms(db, owner.id, org.id, only);
    expect(main?.tabs?.map((t) => t.channelId).sort()).toEqual(expected.map((t) => t.id).sort());
  }
  for (const { tabId, id } of expected) expect((await open(tabId)).id).toBe(id);
});

test("89d5351474: deleted tabs disappear from the directory and stay closed across UUID spellings", async () => {
  const { db, owner, org, agent } = await workspace();
  const attempts = [];
  for (const surface of surfaces) {
    const tabId = crypto.randomUUID();
    const open = (agentId: string) => openDm(db, owner.id, org.id, { agentId }, { surface, tabId });
    const tab = await open(agent.id);
    attempts.push(open);
    await db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.id, tab.id));
    expect(await dmTabs(db, owner.id, org.id, agent.id, surface)).toEqual([]);
    await expect(open(agent.id.toUpperCase())).rejects.toMatchObject({ message: "Channel not found" });
  }
  await db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 86400000) })
    .where(eq(schema.organizations.id, org.id));
  for (const open of attempts) await expect(open(agent.id)).rejects.toMatchObject({ message: "Channel not found" });
});
