import { afterEach, expect, spyOn, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  artifactGoesAsVoice,
  createWhatsAppAccount,
  createWhatsAppSendQueue,
  createWhatsAppToolSource,
  deleteWhatsAppMessage,
  forgetCustomerHandoff,
  listWhatsAppChats,
  listWhatsAppMessages,
  ownsServerVoices,
  readGroupInfo,
  reconnectWhatsAppAccount,
  resolveGroupSenderMember,
  runGroupAutopilot,
  sendWhatsAppText,
  startWhatsAppTyping,
  whatsappQuoteOf,
} from "../src";
import { listWhatsAppChatMedia } from "../src/whatsapp/conversations";
import { addMember, setupEach } from "./fixtures";

import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);
const { whatsappAccounts, whatsappChats, whatsappMessages } = schema;
const own = "5511900000000@s.whatsapp.net";
const peer = "5511900000001@s.whatsapp.net";
const group = "120363000000000001@g.us";
const hidden = "12345@lid";
const flags = [false, true];
async function number() {
  const f = await setup();
  const { db, keyWrapper, pubsub, org, owner } = f;
  const deps = {
    db,
    keyWrappers: [keyWrapper],
    gateway: createFakeWhatsAppGateway(),
    pubsub,
    hookBase: "http://localhost",
  };
  const { id: accountId } = await createWhatsAppAccount(deps, owner.id, org.id, { label: "Team" });
  await db.update(whatsappAccounts).set({ status: "connected", jid: own }).where(eq(whatsappAccounts.id, accountId));
  return { f, deps, db, orgId: org.id, accountId, user: owner.id };
}

test("c8f15210a9, 41f6c99203: quotes preserve their author and mentions, deletion clears the quoted data", async () => {
  const { deps, db, accountId, orgId, user } = await number();
  for (const jid of [peer, group]) {
    const [chat] = await db
      .insert(whatsappChats)
      .values({ orgId, accountId, jid, group: jid === group })
      .returning();
    if (!chat) throw Error("chat");
    for (const fromMe of flags)
      for (const senderJid of ["", peer])
        for (const mentions of [null, [], [own], [peer, hidden]]) {
          const waId = crypto.randomUUID();
          const [row] = await db
            .insert(whatsappMessages)
            .values({
              accountId,
              orgId,
              chatId: chat.id,
              waId,
              fromMe,
              senderJid,
              body: "Hello",
              mentions,
              at: new Date(),
              status: fromMe ? "sent" : "received",
            })
            .returning();
          if (!row) throw Error("message");
          for (const phone of flags)
            for (const lid of flags) {
              const account = { id: accountId, jid: phone ? own.replace("@", ":2@") : null, lid: lid ? hidden : null };
              const quote = await whatsappQuoteOf(db, account, jid, waId);
              const sender = fromMe
                ? phone
                  ? own
                  : lid
                    ? hidden
                    : senderJid
                : senderJid || (jid === peer ? peer : "");
              const message = mentions?.length
                ? { extendedTextMessage: { text: row.body, contextInfo: { mentionedJID: mentions } } }
                : null;
              expect(quote).toEqual(sender ? { id: waId, sender, text: row.body, message } : null);
            }
          if (fromMe) {
            for (let i = 0; i < 2; i++) await deleteWhatsAppMessage(deps, user, orgId, accountId, row.id);
            const [saved] = await db.select().from(whatsappMessages).where(eq(whatsappMessages.id, row.id));
            expect(saved).toMatchObject({ kind: "deleted", body: "", raw: null, mentions: null });
          }
        }
  }
});

