import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createFakePushSender } from "@dougbot/adapters";
import { eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  createJobHandlers,
  drainOutbox,
  ensureRightHand,
  ensureRightHandRondas,
  executeRoutineRun,
  getRonda,
  queueRoutineRun,
  RIGHT_HAND,
  registerPushDevice,
  remindMailFollowUps,
  setRonda,
  updateProactivity,
} from "../src";
import { inspectMailBatch } from "../src/mail/follow-ups";
import { DEFAULT_MAIL_POLICY } from "../src/mail/policies";
import { proactiveSettings } from "../src/proactivity";
import { giveMail, gmailAccount, type MailFixture, mailSetup } from "./mail-fixtures";
import { routineDeps, routineRow, routineRunRow } from "./routine-fixtures";

const zone = "America/Sao_Paulo";
const at = (s: string) => new Date(`2026-12-${s}:00-03:00`);
const now = at("28T10:00");
const due = at("31T08:15");
const from = { address: "no-reply@barber.example.com" };
const haircut = {
  subject: "Agendamento confirmado",
  from,
  threadId: "booking",
  text: "Corte de cabelo em 31/12/2026 às 10h15.",
  date: at("28T09:10").toISOString(),
};
let m: MailFixture;
afterEach(async () => {
  setSystemTime();
  await m?.f.close();
});
async function ready() {
  setSystemTime(now);
  m = await mailSetup();
  const f = m.f;
  await ensureRightHand(f.db, f.org.id);
  const [doug] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, RIGHT_HAND));
  if (!doug) throw Error("Missing Doug");
  const { accountId } = await gmailAccount(m);
  const reader = { ...m, f: { ...f, agent: doug } };
  await giveMail(reader, accountId, "read");
  await f.db
    .update(schema.organizationMembers)
    .set({ timezone: zone, lastSeenAt: now })
    .where(eq(schema.organizationMembers.userId, f.owner.id));
  await ensureRightHandRondas(f.db);
  const { routineId, scheduledAi } = await getRonda(f.db, f.owner.id, f.org.id, doug.id);
  if (!routineId || scheduledAi) throw Error("Expected an automatic local check");
  const run = async (when = now) => {
    setSystemTime(when);
    const slot = await queueRoutineRun({ db: f.db }, await routineRow(f, routineId), when, "schedule");
    if (!slot) throw Error("Expected a schedule slot");
    await executeRoutineRun({ ...routineDeps(f), mail: m.mail, keyWrappers: m.deps.keyWrappers }, slot.id);
    return routineRunRow(f, slot.id);
  };
  const tick = async (when = due) => {
    setSystemTime(when);
    const result = await remindMailFollowUps({ ...m.deps, pubsub: f.pubsub }, when);
    expect(result.failed).toBe(0);
    return result.sent;
  };
  const pending = async () =>
    rowsOf<{ due_at: string; starts_at: string }>(
      await f.db.execute(sql`select * from mail_follow_ups where due_at is not null`),
    );
  const push = createFakePushSender();
  await registerPushDevice(f.db, f.owner.id, { token: "b1a0".repeat(16), platform: "ios", locale: "pt-BR" });
  const reports = async () => {
    await drainOutbox(f.db, createJobHandlers({ ...f.jobDeps, push }));
    expect(await f.db.select().from(schema.agentRuns)).toHaveLength(0);
    expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
    expect(m.box.state.sent).toHaveLength(0);
    expect(m.box.state.flags).toHaveLength(0);
    return (await f.db.select().from(schema.messages)).filter((x) => x.meta.proactiveId);
  };
  return { f, run, tick, pending, reports, accountId, reader, routineId, push };
}

