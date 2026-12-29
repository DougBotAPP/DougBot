import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, type WhatsAppHistoryChat } from "@dougbot/adapters";
import { eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { LIVE_LIMITS, SheetEngine, SYSTEM, setInput, sheetIds, sheetLocale } from "@dougbot/live";
import type * as Y from "yjs";
import {
  answerChoices,
  createArtifact,
  createChannel,
  createDashboard,
  createWhatsAppAccount,
  getChoices,
  handleWhatsAppEvent,
  type LiveDocs,
  listArtifacts,
  listArtifactsPage,
  listWhatsAppChats,
  listWhatsAppMessages,
  pinMessageAsWidget,
  storeWhatsAppHistory,
  updateWhatsAppChatMeta,
  type WhatsAppDeps,
} from "../src";
import { createConversationArtifact } from "../src/artifacts";
import { liveContentOf } from "../src/live/preview";
import { docxToHtml } from "../src/office/docx-html";
import { OFFICE_LIMITS } from "../src/office/limits";
import { OfficePackage } from "../src/office/package";
import { relayToMember } from "../src/whatsapp/contacts";
import { zip } from "../src/zip";
import { type Fixture, setup } from "./fixtures";
import { liveDocsFor, makeLiveFile } from "./live-fixtures";
import { DOC_PICTURE } from "./office-fixtures";

let activeFixture: Fixture | undefined;
let activeDocs: LiveDocs | undefined;

afterEach(async () => {
  const docsToStop = activeDocs;
  const fixtureToClose = activeFixture;
  activeDocs = undefined;
  activeFixture = undefined;
  await docsToStop?.stop();
  await fixtureToClose?.close();
});

async function openFixture(): Promise<Fixture> {
  const created = await setup();
  activeFixture = created;
  return created;
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function whatsappDeps(fixture: Fixture): { gateway: ReturnType<typeof createFakeWhatsAppGateway>; deps: WhatsAppDeps } {
  const gateway = createFakeWhatsAppGateway();
  return {
    gateway,
    deps: {
      db: fixture.db,
      gateway,
      keyWrappers: [fixture.keyWrapper],
      pubsub: fixture.pubsub,
      hookBase: "http://agentes:3000",
    },
  };
}

async function eventually(done: () => Promise<boolean> | boolean, what: string, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await done()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("persistent incremental SheetEngine on hosted live spreadsheets", () => {
  test("reuses one SheetEngine across preview refreshes, stays exact after edits and restore, and destroys on stop", async () => {
    const f = await openFixture();
    const docs = liveDocsFor(f, "sheet-reuse", { timing: { previewMs: 5 } });
    activeDocs = docs;
    let destroyed = 0;
    let totalComputations = 0;
    const origDestroy = SheetEngine.prototype.destroy;
    SheetEngine.prototype.destroy = function () {
      destroyed++;
      totalComputations += this.computations();
      return origDestroy.call(this);
    };
    try {
      const file = await makeLiveFile(f, "spreadsheet", { title: "Budget", channelId: f.general.id });
      const locale = sheetLocale("en-US");
      await docs.edit(f.org.id, file.id, SYSTEM, (doc) => {
        const sid = sheetIds(doc)[0] as string;
        const sheet = must(doc.getMap<Y.Map<unknown>>("sheets").get(sid), "sheet");
        const rows = sheet.get("rows") as Y.Array<string>;
        const cols = sheet.get("cols") as Y.Array<string>;
        const cells = sheet.get("cells") as Y.Map<unknown>;
        const rIds = rows.toArray();
        const cIds = cols.toArray();
        cells.set(`${rIds[0]}:${cIds[0]}`, { v: "Total" });
        cells.set(`${rIds[0]}:${cIds[1]}`, { f: `SUM({${rIds[1]},${cIds[1]}}:{${rIds[50]},${cIds[1]}})` });
        for (let i = 1; i <= 50; i++) {
          cells.set(`${rIds[i]}:${cIds[0]}`, { v: i });
          cells.set(`${rIds[i]}:${cIds[1]}`, { f: `{${rIds[i]},${cIds[0]}}*2` });
        }
      });

      const readStoredRows = async () => {
        const [row] = await f.db
          .select({ preview: schema.liveDocs.preview })
          .from(schema.liveDocs)
          .where(eq(schema.liveDocs.artifactId, file.id));
        return (row?.preview as { rows?: string[][] } | null)?.rows;
      };

      // Sum of 2*i for i=1..50 is 2550.
      await eventually(async () => (await readStoredRows())?.[0]?.[1] === "2550", "initial sum preview");
      // Snapshot the populated version for the restore test.
      const savedVersion = must(
        await docs.checkpoint(f.org.id, file.id, { author: { type: "person", id: f.owner.id }, force: true }),
        "savedVersion",
      );

      const destroyedAfterInit = destroyed;
      // Perform 5 edits to row 1 col 0; the persistent SheetEngine stays alive across all 5 preview refreshes.
      for (let k = 1; k <= 5; k++) {
        const next = 10 + k;
        const expectedTotal = String(2550 + (next - 1) * 2);
        await docs.edit(f.org.id, file.id, SYSTEM, (doc) => {
          const sid = sheetIds(doc)[0] as string;
          setInput(doc, { sheet: sid, row: 1, col: 0 }, String(next), locale, SYSTEM);
        });
        await eventually(async () => (await readStoredRows())?.[0]?.[1] === expectedTotal, `sum ${expectedTotal}`);
      }
      // Zero temporary SheetEngines destroyed during the 5 preview refreshes.
      expect(destroyed).toBe(destroyedAfterInit);

      // Verify persistent preview matches a fresh SheetEngine identically.
      const snapshot = await docs.read(f.org.id, file.id);
      try {
        const fresh = liveContentOf(snapshot.doc, "spreadsheet").preview as { rows: string[][] };
        expect(await readStoredRows()).toEqual(fresh.rows);
      } finally {
        snapshot.doc.destroy();
      }

      // Restore the populated version and verify the persistent engine invalidates cleanly.
      await docs.restore(f.org.id, file.id, savedVersion, { type: "person", id: f.owner.id });
      await eventually(async () => (await readStoredRows())?.[0]?.[1] === "2550", "restored sum preview");

      // Stopping LiveDocs destroys the single persistent SheetEngine cleanly.
      const destroyedBeforeStop = destroyed;
      const computationsBeforeStop = totalComputations;
      activeDocs = undefined;
      await docs.stop();
      expect(destroyed - destroyedBeforeStop).toBe(1);
      // 51 initial formulas + 2 per edit (row 1 formula + summary) + restore recomputations, far below 6 full rescans.
      expect(totalComputations - computationsBeforeStop).toBeLessThan(200);
      expect(LIVE_LIMITS.spreadsheet.cells).toBeGreaterThan(0);
    } finally {
      SheetEngine.prototype.destroy = origDestroy;
    }
  });
});

describe("WhatsApp history batching and answerByRule LIMIT 2", () => {
  test("batches 60 chats x 4 messages into a handful of SQL statements and preserves JID/LID merges and pushnames", async () => {
    const f = await openFixture();
    const { deps } = whatsappDeps(f);
    const made = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Comercial" });
    const [accountRow] = await f.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, made.id));
    const account = must(accountRow, "account");

    // Pre-seed a JID+LID split conversation that must merge during history sync, plus an unnamed chat for pushnames.
    const mergeJid = "5511912340001@s.whatsapp.net";
    const mergeLid = "777001@lid";
    const [rowJid] = await f.db
      .insert(schema.whatsappChats)
      .values({ orgId: f.org.id, accountId: account.id, jid: mergeJid, name: "VIP", unread: 2, tags: ["vip"] })
      .returning();
    const [rowLid] = await f.db
      .insert(schema.whatsappChats)
      .values({ orgId: f.org.id, accountId: account.id, jid: mergeLid, lid: mergeLid, unread: 1, notes: "Anotacao" })
      .returning();
    const unnamedJid = "5511912349999@s.whatsapp.net";
    await f.db
      .insert(schema.whatsappChats)
      .values({ orgId: f.org.id, accountId: account.id, jid: unnamedJid, name: "" });
    const baseMs = Date.UTC(2026, 2, 1, 10, 0, 0);
    await f.db.insert(schema.whatsappMessages).values([
      {
        orgId: f.org.id,
        accountId: account.id,
        chatId: must(rowJid, "rowJid").id,
        waId: "PRE_JID",
        fromMe: false,
        senderJid: mergeJid,
        body: "Antes JID",
        status: "received",
        at: new Date(baseMs - 20_000),
      },
      {
        orgId: f.org.id,
        accountId: account.id,
        chatId: must(rowLid, "rowLid").id,
        waId: "PRE_LID",
        fromMe: false,
        senderJid: mergeLid,
        body: "Antes LID",
        status: "received",
        at: new Date(baseMs - 10_000),
      },
    ]);

    const batchChats: WhatsAppHistoryChat[] = [];
    const batchNames: { jid: string; name: string }[] = [{ jid: unnamedJid, name: "Nome Tardio" }];
    for (let c = 0; c < 60; c++) {
      const jid = `55119888${String(c).padStart(5, "0")}@s.whatsapp.net`;
      batchNames.push({ jid, name: `Cliente ${c}` });
      batchChats.push({
        jid,
        lid: `${50000 + c}@lid`,
        name: "",
        messages: Array.from({ length: 4 }, (_, m) => ({
          id: `B_${c}_${m}`,
          chat: jid,
          sender: jid,
          senderName: `Cliente ${c}`,
          fromMe: m === 3,
          group: false,
          groupName: "",
          at: new Date(baseMs + (c * 10 + m) * 1000),
          kind: "text" as const,
          text: `Msg ${m} chat ${c}`,
          replyTo: null,
          media: null,
          raw: null,
          status: m === 3 ? ("read" as const) : ("received" as const),
        })),
      });
    }
    // Include the JID+LID merge pair and an intra-batch duplicate collision.
    batchChats.push({
      jid: mergeJid,
      lid: mergeLid,
      name: "ShouldNotOverwriteVip",
      messages: [
        {
          id: "MERGE_H1",
          chat: mergeJid,
          sender: mergeJid,
          senderName: "VIP",
          fromMe: false,
          group: false,
          groupName: "",
          at: new Date(baseMs + 999_000),
          kind: "text",
          text: "Mensagem unificada",
          replyTo: null,
          media: null,
          raw: null,
          status: "received",
        },
      ],
    });
    const dupJid = "5511977770001@s.whatsapp.net";
    batchChats.push(
      {
        jid: dupJid,
        name: "Duplicado",
        messages: [
          {
            id: "DUP_1",
            chat: dupJid,
            sender: dupJid,
            senderName: "Duplicado",
            fromMe: false,
            group: false,
            groupName: "",
            at: new Date(baseMs + 1000),
            kind: "text",
            text: "Primeira",
            replyTo: null,
            media: null,
            raw: null,
            status: "received",
          },
        ],
      },
      {
        jid: dupJid,
        name: "",
        messages: [
          {
            id: "DUP_2",
            chat: dupJid,
            sender: dupJid,
            senderName: "Duplicado",
            fromMe: false,
            group: false,
            groupName: "",
            at: new Date(baseMs + 5000),
            kind: "text",
            text: "Segunda",
            replyTo: null,
            media: null,
            raw: null,
            status: "received",
          },
        ],
      },
    );

    let added = 0;
    const stmts = await statementsDuring(async () => {
      added = await storeWhatsAppHistory(f.db, account, batchChats, batchNames);
    });
    expect(added).toBe(60 * 4 + 1 + 2);
    // Unbatched would have run >300 SQL queries; batched stays tiny even with the merge + duplicate fallback.
    expect(stmts.length).toBeLessThan(25);

    // Re-running the exact same sync is idempotent and inserts 0 new messages.
    expect(await storeWhatsAppHistory(f.db, account, batchChats, batchNames)).toBe(0);

    // Verify JID+LID merge kept people's metadata and combined all 3 messages into one chat.
    const mergedRows = await f.db
      .select()
      .from(schema.whatsappChats)
      .where(eq(schema.whatsappChats.accountId, account.id));
    const merged = must(
      mergedRows.find((r) => r.jid === mergeJid),
      "merged chat",
    );
    expect(mergedRows.some((r) => r.jid === mergeLid)).toBe(false);
    expect(merged).toMatchObject({
      name: "VIP",
      lid: mergeLid,
      unread: 3,
      tags: ["vip"],
      notes: "Anotacao",
      lastText: "Mensagem unificada",
    });
    const mergedMsgs = await listWhatsAppMessages(deps, f.owner.id, f.org.id, account.id, merged.id);
    expect(mergedMsgs.messages).toHaveLength(3);

    // Verify pushname filled the pre-existing unnamed chat.
    expect(mergedRows.find((r) => r.jid === unnamedJid)?.name).toBe("Nome Tardio");
    // Verify intra-batch duplicate chat kept the newest message as preview.
    expect(mergedRows.find((r) => r.jid === dupJid)?.lastText).toBe("Segunda");
  });

  test("answerByRule uses LIMIT 2 instead of full count(*) and triggers welcome only on the first inbound message", async () => {
    const f = await openFixture();
    const { gateway, deps } = whatsappDeps(f);
    const made = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Regras" });
    const hookSecret = must(gateway.last("connect")?.webhookUrl.split("/").at(-1), "hookSecret");
    const [accountRow] = await f.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, made.id));
    const account = must(accountRow, "account");
    await f.db
      .update(schema.whatsappAccounts)
      .set({
        status: "connected",
        jid: "5511000000000@s.whatsapp.net",
        autoReply: {
          enabled: true,
          timezone: "UTC",
          cooldownMin: 60,
          aiFallback: true,
          humanize: false,
          alwaysTranscribe: false,
          away: { enabled: false, start: "09:00", end: "18:00", days: [1, 2, 3, 4, 5], text: "Fora" },
          welcome: { enabled: true, text: "Bem-vindo, {nome}!" },
          keywords: [{ id: "k1", words: "preco", reply: "R$ 50", enabled: true }],
        },
      })
      .where(eq(schema.whatsappAccounts.id, account.id));

    const sendInbound = (id: string, text: string) =>
      handleWhatsAppEvent(deps, hookSecret, {
        event: "Message",
        instanceId: account.instanceId,
        data: {
          Info: {
            ID: id,
            Chat: "5511900000001@s.whatsapp.net",
            Sender: "5511900000001@s.whatsapp.net",
            IsFromMe: false,
            IsGroup: false,
            Timestamp: new Date().toISOString(),
            PushName: "Lia",
          },
          Message: { conversation: text },
        },
      });

    // First inbound message: welcome fires, and query uses LIMIT 2 rather than count(*).
    const firstStmts = await statementsDuring(() => sendInbound("M1", "oi"));
    const checkSql = firstStmts.find(
      (s) => s.startsWith("select") && s.includes("whatsapp_messages") && s.includes("from_me"),
    );
    expect(checkSql).toBeDefined();
    expect(checkSql).toContain("limit");
    expect(checkSql).not.toContain("count(*)");
    expect(gateway.last("send")?.text).toBe("Bem-vindo, Lia!");

    // Second inbound message: welcome does NOT fire again; keyword still works.
    const sentBefore = gateway.calls.filter((c) => c.op === "send").length;
    await sendInbound("M2", "tudo bem");
    expect(gateway.calls.filter((c) => c.op === "send").length).toBe(sentBefore);
    await sendInbound("M3", "qual o preço?");
    expect(gateway.last("send")?.text).toBe("R$ 50");
  });
});