test("ea9e48e2f7: a customer handoff clears only for a member talking directly to the team's Doug", async () => {
  const { db, deps, orgId, accountId, user } = await number();
  const suggestion = {
    id: "test",
    agentId: null,
    messages: ["one"],
    forMessageId: null,
    action: "handoff" as const,
    note: "Reason",
    createdAt: new Date().toISOString(),
  };
  for (const teamDoug of flags)
    for (const group of flags)
      for (const member of flags)
        for (const needsPerson of flags)
          for (const agentOff of flags) {
            const [chat] = await db
              .insert(whatsappChats)
              .values({
                accountId,
                orgId,
                jid: crypto.randomUUID() + (group ? "@g.us" : "@lid"),
                group,
                memberUserId: member ? user : null,
                agentOff,
                personAt: new Date(),
                needsPerson,
                agentNote: "Reason",
                suggestion,
              })
              .returning();
            if (!chat) throw Error("chat");
            await forgetCustomerHandoff(deps, { orgId, teamDoug }, chat);
            const [saved] = await db.select().from(whatsappChats).where(eq(whatsappChats.id, chat.id));
            const clear = teamDoug && member && !group && needsPerson;
            expect(saved).toEqual(clear ? { ...chat, needsPerson: false, agentNote: "", suggestion: null } : chat);
          }
});

test("42998a6cbc: the Drive audio default ignores casing and MIME parameters and honors explicit overrides", () => {
  for (const type of ["audio", "video", "application", "image", "x-audio"])
    for (const sub of ["ogg", "mp4", "mpeg", "wav", "png", "pdf"])
      for (const params of ["", "; codecs=opus", "; name=audio/test"]) {
        const mime = `${type}/${sub}`;
        for (const input of [mime, mime.toUpperCase(), ` ${mime} `])
          for (const voice of [undefined, false, true])
            expect(artifactGoesAsVoice(input + params, voice)).toBe(voice ?? type === "audio");
      }
});

test("810fc22324: listing survives one failed number read, stops after two and reports only persistent failures", async () => {
  const { deps, db, f, orgId } = await number();
  const ctx = await runContext(f);
  const { agentId, runId } = ctx;
  const source = createWhatsAppToolSource(deps);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const background of flags) {
      const usual = (await source.tools({ ...ctx, background })).map((t) => t.name);
      expect(usual).toContain("whatsapp_read");
      for (const failures of [0, 1, 2, 3, 10]) {
        warn.mockClear();
        let refused = 0;
        const flaky = new Proxy(db, {
          get(target, key, receiver) {
            if (key === "select" && refused < failures) {
              refused++;
              return () => ({ from: () => ({ where: () => Promise.reject(Error("canceling statement")) }) });
            }
            return Reflect.get(target, key, receiver);
          },
        });
        const tools = await source.tools({ ...ctx, background, db: flaky });
        expect(refused).toBe(Math.min(failures, 2));
        expect(tools.map((t) => t.name)).toEqual(failures < 2 ? usual : []);
        expect(warn).toHaveBeenCalledTimes(failures < 2 ? 0 : 1);
        if (failures >= 2) {
          expect(String(warn.mock.calls[0]?.[0])).toContain("[whatsapp] the numbers could not be read");
          expect(warn.mock.calls[0]?.[1]).toMatchObject({ orgId, agentId, runId });
        }
      }
    }
  } finally {
    warn.mockRestore();
  }
});

const uuid = () => crypto.randomUUID();
const instant = new Date("2026-07-14T20:01:02.345Z");
const baseMessage = (orgId: string, accountId: string, chatId: string) => ({
  orgId,
  accountId,
  chatId,
  waId: uuid(),
  fromMe: false,
  status: "received" as const,
  senderJid: peer,
  at: instant,
});

