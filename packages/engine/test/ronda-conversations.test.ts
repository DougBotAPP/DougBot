import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import { ensureRightHand, rondaChanges, setRonda, updateProactivity } from "../src";
import { setNoticePref } from "../src/notice-prefs";
import { currentSources } from "../src/proactive-source";
import type { RondaSignal } from "../src/ronda-changes";
import { addMember, type Fixture, setup } from "./fixtures";
import { fire, minutesFromNow, routineDeps } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

// Two different days in São Paulo, both on the same UTC date.
const promised = new Date("2026-10-25T02:45:00Z");
const now = new Date("2026-10-25T12:00:00Z");
const since = new Date(+now - 3_600_000);
const recent = new Date(+now - 45 * 60_000);
const scope = (source: "channels" | "whatsapp") => ({
  orgId: f.org.id,
  personId: f.owner.id,
  agentId: f.agent.id,
  localZone: "America/Sao_Paulo",
  since,
  lastCompletedAt: since,
  now,
  allowedSources: [source],
});
const current = (signals: RondaSignal[], userId = f.owner.id) =>
  currentSources(
    f.db,
    f.org.id,
    userId,
    signals.map((s) => ({ id: s.key, agentId: f.agent.id, sourceRef: s.sourceRef })),
  );

async function say(body: string, createdAt: Date, extra: Partial<typeof schema.messages.$inferInsert> = {}) {
  const [m] = await f.db
    .insert(schema.messages)
    .values({
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body,
      createdAt,
      ...extra,
    })
    .returning();
  if (!m) throw Error("missing message");
  return m;
}

