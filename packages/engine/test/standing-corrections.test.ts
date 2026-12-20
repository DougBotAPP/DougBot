import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import { createChannel, drainOutbox, insertMessage, postPersonMessage, rememberCorrection, rulesForRun } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const reply = (channelId: string, body = "Hoje o café sai por R$ 12 ☕ Passa aqui!") =>
  insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
    body,
  });

/** The rules a run of `@dev` started by `userId` in `channelId` reads. */
async function rulesIn(channelId: string, userId = f.owner.id) {
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: { type: "person", userId },
    body: "Escreve a legenda de amanhã",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  if (!run) throw new Error("no run");
  return (await rulesForRun(f.db, run, { ...f.agent, ownerUserId: f.owner.id })).text;
}

test("a correction kept for this conversation holds only here, once however many times it is kept", async () => {
  f = await setup();
  const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "cafe-aurora" });
  const message = await reply(f.general.id);
  const kept = await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, message.id, {
    body: "Sem emoji no fim",
    scope: "conversation",
  });
  expect(kept).toMatchObject({ scope: "conversation", keptHere: null });
  const again = await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, message.id, {
    body: "Sem emoji no fim",
    scope: "conversation",
  });
  expect(again.ruleId).toBe(kept.ruleId);
  const next = await reply(f.general.id, "Outro café ☕");
  const repeated = await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, next.id, {
    body: "Sem emoji no fim",
    scope: "conversation",
  });
  expect(repeated.ruleId).toBe(kept.ruleId);
  expect(await rulesIn(f.general.id)).toContain("From now on in this conversation: Sem emoji no fim");
  expect(await rulesIn(other.id)).not.toContain("Sem emoji no fim");
  const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, kept.ruleId));
  expect(row).toMatchObject({ kind: "rule", reach: "here", channelIds: [f.general.id], createdByKind: "person" });
});

test("a kind of work holds in every conversation, without the reply's words, for the person who gave it", async () => {
  f = await setup();
  const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "lancamentos" });
  const message = await reply(f.general.id, "Segredo do cliente: estoque baixo. Legenda: Hoje tem café!");
  await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, message.id, {
    body: "Termine sempre com uma pergunta",
    scope: "work",
    work: "caption",
  });
  const elsewhere = await rulesIn(other.id);
  expect(elsewhere).toContain("whenever you write captions: Termine sempre com uma pergunta");
  expect(elsewhere).not.toContain("estoque");
  // A member's own rule holds in that member's runs, never in others' (rules hold for whoever gave them, ADR 0120).
  const bob = await addMember(f.db, f.org.id, "member", "bob");
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: bob.id });
  await rememberCorrection({ db: f.db }, bob.id, f.org.id, message.id, {
    body: "Nunca use hashtags",
    scope: "work",
    work: "caption",
  });
  expect(await rulesIn(f.general.id, bob.id)).toContain("Nunca use hashtags");
  expect(await rulesIn(f.general.id)).not.toContain("Nunca use hashtags");
});

test("asked for every piece of work, it stays here when it names a client or the conversation is isolated", async () => {
  f = await setup();
  const message = await reply(f.general.id);
  const named = await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, message.id, {
    body: "Para o cliente Aurora, nunca use gírias",
    scope: "work",
    work: "caption",
  });
  expect(named).toMatchObject({ scope: "conversation", keptHere: "names_entity", work: "caption" });
  await f.db
    .update(schema.channels)
    .set({ isolated: true })
    .where(and(eq(schema.channels.orgId, f.org.id), eq(schema.channels.id, f.general.id)));
  const isolated = await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, message.id, {
    body: "Use frases curtas",
    scope: "work",
    work: "caption",
  });
  expect(isolated).toMatchObject({ scope: "conversation", keptHere: "isolated" });
  const [row] = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.id, isolated.ruleId));
  expect(row?.channelIds).toEqual([f.general.id]);
});

test("only an agent's reply, and only a correction with words and a kind of work when asked for one", async () => {
  f = await setup();
  const mine = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: "oi",
  });
  const keep = (messageId: string, body: string, scope: "conversation" | "work") =>
    rememberCorrection({ db: f.db }, f.owner.id, f.org.id, messageId, { body, scope });
  await expect(keep(mine.id, "Mais curto", "conversation")).rejects.toThrow("Only agent replies");
  const message = await reply(f.general.id);
  await expect(keep(message.id, "  ", "conversation")).rejects.toThrow("empty");
  await expect(keep(message.id, "Mais curto", "work")).rejects.toThrow("kind of work");
});

test("the model gets an older relevant correction and the latest direction beyond the local ranking pool", async () => {
  const prompts: string[] = [];
  f = await setup({
    contextTools: true,
    reply: (req) => {
      prompts.push(systemText(req.system));
      return { chunks: ["Feito."] };
    },
  });
  const other = await createChannel(f.db, f.owner.id, f.org.id, { name: "outro" });
  const msg = await reply(f.general.id);
  const keep = (body: string) =>
    rememberCorrection({ db: f.db }, f.owner.id, f.org.id, msg.id, { body, scope: "conversation" });
  await keep("No balancete, incluir o custo por filial");
  await keep("Para OS-2491, detalhar o imposto por município");
  // Both targets are older than the local candidate pool. The shared prefix
  // is a decoy, as is the common word in the request.
  await f.db.insert(schema.contextItems).values(
    Array.from({ length: 256 }, (_, i) => ({
      orgId: f.org.id,
      agentId: f.agent.id,
      scopeType: "channel" as const,
      scopeId: f.general.id,
      channelIds: [f.general.id],
      createdByKind: "person" as const,
      createdById: f.owner.id,
      kind: "rule" as const,
      content: `From now on in this conversation: prepare a fotografia de OS-2491${i}`,
    })),
  );
  const first = await keep("Mostrar receita antes de despesa");
  const latest = await keep("Mostrar despesa antes de receita");
  expect(latest.ruleId).not.toBe(first.ruleId);
  const elsewhere = await reply(other.id);
  for (let i = 0; i < 31; i++)
    await rememberCorrection({ db: f.db }, f.owner.id, f.org.id, elsewhere.id, {
      body: `Balancete reservado ${i}`,
      scope: "conversation",
    });
  await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev prepare o balancete da OS-2491" });
  await drainOutbox(f.db, f.handlers);
  const prompt = prompts.find((p) => p.includes("# Rules people gave you"));
  expect(prompt).toContain("incluir o custo por filial");
  expect(prompt).toContain("detalhar o imposto por município");
  expect(prompt).toContain("Mostrar despesa antes de receita");
  expect(prompt).not.toContain("Balancete reservado");
  expect(prompt?.match(/From now on in this conversation/g)).toHaveLength(30);
});
