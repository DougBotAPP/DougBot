import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createIssue, ensureRightHand, rondaChanges, setIssueAudience } from "../src";
import { setNoticePref } from "../src/notice-prefs";
import { addMember, type Fixture, setup } from "./fixtures";
import { giveMail, imapAccount, mailSetup } from "./mail-fixtures";
import { minutesFromNow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const query = () => ({
  orgId: f.org.id,
  personId: f.owner.id,
  agentId: f.agent.id,
  since: minutesFromNow(-60),
  now: minutesFromNow(1),
});

test("personal commitments survive chatter, respect the author, thread and watched channel, and close once", async () => {
  f = await setup();
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  const input = { ...query(), sources: { sectors: ["channels"] }, allowedSources: ["channels"] as const };
  const { orgId } = input;
  const [room] = await f.db.insert(schema.channels).values({ orgId, name: "sales", visibility: "private" }).returning();
  if (!room) throw Error("missing channel");
  const agentId = await ensureRightHand(f.db, orgId);
  if (!agentId) throw Error("missing agent");
  await f.db.insert(schema.channelMembers).values([
    { orgId, channelId: room.id, userId: f.owner.id },
    { orgId, channelId: room.id, agentId: f.agent.id },
    { orgId, channelId: room.id, agentId },
  ]);
  let offset = -40;
  const say = async (body: string, authorUserId = f.owner.id, threadId?: string) => {
    const [row] = await f.db
      .insert(schema.messages)
      .values({
        orgId,
        channelId: room.id,
        authorType: "person",
        authorUserId,
        body,
        threadId,
        createdAt: minutesFromNow(offset++),
      })
      .returning();
    if (!row) throw Error("missing message");
    return row.id;
  };
  const proposal = await say("Vou enviar a proposta amanhã");
  await say("Vou mandar o contrato", bia.id);
  await say("Já enviei a proposta", bia.id, proposal);
  await say("Não vou enviar o anexo");
  await say("Voy a entregar el informe mañana");
  await say("I'll review the budget tomorrow");
  await say("I reviewed the draft");
  await say("Obrigado!");
  const first = await rondaChanges(f.db, input);
  expect(first.signals).toHaveLength(3);
  expect(first.signals?.every((s) => s.topic === "commitments" && s.channelId === room.id)).toBe(true);
  expect(first.text).not.toContain("proposta");
  expect(JSON.stringify(first.signals)).toContain("proposta");
  const second = await rondaChanges(f.db, { ...input, agentId, sources: { sectors: ["CHAT"] } });
  expect(second.signals).toEqual(first.signals);
  for (const patch of [
    { personId: bia.id },
    { sources: { channels: [f.general.id] } },
    { sources: { sectors: ["issues"] } },
    { allowedSources: [] },
    { disabledTopics: ["commitments"] as const },
  ])
    expect((await rondaChanges(f.db, { ...input, ...patch })).signals).toBeUndefined();
  await say("Já enviei a proposta", f.owner.id, proposal);
  await say("Ya entregué el informe");
  const remaining = await rondaChanges(f.db, input);
  expect(remaining.signals).toHaveLength(1);
  expect(remaining.signals?.[0]?.text).toContain("review the budget");
  await say("Done");
  expect((await rondaChanges(f.db, input)).signals).toBeUndefined();
});

test("task keys ignore the observing agent and elapsed hours, but change with the deadline and stop at completion", async () => {
  f = await setup();
  const input = { ...query(), sources: { sectors: ["issues"] }, allowedSources: ["tasks"] as const, opening: true };
  const { orgId } = input;
  const actor = { type: "person" as const, userId: f.owner.id };
  const deps = { db: f.db, pubsub: f.pubsub };
  const other = await addMember(f.db, orgId, "member", "bia");
  const agentId = await ensureRightHand(f.db, orgId);
  if (!agentId) throw Error("missing agent");
  const task = await createIssue(deps, actor, orgId, {
    title: "Proposal",
    dueDate: minutesFromNow(-2 * 1440)
      .toISOString()
      .slice(0, 10),
    assignees: [{ type: "agent", id: f.agent.id }],
    labels: ["blocked"],
    criteria: ["Get legal review"],
  });
  await setIssueAudience(deps, actor, orgId, task.id, { mode: "people", userIds: [f.owner.id] });
  const first = await rondaChanges(f.db, input);
  expect(first.signals).toMatchObject([{ source: "tasks", topic: "deadlines", taskId: task.id, urgent: true }]);
  expect(first.signals?.[0]?.text).toContain("Get legal review");
  const second = await rondaChanges(f.db, { ...input, agentId, now: minutesFromNow(120) });
  expect(second.signals?.[0]?.key).toEqual(first.signals?.[0]?.key);
  for (const patch of [{ personId: other.id }, { disabledTopics: ["deadlines"] as const }]) {
    expect(await rondaChanges(f.db, { ...input, ...patch })).toMatchObject({ count: 0, text: "" });
  }
  await f.db
    .update(schema.issues)
    .set({
      dueDate: minutesFromNow(-3 * 1440)
        .toISOString()
        .slice(0, 10),
    })
    .where(eq(schema.issues.id, task.id));
  const changed = await rondaChanges(f.db, input);
  expect(changed.signals).toHaveLength(1);
  expect(changed.signals?.[0]?.key).not.toEqual(first.signals?.[0]?.key);
  await f.db.update(schema.issues).set({ status: "done" }).where(eq(schema.issues.id, task.id));
  expect((await rondaChanges(f.db, input)).signals).toBeUndefined();
});

test("mail and calendar filters intersect before connecting, and mail signals stay inside the person's grants", async () => {
  const m = await mailSetup();
  f = m.f;
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read", { folders: ["INBOX"] });
  const date = minutesFromNow(-1).toISOString();
  m.box.add({ id: "one", subject: "Pode me ajudar?", date });
  m.box.add({ id: "two", subject: "Orçamento para a Aurora", date });
  m.box.add({ id: "three", subject: "Private price", folder: "Clients", date });
  m.box.add({ id: "four", subject: "Weekly newsletter", date });
  m.box.add({ id: "request", threadId: "answered", subject: "Can you help?", date });
  m.box.add({
    id: "answer",
    threadId: "answered",
    subject: "Re: Can you help?",
    from: { address: account.address },
    date: new Date().toISOString(),
  });
  let calls = 0;
  const input = {
    ...query(),
    mail: m.deps,
    googleCalendar: async () => {
      calls++;
      return { connected: true, events: [] };
    },
    sources: { sectors: ["email", "agenda"] },
  };
  const opened = m.box.state.opened.length;
  for (const allowedSources of [[], ["channels"], ["tasks"]] as const) {
    expect((await rondaChanges(f.db, { ...input, allowedSources })).count).toBe(0);
  }
  expect(calls).toBe(0);
  expect(m.box.state.opened).toHaveLength(opened);
  const mine = await rondaChanges(f.db, { ...input, allowedSources: ["mail"] });
  expect(calls).toBe(0);
  expect(mine.signals?.map((s) => s.topic).sort()).toEqual(["opportunities", "replies"]);
  expect(JSON.stringify(mine)).not.toContain("Private price");
  const muted = await rondaChanges(f.db, { ...input, disabledTopics: ["opportunities"] });
  expect(JSON.stringify(muted)).not.toContain("Aurora");
  expect(muted.signals?.[0]?.key).toBe(mine.signals?.find((s) => s.topic === "replies")?.key);
  const other = await addMember(f.db, f.org.id, "member", "bia");
  expect((await rondaChanges(f.db, { ...input, personId: other.id })).signals).toBeUndefined();
  await giveMail(m, account.id, "none");
  expect((await rondaChanges(f.db, input)).signals).toBeUndefined();
});

test("only shared Drive versions produce signals, and muting next steps removes their evidence", async () => {
  f = await setup();
  const input = { ...query(), allowedSources: ["drive"] as const, sources: { sectors: ["files"] } };
  const file = {
    orgId: f.org.id,
    kind: "file" as const,
    createdByType: "person",
    createdById: f.owner.id,
    updatedByType: "person",
    updatedById: f.owner.id,
    share: "everyone" as const,
  };
  const [shared] = await f.db
    .insert(schema.artifacts)
    .values([
      { ...file, title: "Report", currentVersion: 2 },
      { ...file, title: "Temporary", expiresAt: minutesFromNow(120) },
      { ...file, title: "Private", share: "people" },
      { ...file, title: "Self", updatedByType: "agent", updatedById: f.agent.id },
    ])
    .returning();
  if (!shared) throw Error("missing file");
  const first = await rondaChanges(f.db, input);
  expect(first.count).toBe(1);
  expect(first.signals).toMatchObject([{ source: "drive", topic: "next" }]);
  expect(first.signals?.[0]?.text).toContain("Report v2");
  await f.db.update(schema.artifacts).set({ currentVersion: 3 }).where(eq(schema.artifacts.id, shared.id));
  const changed = await rondaChanges(f.db, input);
  expect(changed.signals?.[0]?.text).toContain("Report v3");
  expect(changed.signals?.[0]?.key).not.toEqual(first.signals?.[0]?.key);
  expect(JSON.stringify(await rondaChanges(f.db, { ...input, disabledTopics: ["next"] }))).not.toContain("Report");
});

test("calendar conflict keys survive reversed input and expire at the end of the overlap", async () => {
  f = await setup();
  const iso = (minutes: number) => minutesFromNow(minutes).toISOString();
  const end = iso(80);
  const meetings = [
    { title: "One", startAt: iso(20), endAt: end },
    { title: "Two", startAt: iso(40), endAt: iso(130) },
  ];
  const input = {
    ...query(),
    allowedSources: ["calendar"] as const,
    googleCalendar: async () => ({ connected: true, events: meetings }),
  };
  const result = await rondaChanges(f.db, input);
  expect(result.signals).toMatchObject([{ source: "calendar", topic: "conflicts", urgent: true, expiresAt: end }]);
  meetings.reverse();
  const conflicts = await rondaChanges(f.db, { ...input, disabledTopics: ["next"] });
  expect(conflicts.signals).toEqual(result.signals);
  expect(conflicts.text).toContain("overlap");
  const quiet = await rondaChanges(f.db, { ...input, disabledTopics: ["conflicts"] });
  expect(quiet.urgent).toBeUndefined();
  expect(quiet.signals).toBeUndefined();
  expect(quiet.text).not.toContain("overlap");
});

test("WhatsApp notices off: a ronda leaves its messages out, but not a handover nor a number chosen for it", async () => {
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
  await f.db.insert(schema.whatsappChats).values([
    { ...message, jid: "1@s.whatsapp.net", name: "Plain" },
    { ...message, jid: "2@s.whatsapp.net", name: "Handed", needsPerson: true },
  ]);
  const input = { ...query(), allowedSources: ["whatsapp"] as const };
  expect((await rondaChanges(f.db, input)).signals).toHaveLength(2);
  await setNoticePref(f.db, orgId, f.owner.id, "whatsapp", false);
  const quiet = await rondaChanges(f.db, input);
  expect(quiet.signals).toHaveLength(1);
  expect(quiet.text).not.toContain("Plain");
  const chosen = { ...input, sources: { sectors: ["whatsapp"], whatsappAccounts: [account.id] } };
  expect((await rondaChanges(f.db, chosen)).signals).toHaveLength(2);
});