test("01. Default Doug reads beyond a no-reply Gmail snippet, then delivers once at the local minute in the owner's DM", async () => {
  const { f, run, tick, pending, reports, push } = await ready();
  expect((await proactiveSettings(f.db, f.org.id, f.owner.id)).prefs.dailyLimit).toBe(8);
  m.box.add({ ...haircut, id: "one", snippet: "Seu agendamento foi recebido. PRIVATE" });
  expect((await run()).status).toBe("silent");
  const items = await pending();
  expect(items).toHaveLength(1);
  expect(JSON.stringify(items)).not.toMatch(/PRIVATE|no-reply|barber.example/);
  expect(new Date(items[0]?.due_at ?? "")).toEqual(due);
  expect(await tick(at("31T08:14"))).toBe(0);
  expect((await Promise.all([tick(), tick()])).sort()).toEqual([0, 1]);
  expect(await tick(at("31T09:00"))).toBe(0);
  const messages = await reports();
  expect(messages).toHaveLength(1);
  expect(messages[0]?.body).toMatch(/barbearia hoje às 10:15/);
  const [notification] = await f.db.select().from(schema.notifications);
  expect(notification).toMatchObject({ kind: "dm", userId: f.owner.id });
  expect(push.sent).toHaveLength(1);
  expect(push.sent[0]?.body).toMatch(/10:15/);
  expect(push.sent[0]?.data?.kind).toBe("dm");
  expect(await f.db.select().from(schema.calendarEvents)).toHaveLength(0);
}, 30000);

test("02. A pre-update schedule catches up on a confirmation several days old without replaying old inbox alerts", async () => {
  const { f, run, pending, routineId, tick, reports } = await ready();
  await f.db.insert(schema.routineRuns).values({
    orgId: f.org.id,
    routineId,
    trigger: "schedule",
    status: "silent",
    at: at("28T08:00"),
    finishedAt: at("28T08:01"),
    event: { type: "ronda.changes", until: at("28T08:00").toISOString() },
  });
  m.box.add({ ...haircut, id: "old", date: at("24T10:00").toISOString() });
  m.box.add({ id: "old-question", subject: "Preciso de uma cotação urgente", date: at("24T10:05").toISOString() });
  expect((await run()).summary ?? "").toBe("");
  expect(await pending()).toHaveLength(1);
  expect(await ensureRightHandRondas(f.db)).toBe(0);
  setSystemTime(due);
  m.box.state.failWith = new Error("offline");
  expect(await remindMailFollowUps({ ...m.deps, pubsub: f.pubsub }, due)).toEqual({ sent: 0, failed: 1 });
  m.box.state.failWith = null;
  expect(await tick(at("31T08:19"))).toBe(0);
  expect(await tick(at("31T08:20"))).toBe(1);
  expect(await reports()).toHaveLength(1);
});

test("03. Explicit exam preparation is sent before the fast and outside quiet hours", async () => {
  const { run, pending, tick, reports, push } = await ready();
  m.box.add({
    ...haircut,
    id: "one",
    subject: "Exame confirmado",
    text: "Exame em 31/12/2026 às 08:00. Jejum de 12 horas. PRIVATE",
  });
  await run();
  const [item] = await pending();
  expect(new Date(item?.due_at ?? "")).toEqual(at("30T18:45"));
  expect(await tick(at("30T18:45"))).toBe(1);
  const body = (await reports())[0]?.body;
  expect(body).toMatch(/08:00.*12 horas de jejum/);
  expect(body).not.toContain("PRIVATE");
  expect(push.sent).toHaveLength(1);
  expect(push.sent[0]?.body).toContain("compromisso");
  expect(JSON.stringify(push.sent)).not.toMatch(/PRIVATE|exame|jejum/i);
});

test("04. A flight change replaces the original time. Repeated notices do not add another alarm", async () => {
  const { f, run, pending, tick, reports } = await ready();
  m.box.add({ ...haircut, id: "one", subject: "Voo confirmado", text: "Voo LA1234 em 31/12/2026 às 16h." });
  await run();
  m.box.add({
    ...haircut,
    id: "two",
    subject: "Voo alterado",
    text: "Voo LA1234 em 31/12/2026 às 15h20.",
    date: at("28T10:25").toISOString(),
  });
  await run(at("28T11:00"));
  // Replay the original messages as in a catch-up scan on a restored installation.
  await f.db.execute(sql`update routine_runs set event=event-'mailChecked' where event is not null`);
  await run(at("28T12:00"));
  const items = await pending();
  expect(items).toHaveLength(1);
  expect(new Date(items[0]?.starts_at ?? "")).toEqual(at("31T15:20"));
  expect(await tick(at("31T12:20"))).toBe(1);
  expect(await tick(at("31T13:00"))).toBe(0);
  expect((await reports()).some((x) => x.body.includes("LA1234") && x.body.includes("15:20"))).toBe(true);
});