for (const mode of ["chats", "messages"] as const)
  test(`WhatsApp ${mode} pages form a partition across ties, microseconds and deleted boundaries`, async () => {
    const { db, deps, user, accountId, orgId } = await number();
    const keys = Array.from({ length: 19 }, (_, i) => ({ id: uuid(), us: i % 4 }));
    const [home] = await db.insert(whatsappChats).values({ orgId, accountId, jid: peer }).returning();
    if (!home) throw Error("chat");
    const stamp = (us: number) => sql`${instant.toISOString()}::timestamptz + ${us}::int * interval '1 microsecond'`;
    if (mode === "chats")
      await db
        .insert(whatsappChats)
        .values(keys.map((k) => ({ orgId, accountId, jid: `${k.id}@lid`, id: k.id, lastAt: stamp(k.us) })));
    else
      await db
        .insert(whatsappMessages)
        .values(keys.map((k) => ({ ...baseMessage(orgId, accountId, home.id), id: k.id, at: stamp(k.us) })));
    const expected = keys.sort((a, b) => b.us - a.us || b.id.localeCompare(a.id)).map((k) => k.id);
    const read = async (limit: number, before?: string) => {
      if (mode === "chats") {
        const { chats, next } = await listWhatsAppChats(deps, user, orgId, accountId, { limit, before });
        return { ids: chats.map((r) => r.id), next };
      }
      const { messages, next } = await listWhatsAppMessages(deps, user, orgId, accountId, home.id, { limit, before });
      return { ids: messages.map((r) => r.id), next };
    };
    for (const n of [1, 2, 4, 7, 18, 19, 100]) {
      let before: string | undefined;
      const found: string[] = [];
      do {
        const { ids, next } = await read(n, before);
        found.push(...ids);
        expect(found.length).toBeLessThanOrEqual(expected.length);
        if (next) expect(ids.length).toBe(n);
        before = next ?? undefined;
      } while (before);
      expect(found).toEqual(expected);
    }
    expect((await read(100, instant.toISOString())).ids).toEqual([]);
    const { next } = await read(3);
    if (!next) throw Error("cursor");
    const table = mode === "chats" ? whatsappChats : whatsappMessages;
    await db.delete(table).where(eq(table.id, expected[2] ?? ""));
    expect((await read(100, next)).ids).toEqual(expected.slice(3));
    await expect(read(1, "invalid")).rejects.toMatchObject({ code: "invalid_cursor" });
  });

test("eccfd2115a — each mention keeps its own latest known name even after hundreds of other messages", async () => {
  const { db, deps, user, accountId, orgId } = await number();
  const [chat] = await db.insert(whatsappChats).values({ orgId, accountId, jid: group, group: true }).returning();
  if (!chat) throw Error("chat");
  const row = () => baseMessage(orgId, accountId, chat.id);
  const people = [hidden, "000001@lid", "000002@lid"];
  await db.insert(whatsappMessages).values([
    ...people.flatMap((jid, i) =>
      ["Old", `Name ${i}`].map((senderName, j) => ({
        ...row(),
        senderName,
        senderJid: jid,
        at: new Date(+instant - 5000 + j),
      })),
    ),
    ...Array.from({ length: 305 }, () => ({ ...row(), senderName: "Regular" })),
  ]);
  for (const mentions of [[peer, ...people], [...people, peer, peer], [own, peer, ...people].reverse()]) {
    await db.insert(whatsappMessages).values({ ...row(), mentions, at: new Date(+instant + 1000) });
    const { messages } = await listWhatsAppMessages(deps, user, orgId, accountId, chat.id, { limit: 1 });
    expect(messages[0]?.mentions.map((m) => [m.jid, m.name, m.isMe])).toEqual(
      [...new Set(mentions)].map((jid) => [
        jid,
        jid === own ? "Team" : jid === peer ? "Regular" : `Name ${people.indexOf(jid)}`,
        jid === own,
      ]),
    );
  }
});

test("a reply only quotes a message from the same chat on a number", async () => {
  const { db, deps, user, accountId, orgId } = await number();
  const chats = await db
    .insert(whatsappChats)
    .values([peer, group, hidden].map((jid) => ({ orgId, accountId, jid, group: jid === group })))
    .returning();
  const originals = chats.map((c) => ({ ...baseMessage(orgId, accountId, c.id), id: uuid(), body: c.jid }));
  await db.insert(whatsappMessages).values(originals);
  for (const c of chats) {
    await db.insert(whatsappMessages).values(
      originals.map((o, i) => ({
        ...baseMessage(orgId, accountId, c.id),
        replyToWaId: o.waId,
        at: new Date(+instant + 100 - i),
      })),
    );
    const { messages } = await listWhatsAppMessages(deps, user, orgId, accountId, c.id, { limit: 3 });
    expect(messages.map((m) => [m.replyToId, m.quote?.body ?? null])).toEqual(
      originals.map((o) => (o.chatId === c.id ? [o.id, c.jid] : [null, null])),
    );
  }
});