describe("WhatsApp inbox search account-scoped semi-join", () => {
  test("uses account-scoped semi-join and preserves all substring, numeric, accented, and wildcard edge cases", async () => {
    const f = await openFixture();
    const { deps } = whatsappDeps(f);
    const accA = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Conta A" });
    const accB = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label: "Conta B" });
    const [rawA] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, accA.id));
    const [rawB] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, accB.id));
    const rowA = must(rawA, "account A");
    const rowB = must(rawB, "account B");
    const now = new Date();

    await storeWhatsAppHistory(f.db, rowA, [
      {
        jid: "5511999990001@s.whatsapp.net",
        name: "Ana Costa",
        messages: [
          {
            id: "A1",
            chat: "5511999990001@s.whatsapp.net",
            sender: "5511999990001@s.whatsapp.net",
            senderName: "Ana Costa",
            fromMe: false,
            group: false,
            groupName: "",
            at: now,
            kind: "text",
            text: "Compra no supermercado com xabcy e orçamento 100% ref 991234",
            replyTo: null,
            media: null,
            raw: null,
            status: "received",
          },
        ],
      },
      {
        jid: "5511988880002@s.whatsapp.net",
        name: "Bruno",
        messages: [
          {
            id: "A2",
            chat: "5511988880002@s.whatsapp.net",
            sender: "5511988880002@s.whatsapp.net",
            senderName: "Bruno",
            fromMe: false,
            group: false,
            groupName: "",
            at: new Date(now.getTime() - 1000),
            kind: "text",
            text: "Apenas oi",
            replyTo: null,
            media: null,
            raw: null,
            status: "received",
          },
        ],
      },
    ]);
    // Tag Bruno so tag search is also verified.
    const listedAll = await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id);
    const brunoChat = must(
      listedAll.chats.find((c) => c.name === "Bruno"),
      "Bruno chat",
    );
    await updateWhatsAppChatMeta(deps, f.owner.id, f.org.id, accA.id, brunoChat.id, { tags: ["urgente"] });

    // Seed an isolated message in Account B that should never bleed into Account A's search.
    await storeWhatsAppHistory(f.db, rowB, [
      {
        jid: "5511977770003@s.whatsapp.net",
        name: "Outro",
        messages: [
          {
            id: "B1",
            chat: "5511977770003@s.whatsapp.net",
            sender: "5511977770003@s.whatsapp.net",
            senderName: "Outro",
            fromMe: false,
            group: false,
            groupName: "",
            at: now,
            kind: "text",
            text: "PalavraExclusivaContaB",
            replyTo: null,
            media: null,
            raw: null,
            status: "received",
          },
        ],
      },
    ]);

    const stmts = await statementsDuring(async () => {
      // Mid-word substring ("mercado" in "supermercado", "abc" in "xabcy")
      expect((await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "mercado" })).chats).toHaveLength(1);
      expect((await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "abc" })).chats).toHaveLength(1);
      // Mid-token digits ("123" in "991234") and formatted phone number
      expect((await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "123" })).chats).toHaveLength(1);
      expect(
        (await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "(11) 98888-0002" })).chats.map(
          (c) => c.name,
        ),
      ).toEqual(["Bruno"]);
      // Accented and case-insensitive match
      expect((await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "ORÇAMENTO" })).chats).toHaveLength(1);
      // Literal % wildcard escaped properly (must match "100%", not Bruno's "Apenas oi")
      expect(
        (await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "100%" })).chats.map((c) => c.name),
      ).toEqual(["Ana Costa"]);
      // Tag match
      expect(
        (await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "urgente" })).chats.map((c) => c.name),
      ).toEqual(["Bruno"]);
      // Account isolation
      expect(
        (await listWhatsAppChats(deps, f.owner.id, f.org.id, accA.id, { q: "PalavraExclusivaContaB" })).chats,
      ).toHaveLength(0);
    });
    const searchSql = stmts.find((s) => s.includes("whatsapp_chats") && s.includes("ilike")) ?? "";
    expect(searchSql).not.toContain("exists (select 1 from");
    expect(searchSql).toContain("select distinct");
    expect(searchSql).toContain("account_id");
  });
});