test("05. A cancellation between scans wins over a reminder already due", async () => {
  const { run, tick, pending, reports } = await ready();
  m.box.add({ ...haircut, id: "one" });
  await run();
  expect(await pending()).toHaveLength(1);
  m.box.add({
    ...haircut,
    id: "cancel",
    subject: "Agendamento cancelado",
    text: "O agendamento foi cancelado.",
    date: at("31T08:10").toISOString(),
  });
  expect(await tick()).toBe(0);
  expect(await pending()).toHaveLength(0);
  expect(await reports()).toHaveLength(0);
});

test("06. A customer's reply deadline goes quiet when the person replies from Gmail", async () => {
  const { run, pending, tick, reports } = await ready();
  const client = { address: "ana@cliente.example.com", name: "Ana" };
  m.box.add({
    ...haircut,
    from: client,
    id: "one",
    subject: "Contrato",
    text: "Você consegue me responder até as 16h de hoje?",
  });
  await run();
  expect(await pending()).toHaveLength(1);
  m.box.add({
    ...haircut,
    id: "reply",
    subject: "Re: Contrato",
    folder: "SENT",
    from: { address: "team@example.com" },
    to: [client],
    text: "Respondido",
    date: at("28T14:55").toISOString(),
  });
  expect(await tick(at("28T15:00"))).toBe(0);
  expect(await reports()).toHaveLength(0);
});

test("07. An unanswered request gets a specific follow-up at the promised time minus one hour", async () => {
  const { run, tick, reports } = await ready();
  m.box.add({
    ...haircut,
    from: { address: "ana@cliente.example.com", name: "Ana Lopes" },
    id: "one",
    subject: "Contrato",
    text: "Você consegue me responder até as 16h de hoje?",
  });
  await run();
  expect(await tick(at("28T14:59"))).toBe(0);
  expect(await tick(at("28T15:00"))).toBe(1);
  expect((await reports())[0]?.body).toMatch(/de Ana é.*16:00.*resposta/);
});

test("08. Revoking a grant after detection stops both the reread and delivery", async () => {
  const { run, tick, pending, reports, reader, accountId } = await ready();
  m.box.add({ ...haircut, id: "one" });
  await run();
  expect(await pending()).toHaveLength(1);
  const count = m.box.state.opened.length;
  await giveMail(reader, accountId, "none");
  expect(await tick()).toBe(0);
  expect(m.box.state.opened).toHaveLength(count);
  expect(await reports()).toHaveLength(0);
});

test("09. A current preference or paused ronda takes precedence over upgrade defaults", async () => {
  const { f, run, tick, pending, reports, reader } = await ready();
  m.box.add({ ...haircut, id: "one" });
  await run();
  expect(await pending()).toHaveLength(1);
  await updateProactivity(f.db, f.owner.id, f.org.id, { enabled: false });
  await setRonda(routineDeps(f), f.owner.id, f.org.id, reader.f.agent.id, "off", zone);
  expect(await ensureRightHandRondas(f.db)).toBe(0);
  expect(await tick()).toBe(0);
  expect(await reports()).toHaveLength(0);
});