test("fd57e2de3b — serialized typing refreshes preserve each mode and never follow stop or abort", async () => {
  for (const abort of flags)
    for (const fails of flags)
      for (const clear of flags) {
        const controller = new AbortController();
        const calls: string[] = [];
        let concurrent = 0,
          max = 0;
        const handle = startWhatsAppTyping(
          {
            async setTyping(_, input) {
              max = Math.max(max, ++concurrent);
              calls.push(!input.typing ? "paused" : input.recording ? "recording" : "typing");
              await Promise.resolve();
              concurrent--;
              if (fails) throw Error("offline");
            },
          },
          "fake",
          { chat: peer },
          { refreshMs: 0, signal: controller.signal },
        );
        await Promise.all([true, false, true].map((recording) => handle.refresh({ recording })));
        const last = handle.refresh();
        if (abort) controller.abort();
        await Promise.all([last, handle.stop({ clear }), handle.stop(), handle.refresh()]);
        expect(calls).toEqual(["typing", "recording", "typing", "recording", ...(abort || clear ? ["paused"] : [])]);
        expect(max).toBe(1);
        expect(handle.active).toBe(false);
      }
});

test("fd57e2de3b — abort during the initial typing notification also releases the handle", async () => {
  for (const recording of flags) {
    const controller = new AbortController();
    const calls: boolean[] = [];
    const handle = startWhatsAppTyping(
      {
        async setTyping(_, input) {
          calls.push(input.typing);
          controller.abort();
        },
      },
      "fake",
      { chat: peer, recording },
      { refreshMs: 0, signal: controller.signal },
    );
    expect(handle.active).toBe(false);
    await handle.stop();
    expect(calls).toEqual([true, false]);
  }
});

test("295f7b8489 — reconnect replaces exactly the instances the phone no longer holds", async () => {
  const { db, deps, user, accountId, orgId } = await number();
  for (const status of ["pending", "disconnected", "logged_out", "qr"] as const)
    for (const held of flags) {
      await db
        .update(whatsappAccounts)
        .set({ status, qrImage: "expired", qrAt: instant })
        .where(eq(whatsappAccounts.id, accountId));
      deps.gateway.loggedIn = held;
      const before = deps.gateway.calls.length;
      const view = await reconnectWhatsAppAccount(deps, user, orgId, accountId);
      expect(view.status).toBe("pending");
      expect(view.qr).toBeNull();
      const ops = deps.gateway.calls.slice(before).map((c) => c.op);
      for (const op of ["delete", "create"] as const) expect(ops.filter((x) => x === op)).toHaveLength(held ? 0 : 1);
      expect(ops.at(-1)).toBe("connect");
    }
});

test("00b62d623d — the group guard is hourly and the number guard spans a rolling day", async () => {
  const { db, deps, f, orgId, accountId } = await number();
  const [chat, other] = await db
    .insert(whatsappChats)
    .values([group, peer].map((jid) => ({ orgId, accountId, jid, group: jid === group })))
    .returning();
  if (!chat || !other) throw Error("chat");
  await db.insert(schema.whatsappGroupConfigs).values({
    chatId: chat.id,
    orgId,
    accountId,
    agentId: f.agent.id,
    autopilotMode: "autopilot",
    senderPolicy: "team_only",
  });
  const trigger = { ...baseMessage(orgId, accountId, chat.id), id: uuid() };
  await db.insert(whatsappMessages).values(trigger);
  const now = new Date(+instant + 1000);
  const sent = async (n: number, age: number, chatId = chat.id) =>
    db.insert(whatsappMessages).values(
      Array.from({ length: n }, () => ({
        ...baseMessage(orgId, accountId, chatId),
        fromMe: true,
        sentByAgentId: f.agent.id,
        status: "sent" as const,
        at: new Date(+now - age),
      })),
    );
  const check = () =>
    runGroupAutopilot(
      { ...deps, now: () => now, models: f.gateway, machines: null },
      { messageId: trigger.id, chatId: chat.id },
    );
  await sent(80, 3600000);
  await sent(500, 86400000);
  await sent(59, 3599999);
  expect(await check()).toBe("stale");
  await sent(1, 3599999);
  expect(await check()).toBe("limit");
  now.setTime(+now + 1);
  expect(await check()).toBe("stale");
  await sent(359, 86399999, other.id);
  expect(await check()).toBe("stale");
  await sent(1, 86399999, other.id);
  expect(await check()).toBe("limit");
});

