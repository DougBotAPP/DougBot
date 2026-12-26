import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeApprovalPortal,
  createFakeWhatsAppGateway,
  orgTopic,
  type PortalItem,
  type RealtimeEvent,
  ZimMediaError,
} from "@dougbot/adapters";
import { and, eq, inArray, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  announcePortalStages,
  bringClientNotes,
  createIssue,
  createWhatsAppAccount,
  EDITOR_FINAL_JOB,
  ensureRightHand,
  pollRelayPhoneCalls,
  queueEditorFinals,
  ROUND_NOTIFY_JOB,
  rondaChanges,
  syncEditorStages,
  syncPortalTasks,
  watchPortalAdjustments,
} from "../src";
import { tieSentCards } from "../src/approval-portal-reviews";
import { callLine, type RunCall, triedLines } from "../src/continuation";
import { cutText, cutTextEnd } from "../src/format";
import { createRelayVoice } from "../src/live-voice-wallet";
import { restoreVanishedCards } from "../src/portal-card-keep";
import { seeWhatsAppFiles } from "../src/whatsapp/files";
import { createWhatsAppToolSource } from "../src/whatsapp/tools";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const PNG_1X1 = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

/** Reference implementation of `oneLineHeadTail` for exact parity verification against the indexed matcher. */
function referenceHeadTail(text: string, max: number, reply: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const trimmed = reply.trim();
  const half = Math.floor((4000 - 20) / 2);
  const part =
    trimmed.length <= 4000 ? trimmed : `${cutText(trimmed, half)}\n[… omitted …]\n${cutTextEnd(trimmed, half)}`;
  const draft = part.replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ");
  let best = -1;
  let length = 23;
  for (let i = 0; i + length < draft.length; i += 8) {
    const at = flat.indexOf(draft.slice(i, i + length + 1));
    if (at < 0) continue;
    best = at;
    length++;
    while (length < 160 && i + length < draft.length && draft[i + length] === flat[at + length]) length++;
    if (length === 160) break;
  }
  const start = Math.max(0, Math.min(flat.length - 224, best + Math.floor(length / 2) - 112));
  const passage = best < 0 ? "" : cutText(flat.slice(start).replace(/^[\uDC00-\uDFFF]/, ""), 224);
  const side = Math.floor((max - passage.length - (passage ? 6 : 3)) / 2);
  return [cutText(flat, side).trimEnd(), passage.trim(), cutTextEnd(flat, side).trimStart()]
    .filter(Boolean)
    .join(" … ");
}

