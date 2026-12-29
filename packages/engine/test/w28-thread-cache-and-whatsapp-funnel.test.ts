import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, createMemoryPubSub } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  appendChannelLatestView,
  CACHE_TOPIC,
  ConflictError,
  caches,
  clearCaches,
  createBoard,
  createWhatsAppAccount,
  enableCaches,
  evictLatestWithout,
  ForbiddenError,
  handleWhatsAppEvent,
  insertMessage,
  listMessages,
  messageView,
  NotFoundError,
  rememberChannelLatestOrg,
  saveWhatsAppFunnelStages,
  shareCacheInvalidations,
  ValidationError,
  type WhatsAppDeps,
  whatsAppFunnel,
} from "../src";
import { publishMessageCreated } from "../src/events";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  await f?.close();
  f = undefined;
});

function must<T>(value: T | undefined, label = "value"): T {
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function setupConnectedWhatsApp(fixture: Fixture) {
  const gateway = createFakeWhatsAppGateway();
  const deps: WhatsAppDeps = {
    db: fixture.db,
    gateway,
    keyWrappers: [fixture.keyWrapper],
    pubsub: fixture.pubsub,
    hookBase: "http://localhost:3000",
  };
  const account = await createWhatsAppAccount(deps, fixture.owner.id, fixture.org.id, { label: "Comercial" });
  const secret = must(gateway.last("connect")?.webhookUrl.split("/").at(-1), "webhook secret");
  await handleWhatsAppEvent(deps, secret, {
    event: "Connected",
    data: { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "Loja" },
    instanceId: "instance-1",
  });
  return { deps, account };
}

describe("channelLatest thread reply guard and O(1) org map eviction", () => {
  test("thread replies never evict warm channelLatest cache or broadcast cross-replica invalidations", async () => {
    const fixture = await setup({});
    f = fixture;
    enableCaches(true);
    clearCaches();

    const pubsub = createMemoryPubSub();
    const invalidations: unknown[] = [];
    pubsub.subscribe(CACHE_TOPIC, (event) => {
      invalidations.push(event);
    });
    const stop = shareCacheInvalidations(pubsub);
    try {
      const root = await insertMessage(fixture.db, {
        orgId: fixture.org.id,
        channelId: fixture.general.id,
        author: { type: "person", userId: fixture.owner.id },
        body: "Top-level root message",
      });

      // Warm caches.channelLatest with top-level page.
      const initial = await listMessages(fixture.db, fixture.owner.id, fixture.org.id, fixture.general.id);
      expect(initial.map((m) => m.body)).toEqual(["Top-level root message"]);
      const cacheKey = `${fixture.org.id}:${fixture.general.id}`;
      expect(caches.channelLatest.get(cacheKey)).toBeDefined();
      invalidations.length = 0;

      // Publish 50 thread replies: channelLatest must stay warm with zero invalidations.
      for (let i = 0; i < 50; i++) {
        const reply = await insertMessage(fixture.db, {
          orgId: fixture.org.id,
          channelId: fixture.general.id,
          threadId: root.id,
          author: { type: "person", userId: fixture.owner.id },
          body: `Thread reply ${i}`,
        });
        await publishMessageCreated(pubsub, messageView(reply), { orgId: fixture.org.id });
        expect(caches.channelLatest.get(cacheKey)).toBeDefined();
      }
      expect(invalidations).toHaveLength(0);

      // Reading the top-level channel page hits warm cache with zero DB queries for messages.
      const readStatements = await statementsDuring(async () => {
        const page = await listMessages(fixture.db, fixture.owner.id, fixture.org.id, fixture.general.id);
        expect(page.map((m) => m.body)).toEqual(["Top-level root message"]);
      });
      expect(readStatements.filter((q) => q.includes("messages"))).toHaveLength(0);

      // A top-level message appended via write-through keeps the entry warm without a second eviction.
      const plainTop = await insertMessage(fixture.db, {
        orgId: fixture.org.id,
        channelId: fixture.general.id,
        author: { type: "person", userId: fixture.owner.id },
        body: "Write-through top-level",
      });
      const plainView = messageView(plainTop);
      appendChannelLatestView(fixture.org.id, fixture.general.id, plainView);
      const countAfterAppend = invalidations.length;
      await publishMessageCreated(pubsub, plainView, { orgId: fixture.org.id });
      expect(caches.channelLatest.get(cacheKey)).toBeDefined();
      expect(invalidations).toHaveLength(countAfterAppend);

      // A top-level message posted without write-through STILL evicts channelLatest and broadcasts invalidation.
      const routineTop = await insertMessage(fixture.db, {
        orgId: fixture.org.id,
        channelId: fixture.general.id,
        author: { type: "agent", agentId: fixture.agent.id, runId: null, hop: 1, stretchId: null },
        body: "Routine top-level report",
      });
      await publishMessageCreated(pubsub, messageView(routineTop), { orgId: fixture.org.id });
      expect(caches.channelLatest.get(cacheKey)).toBeUndefined();
      expect(invalidations).toHaveLength(countAfterAppend + 1);

      const refreshed = await listMessages(fixture.db, fixture.owner.id, fixture.org.id, fixture.general.id);
      expect(refreshed.map((m) => m.body)).toEqual([
        "Top-level root message",
        "Write-through top-level",
        "Routine top-level report",
      ]);
    } finally {
      stop();
    }
  });

  test("rememberChannelLatestOrg evicts only the oldest entry at cap instead of wiping the whole map", () => {
    enableCaches(true);
    clearCaches();

    const orgId = "org-lru";
    // Fill map to exact cap (10,000 entries): ch-0 .. ch-9999.
    for (let i = 0; i < 10_000; i++) {
      rememberChannelLatestOrg(orgId, `ch-${i}`);
    }
    // Refresh ch-0 so it moves to the most-recent position; ch-1 becomes the oldest idle entry.
    rememberChannelLatestOrg(orgId, "ch-0");

    // Overflow past cap by 25 new channels: only ch-1 .. ch-25 should be evicted.
    for (let i = 10_000; i < 10_025; i++) {
      rememberChannelLatestOrg(orgId, `ch-${i}`);
    }

    const tracked = ["ch-0", "ch-1", "ch-25", "ch-26", "ch-9999", "ch-10024"];
    for (const cid of tracked) {
      caches.channelLatest.set(`${orgId}:${cid}`, { views: [{ id: "m-old" }], complete: true });
    }
    for (const cid of tracked) {
      evictLatestWithout(cid, "m-new");
    }

    // Refreshed hot channel, surviving recent channels, and newly inserted channels must all still evict.
    expect(caches.channelLatest.get(`${orgId}:ch-0`)).toBeUndefined();
    expect(caches.channelLatest.get(`${orgId}:ch-26`)).toBeUndefined();
    expect(caches.channelLatest.get(`${orgId}:ch-9999`)).toBeUndefined();
    expect(caches.channelLatest.get(`${orgId}:ch-10024`)).toBeUndefined();

    // The oldest idle entries evicted past the 10,000 cap no longer have org mappings.
    expect(caches.channelLatest.get(`${orgId}:ch-1`)).toBeDefined();
    expect(caches.channelLatest.get(`${orgId}:ch-25`)).toBeDefined();
  });
});

describe("whatsAppFunnel deferred adOrigin read path", () => {
  test("defers adOrigin to page_rows on non-ad/non-search queries and preserves exact parity across all filters", async () => {
    const fixture = await setup({});
    f = fixture;
    const { account } = await setupConnectedWhatsApp(fixture);

    const now = Date.now();
    const baseTime = now - 7 * 24 * 3600_000;

    // 55 eligible leads + 4 ineligible chats (group, ignored, member, outbound-only).
    const chatValues: (typeof schema.whatsappChats.$inferInsert)[] = [];
    for (let i = 0; i < 55; i++) {
      const isDue = i < 4;
      const isFutureFollowUp = i >= 4 && i < 8;
      const isProposal = i >= 8 && i < 18;
      const isWon = i >= 18 && i < 20;
      const deal = isDue
        ? {
            version: Bun.randomUUIDv7(),
            stage: "negotiation",
            amountCents: 1000 * (i + 1),
            proposal: "P",
            nextStep: "Call",
            followUpAt: new Date(now - (4 - i) * 60_000).toISOString(),
            closedAt: null,
          }
        : isFutureFollowUp
          ? {
              version: Bun.randomUUIDv7(),
              stage: "negotiation",
              amountCents: 2500,
              proposal: "P",
              nextStep: "Wait",
              followUpAt: new Date(now + (i + 1) * 3600_000).toISOString(),
              closedAt: null,
            }
          : isProposal
            ? {
                version: Bun.randomUUIDv7(),
                stage: "proposal",
                amountCents: 5000,
                proposal: "Proposta",
                nextStep: "",
                followUpAt: null,
                closedAt: null,
              }
            : isWon
              ? {
                  version: Bun.randomUUIDv7(),
                  stage: "won",
                  amountCents: 12000,
                  proposal: "Fechado",
                  nextStep: "",
                  followUpAt: null,
                  closedAt: new Date(now - 10_000).toISOString(),
                }
              : null;

      chatValues.push({
        orgId: fixture.org.id,
        accountId: account.id,
        name: `Contato ${String(i).padStart(2, "0")}`,
        jid: `55119${String(10000000 + i)}@s.whatsapp.net`,
        lastAt: new Date(baseTime + i * 60_000),
        deal,
      });
    }
    chatValues.push(
      {
        orgId: fixture.org.id,
        accountId: account.id,
        name: "Grupo",
        jid: "120363000000000001@g.us",
        group: true,
        lastAt: new Date(now),
      },
      {
        orgId: fixture.org.id,
        accountId: account.id,
        name: "Ignorado",
        jid: "5511988880001@s.whatsapp.net",
        ignored: true,
        lastAt: new Date(now),
      },
      {
        orgId: fixture.org.id,
        accountId: account.id,
        name: "Membro",
        jid: "5511988880002@s.whatsapp.net",
        memberUserId: fixture.owner.id,
        lastAt: new Date(now),
      },
      {
        orgId: fixture.org.id,
        accountId: account.id,
        name: "OutboundOnly",
        jid: "5511988880003@s.whatsapp.net",
        lastAt: new Date(now),
      },
    );

    const inserted = await fixture.db
      .insert(schema.whatsappChats)
      .values(chatValues)
      .returning({ id: schema.whatsappChats.id, jid: schema.whatsappChats.jid, name: schema.whatsappChats.name });

    const msgValues: (typeof schema.whatsappMessages.$inferInsert)[] = [];
    for (let i = 0; i < 55; i++) {
      const chat = must(inserted[i], `chat ${i}`);
      const t = baseTime + i * 60_000;
      const hasAd = i % 3 === 0;
      msgValues.push({
        orgId: fixture.org.id,
        accountId: account.id,
        chatId: chat.id,
        waId: `in-1-${i}`,
        fromMe: false,
        senderJid: chat.jid,
        status: "received",
        at: new Date(t),
        adOrigin: hasAd
          ? { sourceType: "ad", sourceId: `first-src-${i}`, ctwaClid: `clid-${i}`, campaignId: `camp-${i % 5}` }
          : null,
      });
      if (hasAd) {
        msgValues.push({
          orgId: fixture.org.id,
          accountId: account.id,
          chatId: chat.id,
          waId: `in-2-${i}`,
          fromMe: false,
          senderJid: chat.jid,
          status: "received",
          at: new Date(t + 5_000),
          adOrigin: { sourceType: "ad", sourceId: `second-src-${i}`, ctwaClid: "later", campaignId: "later-camp" },
        });
      }
      if (i >= 20 && i < 35) {
        msgValues.push({
          orgId: fixture.org.id,
          accountId: account.id,
          chatId: chat.id,
          waId: `out-${i}`,
          fromMe: true,
          senderJid: "5511911112222@s.whatsapp.net",
          status: "sent",
          at: new Date(t + 10_000),
          adOrigin: { sourceType: "ad", sourceId: "outbound-ignored", ctwaClid: null, campaignId: null },
        });
      } else if (i === 35) {
        msgValues.push({
          orgId: fixture.org.id,
          accountId: account.id,
          chatId: chat.id,
          waId: `out-fail-${i}`,
          fromMe: true,
          senderJid: "5511911112222@s.whatsapp.net",
          status: "failed",
          at: new Date(t + 10_000),
        });
      }
    }
    for (let i = 55; i < 58; i++) {
      const chat = must(inserted[i], `ineligible chat ${i}`);
      msgValues.push({
        orgId: fixture.org.id,
        accountId: account.id,
        chatId: chat.id,
        waId: `inelig-${i}`,
        fromMe: false,
        senderJid: chat.jid,
        status: "received",
        at: new Date(now),
      });
    }
    msgValues.push({
      orgId: fixture.org.id,
      accountId: account.id,
      chatId: must(inserted[58], "outbound-only chat").id,
      waId: "out-only",
      fromMe: true,
      senderJid: "5511911112222@s.whatsapp.net",
      status: "sent",
      at: new Date(now),
    });
    await fixture.db.insert(schema.whatsappMessages).values(msgValues);

    const runWithSql = async (opts: Parameters<typeof whatsAppFunnel>[4] = {}) => {
      let res: Awaited<ReturnType<typeof whatsAppFunnel>> | undefined;
      const stmts = await statementsDuring(async () => {
        res = await whatsAppFunnel(fixture.db, fixture.owner.id, fixture.org.id, account.id, opts);
      });
      const query = stmts.find((s) => s.includes("with leads as")) ?? "";
      return { res: must(res, "funnel result"), query };
    };

    // 1. Default query (page 1 & page 2): adOrigin must be deferred into page (after page_rows).
    const p1 = await runWithSql({});
    expect(p1.query).toContain("page_rows as materialized");
    expect(p1.query.indexOf("m.ad_origin")).toBeGreaterThan(p1.query.indexOf("page_rows as materialized"));
    expect(p1.res.matched).toBe(55);
    expect(p1.res.due).toBe(4);
    expect(p1.res.next).toBe(40);
    expect(p1.res.leads).toHaveLength(40);

    // Due leads appear first in ascending followUpAt order (Contato 00..03), followed by future followUpAt (04..07).
    expect(p1.res.leads.slice(0, 8).map((l) => l.name)).toEqual([
      "Contato 00",
      "Contato 01",
      "Contato 02",
      "Contato 03",
      "Contato 04",
      "Contato 05",
      "Contato 06",
      "Contato 07",
    ]);
    expect(p1.res.leads[0]?.adOrigin?.sourceId).toBe("first-src-0");
    expect(p1.res.leads[1]?.adOrigin).toBeNull();
    expect(p1.res.leads[3]?.adOrigin?.sourceId).toBe("first-src-3");

    const p2 = await runWithSql({ offset: 40 });
    expect(p2.query).toContain("page_rows as materialized");
    expect(p2.res.matched).toBe(55);
    expect(p2.res.next).toBeNull();
    expect(p2.res.leads).toHaveLength(15);
    expect(p2.res.totals).toEqual(p1.res.totals);
    const allIds = [...p1.res.leads.map((l) => l.chatId), ...p2.res.leads.map((l) => l.chatId)];
    expect(new Set(allIds).size).toBe(55);

    // Whitespace-only search term also uses the deferred path.
    const blankSearch = await runWithSql({ q: "   " });
    expect(blankSearch.query).toContain("page_rows as materialized");
    expect(blankSearch.res.leads).toEqual(p1.res.leads);

    // 2. Stage filters (`due`, `proposal`, `contacted`, `new`) use deferred path and return exact matches.
    const due = await runWithSql({ stage: "due" });
    expect(due.query).toContain("page_rows as materialized");
    expect(due.res.matched).toBe(4);
    expect(due.res.leads.map((l) => l.name)).toEqual(["Contato 00", "Contato 01", "Contato 02", "Contato 03"]);

    const proposal = await runWithSql({ stage: "proposal" });
    expect(proposal.query).toContain("page_rows as materialized");
    expect(proposal.res.matched).toBe(10);
    expect(proposal.res.leads.every((l) => l.stage === "proposal")).toBe(true);

    const contacted = await runWithSql({ stage: "contacted" });
    expect(contacted.res.matched).toBe(15);

    const untouched = await runWithSql({ stage: "new" });
    expect(untouched.res.matched).toBe(20);

    // 3. `stage: "ads"` computes adOrigin upfront and returns all 19 ad leads (i = 0, 3, 6, ..., 54).
    const ads = await runWithSql({ stage: "ads" });
    expect(ads.query).not.toContain("page_rows as materialized");
    expect(ads.res.matched).toBe(19);
    expect(ads.res.leads).toHaveLength(19);
    expect(ads.res.leads.every((l) => l.adOrigin !== null)).toBe(true);
    const allById = new Map([...p1.res.leads, ...p2.res.leads].map((l) => [l.chatId, l]));
    for (const adLead of ads.res.leads) {
      expect(adLead).toEqual(must(allById.get(adLead.chatId), adLead.chatId));
    }

    // 4. Search `q` computes adOrigin upfront and matches sourceId and campaignId.
    const bySource = await runWithSql({ q: "first-src-12" });
    expect(bySource.query).not.toContain("page_rows as materialized");
    expect(bySource.res.matched).toBe(1);
    expect(bySource.res.leads[0]?.name).toBe("Contato 12");
    expect(bySource.res.leads[0]?.adOrigin?.sourceId).toBe("first-src-12");

    expect((await runWithSql({ q: "second-src-12" })).res.matched).toBe(0);

    const byCampaign = await runWithSql({ stage: "ads", q: "camp-2" });
    expect(byCampaign.res.matched).toBeGreaterThan(0);
    expect(byCampaign.res.leads.every((l) => l.adOrigin?.campaignId === "camp-2")).toBe(true);

    // 5. Single chatId lookup uses deferred path and matches default listing exactly.
    const targetChat = must(inserted[9], "chat 9");
    const single = await runWithSql({ chatId: targetChat.id });
    expect(single.query).toContain("page_rows as materialized");
    expect(single.res.matched).toBe(1);
    expect(single.res.leads[0]).toEqual(must(allById.get(targetChat.id), targetChat.id));
  });
});

describe("saveWhatsAppFunnelStages batched writes, SARGable PK lookup, and error precedence", () => {
  test("batches board-card updates and removed-stage moves into O(1) SQL queries with exact deal semantics", async () => {
    const fixture = await setup({});
    f = fixture;
    const { account } = await setupConnectedWhatsApp(fixture);

    const initialVersion = Bun.randomUUIDv7();
    const initialStages = [
      { id: "old-a", name: "Old A", kind: "open" as const },
      { id: "old-b", name: "Old B", kind: "open" as const },
      { id: "old-c", name: "Old C", kind: "open" as const },
      { id: "old-d", name: "Old D", kind: "open" as const },
      { id: "old-empty-1", name: "Empty 1", kind: "open" as const },
      { id: "old-empty-2", name: "Empty 2", kind: "open" as const },
      { id: "old-cleared-by-card", name: "Cleared By Card", kind: "open" as const },
      { id: "won", name: null, kind: "won" as const },
      { id: "lost", name: null, kind: "lost" as const },
    ];
    await fixture.db
      .update(schema.whatsappAccounts)
      .set({
        funnel: { version: initialVersion, stages: initialStages, entry: "old-a", replied: "old-b" },
      })
      .where(eq(schema.whatsappAccounts.id, account.id));

    const board = await createBoard(
      { db: fixture.db, pubsub: fixture.pubsub },
      { type: "person", userId: fixture.owner.id },
      fixture.org.id,
      {
        name: "CRM Comercial",
        lists: ["Triagem", "Qualificado", "Proposta", "Negociação", "Fechando", "Arquivo"],
      },
    );
    const list0 = must(board.lists[0], "list0");
    const list1 = must(board.lists[1], "list1");
    const list2 = must(board.lists[2], "list2");
    const list3 = must(board.lists[3], "list3");
    const list4 = must(board.lists[4], "list4");
    const closedList = must(board.lists[5], "closedList");
    const openLists = [list0, list1, list2, list3, list4];

    const makeDeal = (stage: string, amountCents: number | null = 7500, closedAt: string | null = null) => ({
      version: Bun.randomUUIDv7(),
      stage,
      amountCents,
      proposal: `Proposta ${stage}`,
      nextStep: "Follow up",
      followUpAt: null,
      closedAt,
    });

    const insertedChats = await fixture.db
      .insert(schema.whatsappChats)
      .values([
        { orgId: fixture.org.id, accountId: account.id, name: "CardDirectNull", jid: "5511900000000@s.whatsapp.net" },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "CardDirectExisting",
          jid: "5511900000001@s.whatsapp.net",
          deal: makeDeal("old-a", 19900),
        },
        { orgId: fixture.org.id, accountId: account.id, name: "CardLinkNull", jid: "5511900000002@s.whatsapp.net" },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "TwoCardsLatestWins",
          jid: "5511900000003@s.whatsapp.net",
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "DirectBeatsLink",
          jid: "5511900000004@s.whatsapp.net",
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "AlreadyWon",
          jid: "5511900000005@s.whatsapp.net",
          deal: makeDeal("won", 50000, new Date().toISOString()),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "AlreadyLost",
          jid: "5511900000006@s.whatsapp.net",
          deal: makeDeal("lost", null, new Date().toISOString()),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "GroupChat",
          jid: "120363000000000099@g.us",
          group: true,
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "ClearedByCard",
          jid: "5511900000008@s.whatsapp.net",
          deal: makeDeal("old-cleared-by-card", 4200),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "MoveA",
          jid: "5511900000009@s.whatsapp.net",
          deal: makeDeal("old-a", 1100),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "MoveB",
          jid: "5511900000010@s.whatsapp.net",
          deal: makeDeal("old-b", 2200),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "MoveC",
          jid: "5511900000011@s.whatsapp.net",
          deal: makeDeal("old-c", 3300),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "MoveD",
          jid: "5511900000012@s.whatsapp.net",
          deal: makeDeal("old-d", 4400),
        },
        {
          orgId: fixture.org.id,
          accountId: account.id,
          name: "ClosedListIgnored",
          jid: "5511900000013@s.whatsapp.net",
          deal: makeDeal("old-a", 8800),
        },
      ])
      .returning({ id: schema.whatsappChats.id, name: schema.whatsappChats.name });

    const byName = new Map(insertedChats.map((c) => [c.name, c.id]));
    const chatId = (name: string) => must(byName.get(name), name);
    const card0 = Bun.randomUUIDv7();
    const card1 = Bun.randomUUIDv7();
    const card4Direct = Bun.randomUUIDv7();
    const card5 = Bun.randomUUIDv7();
    const card7 = Bun.randomUUIDv7();
    const cardClosed = Bun.randomUUIDv7();

    const tOld = new Date("2026-01-01T00:00:00Z");
    const tNew = new Date("2026-02-01T00:00:00Z");

    await fixture.db.insert(schema.kanbanCards).values([
      {
        id: card0,
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list0.id,
        title: "C0",
        position: 0,
        createdByType: "person",
        createdById: fixture.owner.id,
        links: [
          { kind: "whatsapp", id: "not-a-valid-uuid" },
          { kind: "whatsapp", id: chatId("DirectBeatsLink") },
        ],
        updatedAt: tOld,
      },
      {
        id: card1,
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list1.id,
        title: "C1",
        position: 1,
        createdByType: "person",
        createdById: fixture.owner.id,
        links: [{ kind: "whatsapp", id: chatId("TwoCardsLatestWins") }],
        updatedAt: tOld,
      },
      {
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list2.id,
        title: "C2",
        position: 2,
        createdByType: "person",
        createdById: fixture.owner.id,
        links: [
          { kind: "whatsapp", id: chatId("CardLinkNull") },
          { kind: "whatsapp", id: chatId("AlreadyLost") },
          { kind: "whatsapp", id: chatId("ClearedByCard") },
        ],
        updatedAt: tOld,
      },
      {
        id: card4Direct,
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list3.id,
        title: "C3",
        position: 3,
        createdByType: "person",
        createdById: fixture.owner.id,
        updatedAt: tOld,
      },
      {
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list4.id,
        title: "C4-newer",
        position: 4,
        createdByType: "person",
        createdById: fixture.owner.id,
        links: [{ kind: "whatsapp", id: chatId("TwoCardsLatestWins") }],
        updatedAt: tNew,
      },
      {
        id: card5,
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list0.id,
        title: "C5",
        position: 5,
        createdByType: "person",
        createdById: fixture.owner.id,
      },
      {
        id: card7,
        orgId: fixture.org.id,
        boardId: board.id,
        listId: list0.id,
        title: "C7",
        position: 6,
        createdByType: "person",
        createdById: fixture.owner.id,
      },
      {
        id: cardClosed,
        orgId: fixture.org.id,
        boardId: board.id,
        listId: closedList.id,
        title: "C-closed",
        position: 0,
        createdByType: "person",
        createdById: fixture.owner.id,
      },
    ]);

    await fixture.db
      .update(schema.whatsappChats)
      .set({ kanbanCardId: card0 })
      .where(eq(schema.whatsappChats.id, chatId("CardDirectNull")));
    await fixture.db
      .update(schema.whatsappChats)
      .set({ kanbanCardId: card1 })
      .where(eq(schema.whatsappChats.id, chatId("CardDirectExisting")));
    await fixture.db
      .update(schema.whatsappChats)
      .set({ kanbanCardId: card4Direct })
      .where(eq(schema.whatsappChats.id, chatId("DirectBeatsLink")));
    await fixture.db
      .update(schema.whatsappChats)
      .set({ kanbanCardId: card5 })
      .where(eq(schema.whatsappChats.id, chatId("AlreadyWon")));
    await fixture.db
      .update(schema.whatsappChats)
      .set({ kanbanCardId: card7 })
      .where(eq(schema.whatsappChats.id, chatId("GroupChat")));
    await fixture.db
      .update(schema.whatsappChats)
      .set({ kanbanCardId: cardClosed })
      .where(eq(schema.whatsappChats.id, chatId("ClosedListIgnored")));

    const specialStageId = `special,stage"1\\{x}`;
    const nextStages = [
      ...openLists.map((l) => ({ id: l.id, name: l.name, kind: "open" as const })),
      { id: specialStageId, name: "Especial", kind: "open" as const },
      { id: "won", name: null, kind: "won" as const },
      { id: "lost", name: null, kind: "lost" as const },
    ];

    const queries = await statementsDuring(async () => {
      await saveWhatsAppFunnelStages(
        { db: fixture.db, pubsub: fixture.pubsub },
        fixture.owner.id,
        fixture.org.id,
        account.id,
        {
          version: initialVersion,
          stages: nextStages,
          entry: list0.id,
          replied: list1.id,
          moves: {
            "old-a": list0.id,
            "old-b": list1.id,
            "old-c": list2.id,
            "old-d": specialStageId,
          },
          boardId: board.id,
        },
      );
    });

    // Deterministic SQL invariants:
    expect(queries.some((q) => q.includes('"whatsapp_chats"."id"::text'))).toBe(false);
    const chatUpdates = queries.filter((q) => /^\s*update\s+"?whatsapp_chats"?/i.test(q));
    expect(chatUpdates).toHaveLength(2);
    const chatSelects = queries.filter((q) => /from\s+"?whatsapp_chats"?/i.test(q));
    expect(chatSelects).toHaveLength(2);

    const rows = await fixture.db
      .select({ name: schema.whatsappChats.name, deal: schema.whatsappChats.deal })
      .from(schema.whatsappChats)
      .where(eq(schema.whatsappChats.accountId, account.id));
    const dealOf = (name: string) => rows.find((r) => r.name === name)?.deal ?? null;

    expect(dealOf("CardDirectNull")).toEqual({
      version: expect.any(String),
      stage: list0.id,
      amountCents: null,
      proposal: "",
      nextStep: "",
      followUpAt: null,
      closedAt: null,
    });
    expect(dealOf("CardDirectExisting")).toMatchObject({
      stage: list1.id,
      amountCents: 19900,
      proposal: "Proposta old-a",
      nextStep: "Follow up",
    });
    expect(dealOf("CardLinkNull")).toMatchObject({ stage: list2.id, amountCents: null, proposal: "" });
    expect(dealOf("TwoCardsLatestWins")).toMatchObject({ stage: list4.id });
    expect(dealOf("DirectBeatsLink")).toMatchObject({ stage: list3.id });
    expect(dealOf("AlreadyWon")).toMatchObject({ stage: "won", amountCents: 50000 });
    expect(dealOf("AlreadyLost")).toMatchObject({ stage: "lost" });
    expect(dealOf("GroupChat")).toBeNull();
    expect(dealOf("ClearedByCard")).toMatchObject({ stage: list2.id, amountCents: 4200 });
    expect(dealOf("MoveA")).toMatchObject({ stage: list0.id, amountCents: 1100 });
    expect(dealOf("MoveB")).toMatchObject({ stage: list1.id, amountCents: 2200 });
    expect(dealOf("MoveC")).toMatchObject({ stage: list2.id, amountCents: 3300 });
    expect(dealOf("MoveD")).toMatchObject({ stage: specialStageId, amountCents: 4400 });
    expect(dealOf("ClosedListIgnored")).toMatchObject({ stage: list0.id, amountCents: 8800 });
  });

  test("validates all unmapped removed stages in 1 SELECT and rolls back whole transaction when any is in use", async () => {
    const fixture = await setup({});
    f = fixture;
    const { account } = await setupConnectedWhatsApp(fixture);

    const version = Bun.randomUUIDv7();
    await fixture.db
      .update(schema.whatsappAccounts)
      .set({
        funnel: {
          version,
          stages: [
            { id: "s1", name: "S1", kind: "open" },
            { id: "s2", name: "S2", kind: "open" },
            { id: "s3", name: "S3", kind: "open" },
            { id: "s4", name: "S4", kind: "open" },
            { id: "won", name: null, kind: "won" },
            { id: "lost", name: null, kind: "lost" },
          ],
          entry: "s1",
          replied: "s2",
        },
      })
      .where(eq(schema.whatsappAccounts.id, account.id));

    await fixture.db.insert(schema.whatsappChats).values([
      {
        orgId: fixture.org.id,
        accountId: account.id,
        name: "MappedChat",
        jid: "5511911110001@s.whatsapp.net",
        deal: {
          version: Bun.randomUUIDv7(),
          stage: "s1",
          amountCents: 1000,
          proposal: "",
          nextStep: "",
          followUpAt: null,
          closedAt: null,
        },
      },
      {
        orgId: fixture.org.id,
        accountId: account.id,
        name: "UnmappedInUse",
        jid: "5511911110002@s.whatsapp.net",
        deal: {
          version: Bun.randomUUIDv7(),
          stage: "s4",
          amountCents: 2000,
          proposal: "",
          nextStep: "",
          followUpAt: null,
          closedAt: null,
        },
      },
    ]);

    let caught: unknown;
    const queries = await statementsDuring(async () => {
      try {
        await saveWhatsAppFunnelStages(
          { db: fixture.db, pubsub: fixture.pubsub },
          fixture.owner.id,
          fixture.org.id,
          account.id,
          {
            version,
            stages: [
              { id: "fresh", name: "Fresh", kind: "open" },
              { id: "won", name: null, kind: "won" },
              { id: "lost", name: null, kind: "lost" },
            ],
            entry: "fresh",
            replied: "fresh",
            moves: { s1: "fresh" },
          },
        );
      } catch (err) {
        caught = err;
      }
    });

    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).code).toBe("whatsapp.funnel_stage_in_use");
    expect(queries.filter((q) => /from\s+"?whatsapp_chats"?/i.test(q))).toHaveLength(1);
    expect(queries.filter((q) => /^\s*update\s+"?whatsapp_chats"?/i.test(q))).toHaveLength(0);

    const [acc] = await fixture.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, account.id));
    expect(acc?.funnel?.version).toBe(version);
    const chats = await fixture.db
      .select()
      .from(schema.whatsappChats)
      .where(eq(schema.whatsappChats.accountId, account.id));
    expect(chats.find((c) => c.name === "MappedChat")?.deal?.stage).toBe("s1");
    expect(chats.find((c) => c.name === "UnmappedInUse")?.deal?.stage).toBe("s4");
  });

  test("preserves exact error precedence under concurrent account + board pre-TX reads", async () => {
    const fixture = await setup({});
    f = fixture;
    const { account } = await setupConnectedWhatsApp(fixture);
    const member = await addMember(fixture.db, fixture.org.id, "member", "member");
    const admin = await addMember(fixture.db, fixture.org.id, "admin", "admin");

    const validStages = [
      { id: "new", name: "Novo", kind: "open" as const },
      { id: "won", name: null, kind: "won" as const },
      { id: "lost", name: null, kind: "lost" as const },
    ];
    const invalidStages = [{ id: "new", name: "Novo", kind: "open" as const }];
    const missingBoardId = Bun.randomUUIDv7();
    const missingAccountId = Bun.randomUUIDv7();

    await expect(
      saveWhatsAppFunnelStages(
        { db: fixture.db, pubsub: fixture.pubsub },
        member.id,
        fixture.org.id,
        missingAccountId,
        {
          version: null,
          stages: invalidStages,
          entry: "new",
          replied: "new",
          moves: {},
          boardId: missingBoardId,
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    await expect(
      saveWhatsAppFunnelStages({ db: fixture.db, pubsub: fixture.pubsub }, admin.id, fixture.org.id, account.id, {
        version: null,
        stages: invalidStages,
        entry: "new",
        replied: "new",
        moves: {},
        boardId: missingBoardId,
      }),
    ).rejects.toThrow(new NotFoundError("WhatsApp number not found"));

    let stageErr: unknown;
    try {
      await saveWhatsAppFunnelStages(
        { db: fixture.db, pubsub: fixture.pubsub },
        fixture.owner.id,
        fixture.org.id,
        account.id,
        {
          version: null,
          stages: invalidStages,
          entry: "new",
          replied: "new",
          moves: {},
          boardId: missingBoardId,
        },
      );
    } catch (err) {
      stageErr = err;
    }
    expect(stageErr).toBeInstanceOf(ValidationError);
    expect((stageErr as ValidationError).code).toBe("whatsapp.funnel_stages");

    await expect(
      saveWhatsAppFunnelStages(
        { db: fixture.db, pubsub: fixture.pubsub },
        fixture.owner.id,
        fixture.org.id,
        account.id,
        {
          version: null,
          stages: validStages,
          entry: "new",
          replied: "new",
          moves: {},
          boardId: missingBoardId,
        },
      ),
    ).rejects.toThrow(new NotFoundError("Board not found"));

    await expect(
      saveWhatsAppFunnelStages(
        { db: fixture.db, pubsub: fixture.pubsub },
        fixture.owner.id,
        fixture.org.id,
        account.id,
        {
          version: Bun.randomUUIDv7(),
          stages: validStages,
          entry: "new",
          replied: "new",
          moves: {},
        },
      ),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