describe("Drive search pre-resolved channels", () => {
  test("eliminates correlated channels EXISTS and preserves title, excerpt, channel-name, and empty-channel semantics", async () => {
    const f = await openFixture();
    const finance = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "financeiro-q4",
      visibility: "public",
    });
    const ops = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "operacoes",
      visibility: "public",
    });
    const byChannel = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Resumo Semanal",
      channelId: finance.id,
      content: { kind: "document", markdown: "Sem a palavra-chave no texto" },
    });
    const byTitle = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Relatorio Especial",
      channelId: ops.id,
      content: { kind: "document", markdown: "Texto comum" },
    });
    const orgWide = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Guia Financeiro",
      content: { kind: "document", markdown: "Drive raiz" },
    });
    const byExcerpt = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Notas",
      channelId: ops.id,
      content: { kind: "document", markdown: "Contem palavraUnicaNoCorpo" },
    });

    const actor = { type: "person" as const, userId: f.owner.id };
    const stmts = await statementsDuring(async () => {
      // Matches channel name ("financeiro-q4") AND org-wide title ("Guia Financeiro")
      const resChannel = await listArtifacts(f.db, actor, f.org.id, { q: "financeiro" });
      expect(resChannel.map((a) => a.id).sort()).toEqual([byChannel.id, orgWide.id].sort());

      // Zero matching channels: matches title and excerpt without touching channels in artifacts WHERE
      const resTitle = await listArtifactsPage(f.db, f.owner.id, f.org.id, {
        q: "Especial",
        limit: 10,
        offset: 0,
        includeCounts: true,
      });
      expect(resTitle.artifacts.map((a) => a.id)).toEqual([byTitle.id]);
      expect(resTitle.counts).toEqual({ document: 1 });

      const resExcerpt = await listArtifacts(f.db, actor, f.org.id, { q: "palavraUnicaNoCorpo" });
      expect(resExcerpt.map((a) => a.id)).toEqual([byExcerpt.id]);
    });
    const artifactQueries = stmts.filter((s) => s.includes(`from "artifacts"`) && s.includes("ilike"));
    expect(artifactQueries.length).toBeGreaterThanOrEqual(3);
    for (const qSql of artifactQueries) {
      expect(qSql).not.toContain(`exists (select 1 from "channels"`);
    }
  });
});