test("the send queue limits active keys and preserves FIFO per key under overflow, failures and duplicate keys", async () => {
  for (const n of [1, 499, 500, 501, 701]) {
    const q = createWhatsAppSendQueue(() => 0);
    const gate = Promise.withResolvers<void>();
    const log: number[] = [];
    const phase = new Map<number, number>();
    const jobs = [0, 1, 2].flatMap((round) =>
      Array.from({ length: n }, (_, i) =>
        q.enqueue(String(i), async () => {
          if (round === 0) log.push(i);
          if (phase.get(i) !== (round ? round : undefined)) throw Error("order");
          phase.set(i, -1);
          await gate.promise;
          phase.set(i, round + 1);
          if (i % 11 === 0 && round === 1) throw Error("refused");
          return i;
        }),
      ),
    );
    await Promise.resolve();
    expect(q.size).toBe(Math.min(500, n));
    expect(log.length).toBe(q.size);
    gate.resolve();
    const results = await Promise.allSettled(jobs);
    expect(results.filter((x) => x.status === "rejected").length).toBe(Math.ceil(n / 11));
    expect(log).toEqual(Array.from({ length: n }, (_, i) => i));
    await Bun.sleep(0);
    expect(q.size).toBe(0);
  }
});

test("group participants require one unique active member for each pair of addresses, independently of order", async () => {
  const { db, deps, user, accountId, orgId } = await number();
  const other = await addMember(db, orgId, "member", "Other");
  const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, accountId));
  if (!account) throw Error("number");
  const first = "567890@lid";
  const second = "678901@lid";
  const unknown = "789012@lid";
  await db.insert(whatsappChats).values([
    { orgId, accountId, jid: peer, lid: first, memberUserId: user },
    { orgId, accountId, jid: second, lid: hidden, memberUserId: other.id },
  ]);
  const participants = [
    { jid: peer, lid: first },
    { jid: peer, lid: hidden },
    { jid: second, lid: first },
    { jid: second, lid: hidden },
    { jid: group, lid: null },
    { jid: unknown, lid: null },
    { jid: peer.replace("@", ":2@"), lid: null },
  ].map((p) => ({ ...p, isAdmin: false, isSuperAdmin: false }));
  for (const blocked of flags) {
    await db
      .update(schema.users)
      .set({ blockedAt: blocked ? new Date() : null })
      .where(eq(schema.users.id, other.id));
    const expectIds = [user, null, null, blocked ? null : other.id, null, null, user];
    for (const [i, p] of participants.entries())
      expect(await resolveGroupSenderMember(db, orgId, p)).toBe(expectIds[i] ?? null);
    for (const reverse of flags) {
      deps.gateway.groups.set(group, {
        jid: group,
        subject: "Demo",
        description: "",
        participants: reverse ? [...participants].reverse() : participants,
      });
      const info = await readGroupInfo(deps, account, { jid: group, name: "Demo" });
      expect(info.participants.map((p) => p.member?.userId ?? null)).toEqual(
        reverse ? [...expectIds].reverse() : expectIds,
      );
    }
  }
});

test("group info reads a bounded number of queries up to the participant cap", async () => {
  const { db, deps, accountId } = await number();
  const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, accountId));
  if (!account) throw Error("number");
  for (const n of [0, 1, 16, 1025]) {
    const participants = Array.from({ length: n }, (_, i) => ({
      jid: `5511920${i}@s.whatsapp.net`,
      lid: `${i}@lid`,
      isAdmin: i % 3 === 0,
      isSuperAdmin: false,
    }));
    deps.gateway.groups.set(group, { jid: group, subject: "Demo", description: "", participants });
    const { result, queries } = await countQueries(() => readGroupInfo(deps, account, { jid: group, name: "Demo" }));
    expect(result.participants.map((p) => p.jid)).toEqual(participants.slice(0, 1024).map((p) => p.jid));
    expect(queries).toBeLessThanOrEqual(3);
  }
});