test("the local follow-up waits until tomorrow, survives the hourly cursor and closes on the matching confirmation", async () => {
  f = await setup();
  const query = scope("channels");
  const person = await addMember(f.db, f.org.id, "member", "bia");
  const message = await say("Te mando a proposta amanhã, @dev. PRIVADO", promised);
  for (const body of ["> Vou mandar o contrato", "Vou enviar a nota fiscal?", "Não vou enviar o orçamento"])
    await say(body, promised);
  await say("Vou enviar a proposta", promised, { authorUserId: person.id });
  await say("Já enviei a proposta", recent, { authorUserId: person.id, threadId: message.id });
  await say("Já enviei o contrato", recent);
  expect(
    (await rondaChanges(f.db, { ...query, since: new Date(+promised - 60000), now: new Date(+promised + 60000) }))
      .signals,
  ).toBeUndefined();
  const { signals = [] } = await rondaChanges(f.db, query);
  expect(signals).toHaveLength(1);
  const notice = signals[0]?.notice;
  expect(notice?.pt).toContain("enviar a proposta");
  expect(notice?.en).toContain("send the proposal");
  expect(notice?.pt).toContain("24/10 às 23:45");
  expect(JSON.stringify(signals)).not.toMatch(/@|PRIVADO/);
  expect((await current(signals)).size).toBe(1);
  expect((await rondaChanges(f.db, { ...query, disabledTopics: ["commitments"] })).signals).toBeUndefined();
  expect((await rondaChanges(f.db, { ...query, sources: { channels: [Bun.randomUUIDv7()] } })).signals).toBeUndefined();
  await say("Segue a proposta", new Date(+recent + 1000), { meta: { replyTo: { messageId: message.id } } });
  expect((await current(signals)).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
  await say("Pode mandar o orçamento?", new Date(+recent + 2000), { authorUserId: person.id });
  const pending = (await rondaChanges(f.db, query)).signals ?? [];
  expect(pending).toHaveLength(1);
  await say("", new Date(+recent + 3000), { meta: { artifacts: [{ title: "Orçamento.pdf" }] } });
  expect((await current(pending)).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
});

test("a private local notice for an explicit mention respects the addressee, quotes and closed threads", async () => {
  f = await setup();
  const query = scope("channels");
  const other = await addMember(f.db, f.org.id, "member", "bia");
  const addressed = { authorUserId: other.id, mentionedUserIds: [f.owner.id] };
  const message = await say("@ana pode revisar o contrato PRIVADO?", recent, addressed);
  await say("@other confirma?", recent, { ...addressed, mentionedUserIds: [other.id] });
  const closed = await say("Pedido com atraso?", recent, addressed);
  await f.db
    .insert(schema.threads)
    .values({ orgId: f.org.id, channelId: f.general.id, rootMessageId: closed.id, state: "closed" });
  const { signals = [] } = await rondaChanges(f.db, query);
  expect(signals).toHaveLength(1);
  expect(signals[0]?.notice?.pt).toContain("contrato");
  expect(JSON.stringify(signals)).not.toMatch(/@|PRIVADO/);
  await say("Sim.", new Date(+recent + 1000), { meta: { replyTo: { messageId: message.id } } });
  expect((await current(signals)).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
});

async function number() {
  const orgId = f.org.id;
  const accountId = Bun.randomUUIDv7();
  await f.db.insert(schema.whatsappAccounts).values({
    orgId,
    id: accountId,
    people: [f.owner.id],
    label: "@admin PRIVADO",
    status: "connected",
    instanceId: accountId,
    tokenCiphertext: "",
    wrappedDataKey: "",
    kekId: "",
    hookHash: accountId,
    createdBy: f.owner.id,
  });
  return { orgId, accountId };
}

test("an important WhatsApp customer ranks above ordinary chats without revealing message content or a contact", async () => {
  f = await setup();
  const query = scope("whatsapp");
  const chat = { ...(await number()), lastAt: recent, name: "@dev PRIVADO", lastText: "Pode conferir?" };
  const [customer] = await f.db
    .insert(schema.whatsappChats)
    .values([
      {
        ...chat,
        jid: "551123456789@s.whatsapp.net",
        portalClient: "PRIVADO",
        tags: ["VIP"],
        lastText: "Quanto fica o orçamento para @admin no cpf PRIVADO?",
      },
      { ...chat, jid: "regular" },
      { ...chat, jid: "group", group: true },
      { ...chat, jid: "ignored", ignored: true },
      { ...chat, jid: "answered", lastFromMe: true },
      { ...chat, jid: "thanks", lastText: "Obrigado! 👍" },
    ])
    .returning();
  if (!customer) throw Error("missing chat");
  const { signals = [] } = await rondaChanges(f.db, query);
  expect(signals).toHaveLength(2);
  const vip = signals.find((s) => s.sourceRef?.id === customer.id);
  expect(vip?.notice?.pt).toContain("cliente");
  expect(vip?.notice?.pt).toContain("orçamento");
  expect(vip?.notice?.en).toContain("quote");
  expect(vip?.notice?.rank).toBeGreaterThan(signals.find((s) => s !== vip)?.notice?.rank ?? 0);
  expect(JSON.stringify(signals)).not.toMatch(/@|PRIVADO|551123456789/);
  expect((await current(signals)).size).toBe(2);
  await f.db.update(schema.whatsappChats).set({ lastFromMe: true }).where(eq(schema.whatsappChats.id, customer.id));
  expect((await current(signals)).size).toBe(1);
  await setNoticePref(f.db, f.org.id, f.owner.id, "whatsapp", false);
  expect((await current(signals)).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
});

test("only attributed WhatsApp commitments survive, and a successful file delivery or lost authorization retires them", async () => {
  f = await setup();
  const query = { ...scope("whatsapp"), disabledTopics: ["replies", "opportunities"] as const };
  const account = await number();
  const body = "Vou te enviar a proposta amanhã @admin PRIVADO";
  const base = { ...account, lastAt: promised, lastText: body, lastFromMe: true };
  const [chat, phone] = await f.db
    .insert(schema.whatsappChats)
    .values([
      { ...base, jid: "a" },
      { ...base, jid: "b" },
    ])
    .returning();
  if (!chat || !phone) throw Error("missing chat");
  const outgoing = {
    ...account,
    chatId: chat.id,
    fromMe: true,
    senderJid: "me",
    at: promised,
    body,
    status: "sent" as const,
  };
  await f.db.insert(schema.whatsappMessages).values([
    { ...outgoing, waId: "mine", sentByUserId: f.owner.id },
    { ...outgoing, waId: "phone", chatId: phone.id },
    { ...outgoing, waId: "file", at: recent, kind: "document", body: "", status: "failed" },
  ]);
  const { signals = [] } = await rondaChanges(f.db, query);
  expect(signals).toHaveLength(1);
  expect(signals[0]?.topic).toBe("commitments");
  expect(signals[0]?.notice?.pt).toContain("enviar a proposta no WhatsApp");
  expect(JSON.stringify(signals)).not.toMatch(/@|PRIVADO/);
  expect((await current(signals)).size).toBe(1);
  await f.db.update(schema.whatsappAccounts).set({ people: [] });
  expect((await current(signals)).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
  await f.db.update(schema.whatsappAccounts).set({ people: [f.owner.id] });
  await f.db
    .update(schema.whatsappMessages)
    .set({ status: "delivered" })
    .where(eq(schema.whatsappMessages.waId, "file"));
  expect((await current(signals)).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
});

test("Doug's private channel reach is limited to the reader's own joined channels, own promises and mentions", async () => {
  f = await setup();
  const doug = await ensureRightHand(f.db, f.org.id);
  if (!doug) throw Error("missing Doug");
  const other = await addMember(f.db, f.org.id, "member", "bia");
  const query = { ...scope("channels"), agentId: doug };
  await say("Vou enviar a proposta", promised);
  await say("Pode ajudar?", recent, { authorUserId: other.id });
  await say("Por favor, revise o contrato hoje", recent, { authorUserId: other.id, mentionedUserIds: [f.owner.id] });
  const { signals = [] } = await rondaChanges(f.db, query);
  expect(signals).toHaveLength(2);
  const items = signals.map((s) => ({ id: s.key, agentId: doug, sourceRef: s.sourceRef }));
  const check = () => currentSources(f.db, f.org.id, f.owner.id, items);
  expect((await check()).size).toBe(2);
  expect((await current(signals)).size).toBe(0);
  expect((await currentSources(f.db, f.org.id, other.id, items)).size).toBe(0);
  expect((await rondaChanges(f.db, { ...query, localZone: undefined })).signals).toBeUndefined();
  const cm = schema.channelMembers;
  await f.db.delete(cm).where(and(eq(cm.channelId, f.general.id), eq(cm.userId, f.owner.id)));
  expect((await check()).size).toBe(0);
  expect((await rondaChanges(f.db, query)).signals).toBeUndefined();
});

test("Doug's scheduled local pass gives a single private follow-up, with no model, raw quote or accidental mention", async () => {
  f = await setup();
  const doug = await ensureRightHand(f.db, f.org.id);
  if (!doug) throw Error("missing Doug");
  await updateProactivity(f.db, f.owner.id, f.org.id, { startHour: 0, endHour: 0, sources: ["channels"] });
  const { routineId } = await setRonda(routineDeps(f), f.owner.id, f.org.id, doug, "hourly", "UTC");
  await say("Vou enviar a proposta amanhã @dev PRIVADO", minutesFromNow(-1440));
  const slot = await fire(f, routineId ?? "", minutesFromNow(-2), "schedule");
  expect(slot).toMatchObject({ status: "reported", agentRunId: null });
  await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  const posts = await f.db.select().from(schema.messages).where(eq(schema.messages.authorType, "agent"));
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toMatch(/propos(?:al|ta)/);
  expect(posts[0]?.mentionedAgentIds).toEqual([]);
  expect(JSON.stringify([slot, posts])).not.toMatch(/@dev|PRIVADO/);
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
});