describe("messages partition pruning on point lookups and WhatsApp contact relay", () => {
  test("blocks.writtenAnswers, dashboards.pinMessageAsWidget, and whatsapp.contacts.unanswered emit created_at partition bounds and handle non-v7 UUIDs", async () => {
    const f = await openFixture();
    // Create 27 monthly partitions to mirror production partitioning.
    for (let y = 2025; y <= 2027; y++) {
      const maxM = y === 2027 ? 3 : 12;
      for (let m = 1; m <= maxM; m++) {
        const name = `messages_${y}_${String(m).padStart(2, "0")}`;
        const from = `${y}-${String(m).padStart(2, "0")}-01 00:00:00+00`;
        const nextY = m === 12 ? y + 1 : y;
        const nextM = m === 12 ? 1 : m + 1;
        const to = `${nextY}-${String(nextM).padStart(2, "0")}-01 00:00:00+00`;
        await f.db.execute(
          sql.raw(
            `DO $$ BEGIN IF to_regclass('${name}') IS NULL THEN EXECUTE format('CREATE TABLE %I PARTITION OF messages FOR VALUES FROM (%L) TO (%L)', '${name}', '${from}', '${to}'); END IF; END $$;`,
          ),
        );
      }
    }

    // 1. blocks.writtenAnswers (UUIDv7 vs UUIDv4)
    const choiceContent = {
      kind: "choices" as const,
      questions: [{ question: "Opcao?", options: [{ label: "A" }, { label: "B" }], allowOther: true }],
    };
    const choiceArtifact = await createConversationArtifact(
      f.artifactDeps,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      { title: "Escolha", content: choiceContent },
    );
    await answerChoices({ ...f.artifactDeps, pubsub: f.pubsub }, f.owner.id, f.org.id, choiceArtifact.id, {
      picks: [2],
      others: ["Resposta livre"],
    });
    const v7ChoiceStmts = await statementsDuring(async () => {
      const view = await getChoices(f.artifactDeps, f.owner.id, f.org.id, choiceArtifact.id);
      expect(view.answer?.others).toEqual(["Resposta livre"]);
    });
    const v7ChoiceSql = v7ChoiceStmts.find((s) => s.includes(`from "messages"`)) ?? "";
    expect(v7ChoiceSql).toContain(`"created_at" >=`);
    expect(v7ChoiceSql).toContain(`"created_at" <=`);

    // Non-v7 UUID (UUIDv4) falls back gracefully without created_at bounds.
    const v4ChoiceMsgId = crypto.randomUUID();
    await f.db.insert(schema.messages).values({
      id: v4ChoiceMsgId,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "Legacy v4 reply",
      meta: { choiceReply: { artifactId: choiceArtifact.id, others: ["Legado V4"] } },
      createdAt: new Date("2025-03-15T12:00:00Z"),
    });
    await f.db
      .update(schema.choiceAnswers)
      .set({ messageId: v4ChoiceMsgId })
      .where(eq(schema.choiceAnswers.artifactId, choiceArtifact.id));
    const v4ChoiceStmts = await statementsDuring(async () => {
      const view = await getChoices(f.artifactDeps, f.owner.id, f.org.id, choiceArtifact.id);
      expect(view.answer?.others).toEqual(["Legado V4"]);
    });
    const v4ChoiceSql = v4ChoiceStmts.find((s) => s.includes(`from "messages"`)) ?? "";
    expect(v4ChoiceSql).not.toContain(`"created_at" >=`);

    // 2. dashboards.pinMessageAsWidget (UUIDv7 vs UUIDv4)
    const KPI = JSON.stringify({ type: "number", title: "MRR", value: 42000 });
    const [v7ChartRow] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: `\`\`\`chart\n${KPI}\n\`\`\``,
      })
      .returning();
    const v7ChartMsg = must(v7ChartRow, "v7ChartMsg");
    const dashDeps = { db: f.db, pubsub: f.pubsub, context: f.context };
    const board = await createDashboard(dashDeps, f.owner.id, f.org.id, {
      title: "KPIs",
      audience: "workspace",
      editPolicy: "viewers",
    });
    const v7PinStmts = await statementsDuring(async () => {
      const widget = await pinMessageAsWidget(dashDeps, f.owner.id, f.org.id, board.id, {
        messageId: v7ChartMsg.id,
        block: KPI,
        schedule: "manual",
      });
      expect(widget.sourceMessageId).toBe(v7ChartMsg.id);
    });
    const v7PinSql = v7PinStmts.find((s) => s.includes(`from "messages"`)) ?? "";
    expect(v7PinSql).toContain(`"created_at" >=`);
    expect(v7PinSql).toContain(`"created_at" <=`);

    const v4ChartMsgId = crypto.randomUUID();
    await f.db.insert(schema.messages).values({
      id: v4ChartMsgId,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "agent",
      authorAgentId: f.agent.id,
      body: `\`\`\`chart\n${KPI}\n\`\`\``,
      createdAt: new Date("2025-04-10T09:00:00Z"),
    });
    const v4PinStmts = await statementsDuring(async () => {
      const widget = await pinMessageAsWidget(dashDeps, f.owner.id, f.org.id, board.id, {
        messageId: v4ChartMsgId,
        block: KPI,
        schedule: "manual",
      });
      expect(widget.sourceMessageId).toBe(v4ChartMsgId);
    });
    const v4PinSql = v4PinStmts.find((s) => s.includes(`from "messages"`)) ?? "";
    expect(v4PinSql).not.toContain(`"created_at" >=`);

    // 3. whatsapp.contacts.unanswered (with lastOut vs without lastOut)
    const { deps: waDeps } = whatsappDeps(f);
    const accMade = await createWhatsAppAccount(waDeps, f.owner.id, f.org.id, { label: "Equipe" });
    const [accRow] = await f.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, accMade.id));
    const acc = must(accRow, "wa account");
    const [chatRow] = await f.db
      .insert(schema.whatsappChats)
      .values({
        orgId: f.org.id,
        accountId: acc.id,
        jid: "5511966660001@s.whatsapp.net",
        memberUserId: f.owner.id,
        lastAt: new Date(),
      })
      .returning();
    const chat = must(chatRow, "wa chat");
    const now = new Date();
    await f.db.insert(schema.whatsappMessages).values([
      {
        orgId: f.org.id,
        accountId: acc.id,
        chatId: chat.id,
        waId: "NO_OUT_IN1",
        fromMe: false,
        senderJid: chat.jid,
        body: "Primeira sem saida",
        status: "received",
        at: new Date(now.getTime() - 20_000),
      },
    ]);
    // Without lastOut: omits created_at >= bound
    const noOutStmts = await statementsDuring(() =>
      relayToMember(waDeps, acc, chat, async () => undefined, f.agent.id),
    );
    const noOutSql = noOutStmts.find((s) => s.includes(`from "messages"`)) ?? "";
    expect(noOutSql).not.toContain(`"created_at" >=`);

    // With lastOut: adds created_at >= bound to prune partitions older than lastOut.at
    await f.db.insert(schema.whatsappMessages).values([
      {
        orgId: f.org.id,
        accountId: acc.id,
        chatId: chat.id,
        waId: "OUT1",
        fromMe: true,
        senderJid: "bot",
        body: "Resposta",
        status: "sent",
        at: new Date(now.getTime() - 5_000),
      },
      {
        orgId: f.org.id,
        accountId: acc.id,
        chatId: chat.id,
        waId: "IN2",
        fromMe: false,
        senderJid: chat.jid,
        body: "Nova pergunta",
        status: "received",
        at: now,
      },
    ]);
    const relayedBodies: string[] = [];
    const withOutStmts = await statementsDuring(() =>
      relayToMember(
        waDeps,
        acc,
        chat,
        async (_u, _o, _c, input) => {
          relayedBodies.push(input.body);
        },
        f.agent.id,
      ),
    );
    const withOutSql = withOutStmts.find((s) => s.includes(`from "messages"`)) ?? "";
    expect(withOutSql).toContain(`"created_at" >=`);
    expect(relayedBodies).toEqual(["Nova pergunta"]);
  });
});