test("513ec203d7 — a single workspace owns its voices, then only the installation owner's workspaces do", async () => {
  const { db, orgId, deps, user } = await number();
  expect(await ownsServerVoices(deps, orgId)).toBe(true);
  const second = await addMember(db, orgId, "member", "Member");
  const others = await db
    .insert(schema.organizations)
    .values([{ name: "Other" }, { name: "Third" }])
    .returning();
  for (const [i, org] of others.entries())
    await db
      .insert(schema.organizationMembers)
      .values({ orgId: org.id, userId: i === 0 ? user : second.id, role: "owner" });
  for (const ownerUserId of [user, second.id]) {
    await db
      .insert(schema.instanceTelemetry)
      .values({ ownerUserId })
      .onConflictDoUpdate({ target: schema.instanceTelemetry.id, set: { ownerUserId } });
    for (const [i, id] of [orgId, ...others.map((o) => o.id)].entries())
      expect(await ownsServerVoices(deps, id)).toBe((i === 2) === (ownerUserId === second.id));
  }
});

test("forwarding is explicit, a reply cannot quote a different chat", async () => {
  const { db, orgId, deps, user, accountId } = await number();
  const chats = await db
    .insert(whatsappChats)
    .values([peer, group].map((jid) => ({ orgId, accountId, jid, group: jid === group })))
    .returning();
  for (const c of chats) {
    const id = uuid();
    const source = chats.find((x) => x.id !== c.id);
    if (!source) throw Error("source");
    const m = { ...baseMessage(orgId, accountId, source.id), id };
    await db.insert(whatsappMessages).values(m);
    await expect(
      sendWhatsAppText(deps, user, orgId, accountId, { chatId: c.id, text: "Reply", replyToId: id }),
    ).rejects.toThrow();
    expect(await whatsappQuoteOf(db, { id: accountId, jid: own, lid: null }, c.jid, m.waId)).toBeNull();
  }
});

test("the gallery and transcript agree on wrapped media, dimensions and marks without exposing raw context", async () => {
  const { f, db, deps, user, accountId, orgId } = await number();
  const [chat] = await db
    .insert(whatsappChats)
    .values([
      { orgId, accountId, jid: group, group: true, lastAt: instant },
      { orgId, accountId, jid: peer, group: false, lastAt: instant },
    ])
    .returning();
  if (!chat) throw Error("chat");
  await db.insert(schema.whatsappSharedGroupRoutes).values({ orgId, accountId, chatId: chat.id });
  const { chats } = await listWhatsAppChats(deps, user, orgId, accountId);
  expect(chats.find((c) => c.group)).toMatchObject({ workspaceOrgId: orgId, workspaceName: f.org.name });
  expect(chats.find((c) => !c.group)?.workspaceOrgId).toBeUndefined();
  const pix = { brCode: "sample", amount: 23, description: "test", txid: "1", key: "example" };
  const context = "unused".repeat(3000);
  for (const kind of ["image", "video", "text"] as const)
    for (const wrapped of flags)
      for (const rule of ["welcome", "away", "keyword"]) {
        const part = { width: 80, height: 130, jpegThumbnail: context };
        const body =
          kind === "text"
            ? { extendedTextMessage: { contextInfo: { quotedMessage: context } } }
            : { [`${kind}Message`]: part };
        await db.insert(whatsappMessages).values({
          ...baseMessage(orgId, accountId, chat.id),
          kind,
          body: rule,
          media:
            kind === "text"
              ? null
              : { mimeType: kind === "image" ? "image/jpeg" : "video/mp4", fileName: null, seconds: null },
          raw: { _pix: pix, _autoRule: rule, ...(wrapped ? { ephemeralMessage: { message: body } } : body) },
        });
      }
  const { messages } = await listWhatsAppMessages(deps, user, orgId, accountId, chat.id);
  const { items } = await listWhatsAppChatMedia(deps, user, orgId, accountId, chat.id, "media");
  expect(messages).toHaveLength(18);
  expect(items).toHaveLength(12);
  expect(items).toEqual(messages.filter((m) => m.kind !== "text"));
  for (const m of messages) {
    expect(m).toMatchObject({
      autoRule: m.body,
      pix,
      file: m.kind !== "text",
      thumb: m.kind === "video",
      size: m.kind === "text" ? null : { width: 80, height: 130 },
    });
    expect(JSON.stringify(m)).not.toContain(context);
  }
});