describe("portal sync, keep, rounds, editor delivery, wallet sweep, phone calls, whatsapp, ronda, continuation perf & parity", () => {
  test("syncPortalTasks bulk-creates, bulk-updates, stays idempotent, isolates errors, and batches watch/announce", async () => {
    f = await setup();
    await ensureRightHand(f.db, f.org.id);
    const deps = { db: f.db, pubsub: f.pubsub };
    const portal = createFakeApprovalPortal();
    const week = await portal.createList("acme", "SEMANA 01/12 a 07/12");
    const cards: Awaited<ReturnType<typeof portal.createCard>>[] = [];
    for (let i = 0; i < 10; i++) {
      cards.push(
        await portal.createCard(i < 5 ? "acme" : "beta", {
          title: `Post ${i + 1}`,
          description: `Brief ${i + 1}`,
          produceOn: `2026-12-${String(i + 1).padStart(2, "0")}`,
          list: i < 5 ? week.id : null,
          order: i,
          members: [f.agent.id],
        }),
      );
    }
    // Include one invalid blank-title card to verify per-card error isolation.
    await portal.createCard("acme", { title: "   " });

    const orgEvents: RealtimeEvent[] = [];
    const unsub = f.pubsub.subscribe(orgTopic(f.org.id), (e) => orgEvents.push(e));
    const createStmts = await statementsDuring(() => syncPortalTasks(deps, portal, f!.org.id));
    unsub();

    // Bulk creation uses bounded SQL rather than ~25 queries per card.
    expect(createStmts.length).toBeLessThanOrEqual(24);
    const createdIssues = await f.db.select().from(schema.issues).where(eq(schema.issues.orgId, f.org.id));
    expect(createdIssues).toHaveLength(10);
    expect(createdIssues.map((i) => i.number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(
      orgEvents.filter((e) => e.type === "org.broadcast" && (e.event as { type?: string }).type === "issue.created"),
    ).toHaveLength(10);

    const outboxJobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, "search.index")));
    expect(outboxJobs).toHaveLength(10);

    // Re-sync with nothing changed is 100% idempotent (0 writes, 0 changes).
    const resync = await syncPortalTasks(deps, portal, f.org.id);
    expect(resync).toEqual({ created: 0, toTasks: 0, toCards: 0, changes: [] });

    // Bulk update titles on all 10 cards in one pass.
    for (let i = 0; i < 10; i++) {
      await portal.updateCard(cards[i]!.id, { title: `Post rev ${i + 1}` });
    }
    const updateStmts = await statementsDuring(async () => {
      const res = await syncPortalTasks(deps, portal, f!.org.id);
      expect(res.toTasks).toBe(10);
    });
    expect(updateStmts.length).toBeLessThanOrEqual(24);

    // watchPortalAdjustments marks all stalled tasks in one bulk UPDATE.
    const atNoon = new Date("2026-12-27T15:00:00Z");
    const oldAt = new Date(atNoon.getTime() - 3 * 3600_000).toISOString();
    for (const row of createdIssues) {
      const src = row.source as Record<string, unknown>;
      const synced = (src.synced ?? {}) as Record<string, unknown>;
      const card = (synced.card ?? {}) as Record<string, unknown>;
      await f.db
        .update(schema.issues)
        .set({ source: { ...src, synced: { ...synced, card: { ...card, stage: "adjusting" } }, asked: { at: oldAt } } })
        .where(eq(schema.issues.id, row.id));
    }
    const watchStmts = await statementsDuring(async () => {
      const count = await watchPortalAdjustments(deps, f!.org.id, atNoon);
      expect(count).toBe(10);
    });
    const issueUpdates = watchStmts.filter((s) => /^update\s+"?issues"?/i.test(s.trim()));
    expect(issueUpdates).toHaveLength(1);

    // announcePortalStages hoists org channel & handle lookups and bulk-updates asked.at.
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    await f.db
      .update(schema.organizationMembers)
      .set({ handle: "bia" })
      .where(eq(schema.organizationMembers.userId, member.id));
    const changes = createdIssues.slice(0, 5).map((t) => ({
      issueId: t.id,
      number: t.number,
      client: "acme",
      cardId: (t.source as { cardId: string }).cardId,
      title: t.title,
      kind: "reel",
      from: "approval" as const,
      to: "adjusting" as const,
      assignee: { type: "person" as const, id: member.id },
      link: "https://portal.example/p",
      holder: null,
    }));
    const annStmts = await statementsDuring(() => announcePortalStages(deps, f!.org.id, changes));
    const askedUpdates = annStmts.filter((s) => /^update\s+"?issues"?.*asked/i.test(s.replace(/\s+/g, " ")));
    expect(askedUpdates.length).toBeLessThanOrEqual(1);
    const channelScans = annStmts.filter((s) =>
      /select\s+"id",\s+"name",\s+"display_name"\s+from\s+"channels"/i.test(s.replace(/\s+/g, " ")),
    );
    expect(channelScans).toHaveLength(1);
  });

  test("restoreVanishedCards filters in SQL in steady state and bulk-recovers vanished cards", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const portal = createFakeApprovalPortal();
    const week = await portal.createList("aurora", "SEMANA 01/12 a 07/12");
    const cards: Awaited<ReturnType<typeof portal.createCard>>[] = [];
    for (let i = 0; i < 20; i++) {
      cards.push(
        await portal.createCard("aurora", {
          title: `Card ${i}`,
          description: "Long description ".repeat(200),
          list: week.id,
          order: i,
        }),
      );
    }
    await syncPortalTasks(deps, portal, f.org.id);

    const allCardsSteady = await portal.cards();
    const allItems = await portal.items();
    const steadyStmts = await statementsDuring(async () => {
      const n = await restoreVanishedCards(
        { db: f!.db, pubsub: f!.pubsub, writer: { type: "person", userId: f!.owner.id } },
        portal,
        f!.org.id,
        allCardsSteady,
        allItems,
      );
      expect(n).toBe(0);
    });
    expect(steadyStmts).toHaveLength(1);

    for (let i = 0; i < 8; i++) await portal.deleteCard(cards[i]!.id);
    const allCardsMissing = await portal.cards();
    const recoverStmts = await statementsDuring(async () => {
      const n = await restoreVanishedCards(
        { db: f!.db, pubsub: f!.pubsub, writer: { type: "person", userId: f!.owner.id } },
        portal,
        f!.org.id,
        allCardsMissing,
        allItems,
      );
      expect(n).toBe(8);
    });
    expect(recoverStmts).toHaveLength(2);
    expect(await portal.cards("aurora")).toHaveLength(20);
  });

  test("bringClientNotes, syncEditorStages, queueEditorFinals, and tieSentCards run in bounded bulk SQL", async () => {
    f = await setup();
    const items: PortalItem[] = [];
    const cards: { id: string; item: string; task: string; client: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const task = await createIssue({ db: f.db }, { type: "person", userId: f.owner.id }, f.org.id, {
        title: `Task ${i}`,
        source: { type: "portal", client: "acme", cardId: `card-${i}` },
      });
      await f.db
        .update(schema.issues)
        .set({
          source: { type: "portal", client: "acme", cardId: `card-${i}`, synced: { card: { stage: "approved" } } },
        })
        .where(eq(schema.issues.id, task.id));
      await f.db.insert(schema.videoReviews).values({
        orgId: f.org.id,
        channelId: f.general.id,
        taskId: task.id,
        title: `Rev ${i}`,
        client: "acme",
        portalClient: "acme",
        portalCard: `card-${i}`,
        senderUserId: f.owner.id,
        status: "approved",
        version: 1,
        medium: "video",
        portalVersions: { "1": 1 },
      });
      cards.push({ id: `card-${i}`, item: `item-${i}`, task: task.id, client: "acme" });
      items.push({
        client: "acme",
        id: `item-${i}`,
        title: `Rev ${i}`,
        type: "reel",
        status: "adjust_requested",
        scheduledFor: null,
        publishedAt: null,
        createdAt: null,
        updatedAt: null,
        editor: null,
        caption: "",
        files: 1,
        video: true,
        version: 1,
        missing: [],
        released: false,
        lastNote: null,
        postUrl: null,
        link: `https://portal.example/p/${i}`,
        clientNotes: Array.from({ length: 4 }, (_, k) => ({
          id: `note-${i}-${k}`,
          version: 1,
          atSeconds: k * 2,
          page: null,
          x: null,
          y: null,
          text: `Nota ${k}`,
          by: "Cliente",
          files: [],
          at: new Date().toISOString(),
        })),
      });
    }

    // tieSentCards: 2 SQL for 10 cards
    const tieStmts = await statementsDuring(async () => {
      expect(await tieSentCards(f!.db, f!.org.id, cards)).toBe(10);
    });
    expect(tieStmts).toHaveLength(2);

    // syncEditorStages: 2 SQL for 10 reviews
    const stageStmts = await statementsDuring(async () => {
      expect(await syncEditorStages(f!.db, f!.org.id, items)).toBe(10);
    });
    expect(stageStmts).toHaveLength(2);

    // bringClientNotes first sync: 6 SQL for 40 notes + 10 rounds + 10 outbox
    const firstNotesStmts = await statementsDuring(async () => {
      expect(await bringClientNotes(f!.db, f!.org.id, items)).toBe(40);
    });
    expect(firstNotesStmts.length).toBeLessThanOrEqual(6);
    const roundJobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, ROUND_NOTIFY_JOB)));
    expect(roundJobs).toHaveLength(10);

    // bringClientNotes steady re-sync: 2 SQL, 0 brought
    const steadyNotesStmts = await statementsDuring(async () => {
      expect(await bringClientNotes(f!.db, f!.org.id, items)).toBe(0);
    });
    expect(steadyNotesStmts).toHaveLength(2);

    // Move delivery stage back to approved and queueEditorFinals: 3 SQL for 10 finals
    const approvedItems = items.map((it) => ({ ...it, status: "approved" as const }));
    await syncEditorStages(f.db, f.org.id, approvedItems);
    const finalStmts = await statementsDuring(async () => {
      expect(await queueEditorFinals(f!.db, f!.org.id)).toBe(10);
    });
    expect(finalStmts).toHaveLength(3);
    const finalJobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, EDITOR_FINAL_JOB)));
    expect(finalJobs).toHaveLength(10);
  });

  test("live-voice-wallet sweep() settles lost + unpaid sessions in 4 SQL queries with parity", async () => {
    f = await setup();
    const nowMs = Date.now();
    const old = new Date(nowMs - 5 * 60_000);
    const instId = Bun.randomUUIDv7();
    const lostHouse = Array.from({ length: 12 }, (_, i) => ({
      installationId: instId,
      wallet: i === 11 ? "wallet-refused" : `w-${i % 3}`,
      key: Bun.randomUUIDv7(),
      service: "house-voice",
      maxSeconds: 600,
      startedAt: old,
      watchedAt: old,
      seconds: 60,
      heldCredits: 100,
    }));
    const unpaidHouse = Array.from({ length: 5 }, (_, i) => ({
      installationId: instId,
      wallet: `w-${i % 3}`,
      key: Bun.randomUUIDv7(),
      service: "house-voice",
      maxSeconds: 600,
      startedAt: old,
      watchedAt: old,
      endedAt: new Date(nowMs - 60_000),
      seconds: 30,
      heldCredits: 50,
    }));
    await f.db.insert(schema.walletRelaySessions).values([...lostHouse, ...unpaidHouse]);

    const voice = createRelayVoice({
      db: f.db,
      houseKey: "k",
      openaiKey: null,
      openHouse: (() => {
        throw new Error("unused");
      }) as never,
      openSideband: null,
      media: {
        catalog: async () => ({ calls: { "qwen-live": { creditsPerMinute: 60 } } }),
        chargeCall: async (wallet: string, req: { seconds: number }) => {
          if (wallet === "wallet-refused") {
            throw new ZimMediaError("bad wallet", 422, "bad_wallet");
          }
          return { credits: req.seconds, unpaid: 0, balance: 1000 };
        },
      } as never,
      charges: {
        creditsFor: async () => 10,
        charge: async () => {},
        reserve: async () => null,
        noteBalance: () => {},
      } as never,
      now: () => nowMs,
      retryMs: 0,
    });

    const stmts = await statementsDuring(async () => {
      const settled = await voice.sweep();
      expect(settled).toBe(17);
    });
    expect(stmts).toHaveLength(4);

    const rows = await f.db.select().from(schema.walletRelaySessions);
    const charged = rows.filter((r) => r.chargedAt !== null);
    const failed = rows.filter((r) => r.failedAt !== null);
    expect(charged).toHaveLength(16);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.heldCredits).toBe(0);
  });

  test("pollRelayPhoneCalls folds contiguous non-report events, preserves report semantics, and bulk-clears expired", async () => {
    f = await setup();
    const callA = Bun.randomUUIDv7();
    const callB = Bun.randomUUIDv7();
    await f.db.insert(schema.phoneCalls).values([
      {
        id: callA,
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        to: "+5511999990001",
        brief: "Follow up A",
        hookHash: "ha",
        providerCallId: "rc-a",
        relayEventSeq: 0,
      },
      {
        id: callB,
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        to: "+5511999990002",
        brief: "Follow up B",
        hookHash: "hb",
        providerCallId: "rc-b",
        relayEventSeq: 0,
      },
    ]);
    const past = new Date(Date.now() - 3600_000);
    for (let i = 0; i < 5; i++) {
      const m = await addMember(f.db, f.org.id, "member", `Member ${i}`);
      await f.db.insert(schema.personPhones).values({
        userId: m.id,
        number: `+551188888000${i}`,
        verifyRelayId: Bun.randomUUIDv7(),
        verifyRelayOrg: f.org.id,
        verifyHookHash: `vh-${i}`,
        verifyExpiresAt: past,
      });
    }

    const deps = {
      db: f.db,
      pubsub: f.pubsub,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://doug.example",
      relay: {
        request: async (_orgId: string, path: string) => {
          if (path.includes("rc-a")) {
            return new Response(
              JSON.stringify({
                ended: false,
                events: [
                  { seq: 1, kind: "event", payload: { type: "answered" } },
                  { seq: 2, kind: "event", payload: { type: "line", line: { who: "person", text: "Alô?" } } },
                  { seq: 3, kind: "event", payload: { type: "line", line: { who: "agent", text: "Olá!" } } },
                  { seq: 4, kind: "event", payload: { type: "wrapping_up" } },
                ],
              }),
              { status: 200 },
            );
          }
          if (path.includes("rc-b")) {
            return new Response(
              JSON.stringify({
                ended: true,
                events: [
                  { seq: 1, kind: "event", payload: { type: "answered" } },
                  { seq: 2, kind: "event", payload: { type: "line", line: { who: "person", text: "Fechado" } } },
                  { seq: 3, kind: "report", payload: { status: "ended", seconds: 42, credits: 10 } },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ capabilities: ["live"] }), { status: 200 });
        },
      },
    };

    const stmts = await statementsDuring(async () => {
      const applied = await pollRelayPhoneCalls(deps as never);
      expect(applied).toBe(7);
    });
    // Bulk clear of 5 expired verifications should be 1 UPDATE on person_phones.
    const phoneClears = stmts.filter((s) => /^update\s+"?person_phones"?/i.test(s.trim()));
    expect(phoneClears).toHaveLength(1);

    const [rowA, rowB] = await f.db
      .select()
      .from(schema.phoneCalls)
      .where(inArray(schema.phoneCalls.id, [callA, callB]));
    const byId = new Map([rowA, rowB].filter(Boolean).map((r) => [r!.id, r!]));
    expect(byId.get(callA)).toMatchObject({
      status: "wrapping_up",
      relayEventSeq: 4,
      lines: [
        { who: "person", text: "Alô?" },
        { who: "agent", text: "Olá!" },
      ],
    });
    expect(byId.get(callB)).toMatchObject({
      status: "ended",
      relayEventSeq: 3,
      seconds: 42,
      credits: 10,
      lines: [{ who: "person", text: "Fechado" }],
    });
    expect(byId.get(callB)?.endedAt).not.toBeNull();

    const remainingPending = await f.db.select().from(schema.personPhones);
    expect(remainingPending.every((p) => p.verifyRelayId === null)).toBe(true);
  });

  test("seeWhatsAppFiles merges lastOut, resolves model once across album, and bulk-updates seen", async () => {
    f = await setup();
    const gateway = createFakeWhatsAppGateway();
    gateway.downloadMedia = async () => ({ bytes: PNG_1X1, mimeType: "image/png" });
    const waDeps = {
      db: f.db,
      gateway,
      keyWrappers: [f.keyWrapper],
      pubsub: f.pubsub,
      hookBase: "http://agentes:3000",
    };
    const account = await createWhatsAppAccount(waDeps, f.owner.id, f.org.id, { label: "Vendas" });
    await f.db
      .update(schema.whatsappAccounts)
      .set({ status: "connected", jid: "5511911112222@s.whatsapp.net" })
      .where(eq(schema.whatsappAccounts.id, account.id));
    const [connected] = await f.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, account.id));
    const [chat] = await f.db
      .insert(schema.whatsappChats)
      .values({ orgId: f.org.id, accountId: account.id, jid: "5511999990000@s.whatsapp.net", name: "Cliente" })
      .returning();

    const base = Date.now() - 30_000;
    await f.db.insert(schema.whatsappMessages).values(
      Array.from({ length: 4 }, (_, i) => ({
        orgId: f!.org.id,
        accountId: account.id,
        chatId: chat!.id,
        waId: `wa-album-${i}`,
        fromMe: false,
        senderJid: "5511999990000@s.whatsapp.net",
        kind: "image",
        body: `Foto ${i}`,
        media: { mimeType: "image/png", fileName: null, seconds: null },
        raw: { imageMessage: { mimetype: "image/png", mediaKey: "a2V5" } },
        status: "received" as const,
        at: new Date(base + i * 1000),
      })),
    );

    let smallCalls = 0;
    const agent = { ...f.agent, brain: "plan" as const };
    const stmts = await statementsDuring(async () => {
      const seen = await seeWhatsAppFiles(
        {
          ...waDeps,
          smallModel: async () => {
            smallCalls++;
            return "fake/small";
          },
          models: {
            stream: async () => ({ text: "unused", stopReason: "end_turn" }) as never,
            complete: async () => ({ text: "Produto na mesa", stopReason: "end_turn" }) as never,
          },
        },
        connected!,
        chat!,
        agent,
      );
      expect(seen).toBe(4);
    });
    expect(smallCalls).toBe(1);
    expect(stmts).toHaveLength(2);
    const msgs = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.chatId, chat!.id));
    expect(msgs.every((m) => m.seen === "Produto na mesa")).toBe(true);
  });

  test("whatsapp_read and whatsapp_search omit raw column from SQL projection", async () => {
    f = await setup();
    const gateway = createFakeWhatsAppGateway();
    const waDeps = {
      db: f.db,
      gateway,
      keyWrappers: [f.keyWrapper],
      pubsub: f.pubsub,
      hookBase: "http://agentes:3000",
    };
    const account = await createWhatsAppAccount(waDeps, f.owner.id, f.org.id, { label: "Suporte" });
    await f.db
      .update(schema.whatsappAccounts)
      .set({ agentId: f.agent.id, status: "connected" })
      .where(eq(schema.whatsappAccounts.id, account.id));
    const [chat] = await f.db
      .insert(schema.whatsappChats)
      .values({
        orgId: f.org.id,
        accountId: account.id,
        jid: "5511988887777@s.whatsapp.net",
        name: "Carlos",
        lastAt: new Date(),
      })
      .returning();
    await f.db.insert(schema.whatsappMessages).values({
      orgId: f.org.id,
      accountId: account.id,
      chatId: chat!.id,
      waId: "wa-thumb-1",
      fromMe: false,
      senderJid: "5511988887777@s.whatsapp.net",
      kind: "image",
      body: "Comprovante enviado",
      raw: { message: { imageMessage: { jpegThumbnail: "X".repeat(32_000) } } },
      status: "received",
      at: new Date(),
    });

    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: Bun.randomUUIDv7(),
      background: false,
    };
    const tools = await createWhatsAppToolSource(waDeps).tools(ctx as never);
    const readT = tools.find((t) => t.name === "whatsapp_read")!;
    const searchT = tools.find((t) => t.name === "whatsapp_search")!;

    const readStmts = await statementsDuring(async () => {
      const res = await readT.execute({ conversation: chat!.id }, ctx as never);
      expect(res.isError).not.toBe(true);
      expect(res.content).toContain("Comprovante enviado");
    });
    const msgReads = readStmts.filter((s) => /from\s+"?whatsapp_messages"?/i.test(s));
    expect(msgReads).toHaveLength(1);
    expect(msgReads[0]).not.toMatch(/\braw\b/i);

    const searchStmts = await statementsDuring(async () => {
      const res = await searchT.execute({ query: "Comprovante" }, ctx as never);
      expect(res.isError).not.toBe(true);
      expect(res.content).toContain("Comprovante enviado");
    });
    const msgSearches = searchStmts.filter((s) => /from\s+"?whatsapp_messages"?/i.test(s));
    expect(msgSearches).toHaveLength(1);
    expect(msgSearches[0]).not.toMatch(/\braw\b/i);
  });

  test("rondaChanges omits issue description and kanban to_jsonb while preserving signals", async () => {
    f = await setup();
    const now = new Date();
    const since = new Date(now.getTime() - 3600_000);
    await f.db.insert(schema.issues).values({
      orgId: f.org.id,
      number: 1,
      title: "Entregar campanha",
      description: "Corpo grande ".repeat(500),
      status: "in_progress",
      dueDate: new Date(now.getTime() - 24 * 3600_000).toISOString().slice(0, 10),
      createdByType: "person",
      createdById: f.owner.id,
      createdAt: new Date(now.getTime() - 48 * 3600_000),
      updatedAt: new Date(now.getTime() - 5 * 3600_000),
    });
    const [board] = await f.db
      .insert(schema.kanbanBoards)
      .values({ orgId: f.org.id, name: "Vendas", createdByType: "person", createdById: f.owner.id })
      .returning();
    const [list] = await f.db
      .insert(schema.kanbanLists)
      .values({ orgId: f.org.id, boardId: board!.id, name: "Proposta", staleAfterHours: 12 })
      .returning();
    await f.db.insert(schema.kanbanCards).values({
      orgId: f.org.id,
      boardId: board!.id,
      listId: list!.id,
      title: "Proposta ACME",
      description: "Notas ".repeat(300),
      createdByType: "person",
      createdById: f.owner.id,
      stageEnteredAt: new Date(now.getTime() - 18 * 3600_000),
      updatedAt: new Date(now.getTime() - 18 * 3600_000),
    });

    let changes: Awaited<ReturnType<typeof rondaChanges>> | undefined;
    const stmts = await statementsDuring(async () => {
      changes = await rondaChanges(f!.db, {
        orgId: f!.org.id,
        agentId: f!.agent.id,
        personId: f!.owner.id,
        since,
        now,
      });
    });
    expect(changes?.count).toBeGreaterThanOrEqual(2);
    expect(changes?.text).toContain("Entregar campanha");
    expect(changes?.text).toContain("Proposta ACME");
    const issueSelects = stmts.filter((s) => /from\s+"?issues"?/i.test(s));
    for (const s of issueSelects) expect(s).not.toMatch(/"description"/i);
    const kanbanSelects = stmts.filter((s) => /from\s+kanban_cards/i.test(s));
    expect(kanbanSelects.length).toBeGreaterThanOrEqual(1);
    for (const s of kanbanSelects) expect(s).not.toMatch(/to_jsonb/i);
  });

  test("continuation triedLines/callLine matches reference oneLineHeadTail bit-for-bit across edge cases", () => {
    const cases: { name: string; content: string; reply: string }[] = [
      { name: "empty reply", content: "A".repeat(2000), reply: "" },
      { name: "short reply < 24", content: "Hello world ".repeat(200), reply: "Hello world short" },
      {
        name: "exact 24-char boundary at various offsets",
        content: `${"x".repeat(501)}ExactMatch24Characters!!${"y".repeat(500)}`,
        reply: "01234567ExactMatch24Characters!! tail",
      },
      {
        name: "160-char max match early stop",
        content: `${"a".repeat(800)}${"TheQuickBrownFoxJumpsOverTheLazyDog12345".repeat(5)}${"b".repeat(800)}`,
        reply: `Prefix__${"TheQuickBrownFoxJumpsOverTheLazyDog12345".repeat(5)} suffix`,
      },
      {
        name: "tie-break where earlier flat occurrence is shorter than later occurrence",
        content: `${"p".repeat(200)}SharedPrefix24CharsHere!SHORT${"q".repeat(400)}SharedPrefix24CharsHere!MUCH_LONGER_MATCH_TEXT_HERE${"r".repeat(200)}`,
        reply: "SharedPrefix24CharsHere!MUCH_LONGER_MATCH_TEXT_HERE and more words",
      },
      {
        name: "URL stripped from reply before matching",
        content: `${"m".repeat(500)}Pricing table starts at $49 per seat monthly${"n".repeat(500)}`,
        reply: "See https://example.com/very/long/url/path Pricing table starts at $49 per seat monthly.",
      },
      {
        name: "surrogate pairs / emojis around match boundary",
        content: `${"🚀".repeat(300)}Preço especial confirmado R$ 1.299,00 para anual${"✨".repeat(300)}`,
        reply: "Confirmei: Preço especial confirmado R$ 1.299,00 para anual hoje.",
      },
    ];

    // Also test 120 deterministic pseudo-random cases at every offset mod 16 and mod 8!
    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const alpha = "abcdefghij0123456789 .,;:-_";
    const mkStr = (len: number) => {
      let s = "";
      for (let i = 0; i < len; i++) s += alpha[Math.floor(rand() * alpha.length)];
      return s;
    };
    for (let k = 0; k < 120; k++) {
      const content = mkStr(600 + Math.floor(rand() * 1400));
      let reply = mkStr(80 + Math.floor(rand() * 300));
      if (k % 3 !== 0) {
        const at = Math.floor(rand() * (content.length - 80));
        const len = 24 + Math.floor(rand() * 60);
        const ins = Math.floor(rand() * (reply.length - 1));
        reply = reply.slice(0, ins) + content.slice(at, at + len) + reply.slice(ins);
      }
      cases.push({ name: `fuzz-${k}`, content, reply });
    }

    for (const c of cases) {
      const expected = `web_fetch(https://example.com) → ${referenceHeadTail(c.content, 360, c.reply)}`;
      const actualSingle = callLine(
        "web_fetch",
        { url: "https://example.com" },
        { content: c.content, isError: false },
        c.reply,
        360,
      );
      expect(actualSingle, c.name).toBe(expected);
      const calls: RunCall[] = [
        { name: "web_fetch", input: { url: "https://example.com" }, result: { content: c.content, isError: false } },
      ];
      expect(triedLines(calls, [], c.reply)[0], `${c.name} via triedLines`).toBe(expected);
    }
  });
});