describe("DocxReader.picture() per-path cache", () => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
  const WP = 'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';

  test("decodes a repeated image path once, preserves per-occurrence alt text, and avoids double-counting against inlineImageBytes", async () => {
    // A 1.5 MiB PNG referenced 20 times would be 30 MiB (> 20 MiB inlineImageBytes) if double-counted.
    const pngSize = Math.floor(OFFICE_LIMITS.inlineImageBytes / 13);
    const bigPng = new Uint8Array(pngSize);
    bigPng.set(DOC_PICTURE, 0);
    const repeats = 20;
    const paragraphs = Array.from(
      { length: repeats },
      (_, i) =>
        `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="${i + 1}" name="Logo" descr="Alt ${i}"/><a:graphic><a:graphicData><a:blip r:embed="${i % 2 === 0 ? "rId1" : "rId2"}"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
    ).join("");
    // Include an unsupported SVG referenced 5 times too — cached as null after 1 check.
    const badParagraphs = Array.from(
      { length: 5 },
      (_, i) =>
        `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="${100 + i}" name="Svg" descr="Svg"/><a:graphic><a:graphicData><a:blip r:embed="rId3"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
    ).join("");
    const docx = zip([
      [
        "word/document.xml",
        `<w:document ${W} ${R} ${A} ${WP}><w:body>${paragraphs}${badParagraphs}</w:body></w:document>`,
      ],
      [
        "word/_rels/document.xml.rels",
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/Logo.png"/>' +
          '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/icon.svg"/>' +
          "</Relationships>",
      ],
      ["word/media/logo.png", bigPng],
      ["word/media/icon.svg", new TextEncoder().encode("<svg/>")],
    ]);

    const reads = new Map<string, number>();
    const origBytes = OfficePackage.prototype.bytes;
    OfficePackage.prototype.bytes = function (path: string) {
      const key = path.toLowerCase();
      reads.set(key, (reads.get(key) ?? 0) + 1);
      return origBytes.call(this, path);
    };
    try {
      const html = await docxToHtml(docx);
      expect(reads.get("word/media/logo.png")).toBe(1);
      expect(reads.get("word/media/icon.svg")).toBe(1);
      expect((html.match(/<img /g) ?? []).length).toBe(repeats);
      expect(html).toContain('alt="Alt 0"');
      expect(html).toContain(`alt="Alt ${repeats - 1}"`);
      expect(html).not.toContain("svg");
    } finally {
      OfficePackage.prototype.bytes = origBytes;
    }
  });
});