test("10. Mixed mail groups a GitHub notice and a customer request, suppresses promotions and never guesses a booking time", async () => {
  const { f, run, pending, reports, push } = await ready();
  await updateProactivity(f.db, f.owner.id, f.org.id, { dailyLimit: 1 });
  expect((await proactiveSettings(f.db, f.org.id, f.owner.id)).prefs.dailyLimit).toBe(1);
  await run();
  const date = at("28T10:20").toISOString();
  m.box.add({
    ...haircut,
    date,
    id: "one",
    subject: "Agendamento confirmado",
    threadId: "unknown",
    text: "Seu horário foi confirmado.",
  });
  m.box.add({
    ...haircut,
    date,
    id: "ad",
    subject: "Newsletter",
    threadId: "ad",
    text: "Promoção: agende já seu corte em 30/12 às 12:00!",
  });
  m.box.add({
    ...haircut,
    date,
    id: "pr",
    threadId: "pr",
    from: { address: "notifications@github.com" },
    subject: "[acme/app] SECRET (PR #123)",
    text: "Requested your review.",
  });
  m.box.add({
    ...haircut,
    date,
    id: "lead",
    threadId: "lead",
    from: { name: "Ana", address: "ana@cliente.example.com" },
    subject: "Preciso de um orçamento",
    text: "Você pode me ajudar?",
  });
  await run(at("28T11:00"));
  expect(await pending()).toHaveLength(0);
  const messages = await reports();
  expect(messages).toHaveLength(1);
  expect(push.sent).toHaveLength(1);
  expect(messages[0]?.body).toMatch(/Ana.*orçamento/);
  expect(messages[0]?.body).toContain("não está claro");
  expect(messages[0]?.body).toContain("PR #123");
  expect(messages[0]?.body).not.toMatch(/SECRET|Promoção|Mensagens sem resposta/);
  m.box.add({
    ...haircut,
    date: at("28T11:10").toISOString(),
    id: "priority",
    threadId: "priority",
    important: true,
    from: { name: "Maria Silva", address: "contact@example.com" },
    subject: "Documento",
    text: "Segue o documento.",
  });
  await run(at("28T12:00"));
  expect(await reports()).toHaveLength(1);
  await run(at("29T08:00"));
  const digest = await f.db.select().from(schema.messages);
  expect(digest.filter((x) => x.body.includes("Maria"))).toHaveLength(1);
});

test("11. inspectMailBatch runs stateless HTTP reads concurrently while keeping IMAP strictly serial", async () => {
  const { f, accountId, routineId } = await ready();
  const [account] = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, accountId));
  if (!account) throw Error("Missing account");
  const reader = {
    orgId: f.org.id,
    personId: f.owner.id,
    agentId: f.agent.id,
    now,
    schedule: { routineId, runId: Bun.randomUUIDv7(), zone, declined: [], startHour: 8, endHour: 20 },
  };
  const summaries = Array.from({ length: 6 }, (_, i) => ({
    id: `m-${i}`,
    from,
    to: [{ address: account.address }],
    cc: [],
    date: at(`28T09:${10 + i}`).toISOString(),
    folder: "INBOX",
    unread: true,
    hasAttachments: false,
    subject: `Agendamento confirmado #${i}`,
    snippet: "Veja detalhes no corpo.",
  }));
  const measureMaxInFlight = async (via: typeof account.via) => {
    let active = 0;
    let peak = 0;
    const provider = {
      search: async () => summaries,
      read: async (id: string) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active--;
        const match = summaries.find((s) => s.id === id);
        if (!match) throw Error(`Missing summary ${id}`);
        return {
          ...match,
          text: "Corte de cabelo em 31/12/2026 às 10h15.",
          attachments: [],
        };
      },
      attachment: async () => ({ filename: "", contentType: "", data: new Uint8Array() }),
      close: async () => {},
    };
    const facts = await inspectMailBatch(
      { ...account, via },
      provider as never,
      DEFAULT_MAIL_POLICY,
      summaries,
      reader,
    );
    return { peak, size: facts.size };
  };
  const httpRun = await measureMaxInFlight("composio");
  expect(httpRun.size).toBe(6);
  expect(httpRun.peak).toBeGreaterThan(1);
  expect(httpRun.peak).toBeLessThanOrEqual(4);

  const imapRun = await measureMaxInFlight("imap");
  expect(imapRun.size).toBe(6);
  expect(imapRun.peak).toBe(1);
});
