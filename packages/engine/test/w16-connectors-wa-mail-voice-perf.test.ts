import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { createLocalKeyWrapper, sealSecret } from "../src";
import { appsCatalog, catalogSummary, findApps } from "../src/connectors/apps-catalog";
import { classifyByRules, classifyTools, judgeTools } from "../src/connectors/classify";
import { fillFileInputs } from "../src/connectors/composio-files";
import { messageTimeWindow, selectionFor, uuidV7TimestampMs } from "../src/connectors/google-doc-ref";
import { askedBy, lastDocEditor } from "../src/connectors/google-doc-requests";
import { openDocRound } from "../src/connectors/google-doc-round";
import { connectorListing, connectorStates, offersCatalog } from "../src/connectors/listing";
import {
  forgetDocReadings,
  keepDocReading,
  lastDocReading,
  openShared,
} from "../src/connectors/native/google/doc-readings";
import { extractAttendeeEmails, googleCall } from "../src/connectors/native/google/oauth";
import { vercel } from "../src/connectors/native/vercel";
import { CONNECTOR_SITES, connectorsForUrl } from "../src/connectors/sites";
import { geminiSession } from "../src/live-voice-gemini";
import { houseSession } from "../src/live-voice-house";
import { clockText } from "../src/live-voice-prompt";
import { mailAccountAad } from "../src/mail/accounts";
import { retireMillionSendMailboxes } from "../src/mail/retire-millionsend";
import { isEmailAddress } from "../src/mail/text";
import { refreshMeetingLive } from "../src/meeting-live";
import { containsMeetingCallUrl, meetingCallUrlsInText } from "../src/meetings-web-guard";
import { memberNamedLike } from "../src/whatsapp/ask-member";
import { AUTO_REPLY_DEFAULTS, isOutsideBusinessHours, pickAutoReplyRule } from "../src/whatsapp/auto-reply";
import { crc16ccitt, formatPixWhatsAppMessage } from "../src/whatsapp/pix";
import {
  createWhatsAppQuickReply,
  deleteWhatsAppQuickReply,
  updateWhatsAppQuickReply,
} from "../src/whatsapp/quick-replies";
import { createWhatsAppSendQueue } from "../src/whatsapp/send-queue";
import { mayUseVoice, voicesFor } from "../src/whatsapp/voices";
import { asksForWhatsAppWeb } from "../src/whatsapp/web-first";
import { type Fixture, setup } from "./fixtures";
import { fakeDoc } from "./google-docs-fixtures";

let activeClose: (() => Promise<void>) | undefined;
let f: Fixture | undefined;

afterEach(async () => {
  forgetDocReadings();
  const curClose = activeClose;
  activeClose = undefined;
  await curClose?.();
  const curFixture = f;
  f = undefined;
  await curFixture?.close();
});

function uuidV7At(ms: number): string {
  const hex = Math.floor(ms).toString(16).padStart(12, "0");
  const rand = crypto.randomUUID();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${rand.slice(15)}`;
}

describe("ReDoS guards and linear-time parsing", () => {
  test("mail/text isEmailAddress matches exact set and stays linear on dot runs", () => {
    const cases: [string, boolean][] = [
      ["user@example.com", true],
      ["a.b+c@sub.domain.co.uk", true],
      ["a@b.c", true],
      ["a@..b", true],
      ["a@b..", true],
      ["a@...", true],
      ["a@.b", false],
      ["a@b.", false],
      ["a@..", false],
      ["@b.c", false],
      ["a@@b.c", false],
      ["a@b.c ", false],
      ["a@b c.d", false],
      ["a@b<c.d", false],
      ["", false],
    ];
    for (const [input, expected] of cases) {
      expect(isEmailAddress(input)).toBe(expected);
    }
    const adversarial = `a@${".".repeat(50_000)} `;
    const t0 = performance.now();
    expect(isEmailAddress(adversarial)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("google/oauth extractAttendeeEmails keeps leftmost match parity and stays linear", () => {
    expect(extractAttendeeEmails(["Alice <Alice@Acme.com>", "bob@acme.com", { email: "Carol <carol@x.io>" }])).toEqual([
      "alice@acme.com",
      "bob@acme.com",
      "carol@x.io",
    ]);
    expect(extractAttendeeEmails(["<a<b@c.com>", "a> <b@c.com>", "a><>", "<<<", "no-angle@x.com", "<>", ">"])).toEqual([
      "a<b@c.com",
      "b@c.com",
      "no-angle@x.com",
    ]);
    const adversarial = ["<".repeat(50_000)];
    const t0 = performance.now();
    expect(extractAttendeeEmails(adversarial)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("meetings-web-guard trims trailing punctuation linearly", () => {
    const sample =
      "Join https://meet.google.com/abc-defg-hij. Also meet.google.com/xyz-uvwx-yz?! and https://zoom.us/j/123456,";
    expect(meetingCallUrlsInText(sample)).toEqual([
      "https://meet.google.com/abc-defg-hij",
      "https://zoom.us/j/123456",
      "https://meet.google.com/xyz-uvwx-yz",
    ]);
    expect(containsMeetingCallUrl("https://example.com/a...b")).toBe(false);
    expect(containsMeetingCallUrl("Meet at meet.google.com/abc-defg-hij.")).toBe(true);

    const adversarial = `https://meet.google.com/${".".repeat(50_000)}x`;
    const t0 = performance.now();
    expect(meetingCallUrlsInText(adversarial)).toEqual([adversarial]);
    expect(containsMeetingCallUrl(adversarial)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("vercel deploymentRef strips scheme and trailing path linearly", async () => {
    const requested: string[] = [];
    const fakeHttp = (async (url: string) => {
      requested.push(url);
      return new Response(JSON.stringify({ uid: "dpl_1", name: "app" }), { status: 200 });
    }) as unknown as typeof fetch;
    const call = {
      http: fakeHttp,
      secret: { apiKey: "tok_test" },
      connection: { id: "c1", label: "v", accountLabel: "v" },
      orgId: "o1",
    } as never;

    await vercel.tools.get_deployment?.run({ deployment: "https://my-app.vercel.app/api/health" }, call);
    expect(requested[0]).toBe("https://api.vercel.com/v13/deployments/my-app.vercel.app");

    const adversarial = `${"/".repeat(50_000)}\nx`;
    const t0 = performance.now();
    await vercel.tools.get_deployment?.run({ deployment: adversarial }, call);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(requested[1]).toBe(`https://api.vercel.com/v13/deployments/${encodeURIComponent(adversarial)}`);
  });

  test("whatsapp/web-first asksForWhatsAppWeb preserves parity and stays linear on hostile inputs", () => {
    expect(asksForWhatsAppWeb("Abra o WhatsApp Web e escaneie o QR")).toBe(true);
    expect(asksForWhatsAppWeb("Reconectar o WhatsApp da empresa")).toBe(true);
    expect(asksForWhatsAppWeb("Por favor conecte meu whatsapp agora")).toBe(true);
    expect(asksForWhatsAppWeb("Please reconnect my whatsapp account")).toBe(true);
    expect(asksForWhatsAppWeb("desconectar o whatsapp")).toBe(true);
    expect(asksForWhatsAppWeb("Mande o código do whatsapp pro cliente")).toBe(false);
    expect(asksForWhatsAppWeb(`whatsapp ${"conect".repeat(100)} o whats`)).toBe(true);

    const hostileStem = `whatsapp ${"conect".repeat(15_000)}x`;
    const hostileSpaces = `whatsapp conect ${" ".repeat(40_000)}x`;
    const t0 = performance.now();
    expect(asksForWhatsAppWeb(hostileStem)).toBe(false);
    expect(asksForWhatsAppWeb(hostileSpaces)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("googleCall streams with readCapped and aborts early on oversized bytes and text responses", async () => {
    const makeStream = (totalMB: number) => {
      const chunk = new Uint8Array(256 * 1024);
      chunk.fill(65);
      let sent = 0;
      const totalChunks = totalMB * 4;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (sent >= totalChunks) {
            ctrl.close();
            return;
          }
          sent++;
          ctrl.enqueue(chunk);
        },
      });
      return { res: new Response(stream, { status: 200 }), bytesRead: () => sent * chunk.byteLength };
    };

    const bigBytes = makeStream(32);
    await expect(
      googleCall(
        { secret: { accessToken: "tok" }, http: (async () => bigBytes.res) as never },
        "https://www.googleapis.com/drive/v3/files/1?alt=media",
        {},
        { responseType: "bytes", maxBytes: 1024 * 1024 },
      ),
    ).rejects.toThrow(/limit/);
    expect(bigBytes.bytesRead()).toBeLessThan(4 * 1024 * 1024);

    const bigText = makeStream(16);
    await expect(
      googleCall(
        { secret: { accessToken: "tok" }, http: (async () => bigText.res) as never },
        "https://www.googleapis.com/drive/v3/files/1?alt=media",
        {},
        { responseType: "text", maxBytes: 512 * 1024 },
      ),
    ).rejects.toThrow(/limit/);
    expect(bigText.bytesRead()).toBeLessThan(2 * 1024 * 1024);

    const okText = await googleCall<string>(
      { secret: { accessToken: "tok" }, http: (async () => new Response("olá mundo", { status: 200 })) as never },
      "https://www.googleapis.com/drive/v3/files/2?alt=media",
      {},
      { responseType: "text", maxBytes: 1024 },
    );
    expect(okText).toBe("olá mundo");
  });
});

describe("Google Docs partition pruning, TOAST projection and reading cache", () => {
  test("uuidV7TimestampMs and messageTimeWindow handle v7 and non-v7 UUIDs", () => {
    const now = Date.now();
    const v7 = uuidV7At(now);
    expect(uuidV7TimestampMs(v7)).toBe(now);
    const win = messageTimeWindow([v7]);
    expect(win?.lo.getTime()).toBe(now - 3_600_000);
    expect(win?.hi.getTime()).toBe(now + 3_600_000);
    expect(uuidV7TimestampMs(crypto.randomUUID())).toBeNull();
    expect(messageTimeWindow([v7, crypto.randomUUID()])).toBeNull();
  });

  test("selectionFor, askedBy, lastDocEditor and openDocRound work with pruned partitions and non-v7 fallback", async () => {
    const created = await createTestDatabase();
    activeClose = created.close;
    const { db, pglite } = created;
    if (!pglite) throw new Error("expected pglite");

    const orgId = crypto.randomUUID();
    const userId = "u-gdoc-1";
    const agentA = crypto.randomUUID();
    const agentB = crypto.randomUUID();
    const channelId = crypto.randomUUID();
    const connId = crypto.randomUUID();

    await db.insert(schema.users).values({ id: userId, name: "Ana", email: "ana@acme.test", emailVerified: true });
    await db.insert(schema.organizations).values({ id: orgId, name: "Acme" });
    await db.insert(schema.organizationMembers).values({ orgId, userId, role: "owner" });
    await db.insert(schema.channels).values({ id: channelId, orgId, name: "general", kind: "channel" });
    await db.insert(schema.channelMembers).values({ orgId, channelId, userId });
    await db.insert(schema.agents).values([
      { id: agentA, orgId, name: "AgentA", handle: "agenta", role: "Editor", model: "claude-sonnet-4-5" },
      { id: agentB, orgId, name: "AgentB", handle: "agentb", role: "Reviewer", model: "claude-sonnet-4-5" },
    ]);

    // Trigger message with UUIDv7 shared by two runs + one with non-v7 UUID
    const now = Date.now();
    const v7MsgId = uuidV7At(now);
    const v4MsgId = crypto.randomUUID();
    await db.insert(schema.messages).values([
      {
        id: v7MsgId,
        createdAt: new Date(now),
        orgId,
        channelId,
        authorType: "person",
        authorUserId: userId,
        body: "@agenta revise o parágrafo",
        meta: {
          googleDoc: {
            documentId: "doc-1234567890",
            tabId: null,
            revisionId: "rev-1",
            start: 1,
            end: 5,
            excerpt: "test",
            note: "fix",
            agentId: agentA,
            connectionId: connId,
          },
        },
      },
      {
        id: v4MsgId,
        createdAt: new Date(now),
        orgId,
        channelId,
        authorType: "person",
        authorUserId: userId,
        body: "legacy non-v7 request",
        meta: {},
      },
    ]);

    const runA = crypto.randomUUID();
    const runB = crypto.randomUUID();
    const runLegacy = crypto.randomUUID();
    await db.insert(schema.agentRuns).values([
      {
        id: runA,
        orgId,
        agentId: agentA,
        channelId,
        threadRootId: v7MsgId,
        triggerMessageId: v7MsgId,
        trigger: "mention",
        hop: 1,
        status: "done",
      },
      {
        id: runB,
        orgId,
        agentId: agentB,
        channelId,
        threadRootId: v7MsgId,
        triggerMessageId: v7MsgId,
        trigger: "mention",
        hop: 1,
        status: "done",
      },
      {
        id: runLegacy,
        orgId,
        agentId: agentA,
        channelId,
        threadRootId: v4MsgId,
        triggerMessageId: v4MsgId,
        trigger: "mention",
        hop: 1,
        status: "done",
      },
    ]);

    // selectionFor finds the ref for agentA and rejects for agentB
    const ref = await selectionFor({ db, ctx: { orgId, agentId: agentA, runId: runA } });
    expect(ref?.documentId).toBe("doc-1234567890");
    await expect(selectionFor({ db, ctx: { orgId, agentId: agentB, runId: runB } })).rejects.toThrow(/another agent/);

    // askedBy resolves both runs sharing one triggerMessageId AND falls back cleanly when non-v7 UUIDs are mixed
    const deps = { db, composio: null };
    const asked = await askedBy(deps, orgId, channelId, [runA, runB, runLegacy]);
    expect(asked.get(runA)?.text).toBe("revise o parágrafo");
    expect(asked.get(runB)?.text).toBe("revise o parágrafo");
    expect(asked.get(runLegacy)?.text).toBe("legacy non-v7 request");

    // lastDocEditor: returns undefined before edits, then returns latest visible editor without TOAST transfer
    const who = { actorId: userId, orgId };
    const place = { documentId: "doc-1234567890", channelId };
    expect(await lastDocEditor(deps, who, place)).toBeUndefined();

    const editId = uuidV7At(now + 1000);
    await db.insert(schema.googleDocEdits).values({
      id: editId,
      orgId,
      connectionId: connId,
      agentId: agentB,
      runId: runB,
      documentId: "doc-1234567890",
      title: "Proposal",
      revisionBefore: "r1",
      revisionAfter: "r2",
      changes: [{ kind: "replace", start: 1, end: 5, old: "a".repeat(2000), text: "b".repeat(2000) }],
      inverse: [{ kind: "replace", start: 1, end: 5, old: "b".repeat(2000), text: "a".repeat(2000) }],
    });
    expect(await lastDocEditor(deps, who, place)).toBe(agentB);

    // openDocRound: miss when no pending approval exists, hit when matching pending edit exists
    const cardMsgId = uuidV7At(now + 2000);
    await db.insert(schema.messages).values({
      id: cardMsgId,
      createdAt: new Date(now + 2000),
      orgId,
      channelId,
      authorType: "agent",
      authorAgentId: agentA,
      body: "Approval card",
      meta: {},
    });
    const baseApproval = {
      id: uuidV7At(now + 3000),
      orgId,
      runId: runA,
      agentId: agentA,
      channelId,
      threadRootId: v7MsgId,
      messageId: cardMsgId,
      toolUseId: "tu-round-1",
      tool: "google_docs_docs_edit",
      scope: "google-workspace:drive.write",
      params: { document: "doc-1234567890" },
      preview: {
        target: {
          kind: "google_doc" as const,
          title: "Doc",
          url: "https://docs.google.com/document/d/doc-1234567890/edit",
          account: "ana@acme.test",
        },
        changes: [],
      },
      actionHash: "h1",
      title: "Edit",
      status: "pending" as const,
      expiresAt: new Date(now + 3_600_000),
    };
    const newApproval = { ...baseApproval, id: uuidV7At(now + 4000), toolUseId: "tu-round-2", messageId: null };

    // Miss case (no other pending approval yet)
    expect(await openDocRound(db, newApproval as never, { channelId, threadId: null }, new Date(now))).toBeNull();

    // Insert pending approval and verify hit case + thread mismatch miss
    await db.insert(schema.approvals).values(baseApproval);
    expect(await openDocRound(db, newApproval as never, { channelId, threadId: null }, new Date(now))).toBe(cardMsgId);
    expect(
      await openDocRound(db, newApproval as never, { channelId, threadId: crypto.randomUUID() }, new Date(now)),
    ).toBeNull();
  });

  test("doc-readings openShared bounds cache size and prunes monotonically", async () => {
    let opens = 0;
    const reach = {
      open: async (documentId: string) => {
        opens++;
        return {
          via: { connectionId: "c1", name: "a@b.c", label: "a@b.c", transport: {} as never },
          raw: fakeDoc(["hello"], "r1", { documentId }),
        };
      },
      account: async () => {
        throw new Error("unused");
      },
    };
    const [a, b] = await Promise.all([openShared("org:c1", "doc-1", reach), openShared("org:c1", "doc-1", reach)]);
    expect(opens).toBe(1);
    expect(a.raw.revisionId).toBe(b.raw.revisionId);

    // Fill past cap (256) and ensure earliest entries are evicted
    for (let i = 0; i < 270; i++) {
      await openShared("org:c1", `doc-cap-${i}`, reach);
    }
    const before = opens;
    await openShared("org:c1", "doc-cap-269", reach);
    expect(opens).toBe(before);
    await openShared("org:c1", "doc-cap-0", reach);
    expect(opens).toBe(before + 1);

    keepDocReading("c1", "doc-last", fakeDoc(["hi"], "r9", { documentId: "doc-last" }));
    expect(lastDocReading("doc-last")?.connectionId).toBe("c1");
  });
});

describe("WhatsApp hot paths", () => {
  test("auto-reply pickAutoReplyRule caches formatters/keywords with exact parity", () => {
    const config = {
      ...AUTO_REPLY_DEFAULTS,
      enabled: true,
      away: { ...AUTO_REPLY_DEFAULTS.away, enabled: true },
      welcome: { ...AUTO_REPLY_DEFAULTS.welcome, enabled: true },
      keywords: [
        { id: "k1", words: "preço, valor, orçamento", reply: "Olá, {nome}! Planos a partir de R$ 99.", enabled: true },
        { id: "k2", words: "disabled", reply: "nope", enabled: false },
        { id: "k3", words: "horario, aberto", reply: "Seg a Sex 9h-18h", enabled: true },
      ],
    };
    const night = new Date("2026-05-06T02:30:00Z"); // 23:30 America/Sao_Paulo
    const day = new Date("2026-05-06T15:30:00Z"); // 12:30 America/Sao_Paulo

    expect(pickAutoReplyRule({ config, text: "Qual o PREÇO?", contactName: "Ana", now: day })).toEqual({
      kind: "keyword",
      text: "Olá, Ana! Planos a partir de R$ 99.",
    });
    expect(pickAutoReplyRule({ config, text: "Qual o horario?", now: day })).toEqual({
      kind: "keyword",
      text: "Seg a Sex 9h-18h",
    });
    expect(pickAutoReplyRule({ config, text: "disabled", now: day, isNew: true })).toEqual({
      kind: "welcome",
      text: "Olá! Recebemos sua mensagem e já vamos te atender.",
    });
    expect(pickAutoReplyRule({ config, text: "Boa noite", contactName: "Ana", now: night })).toEqual({
      kind: "away",
      text: "Olá, Ana! Estamos fora do horário de atendimento. Respondemos assim que voltarmos.",
    });
    // Invalid timezone falls back to America/Sao_Paulo cleanly
    expect(isOutsideBusinessHours(config.away, "Not/A_Zone", night)).toBe(true);
    expect(isOutsideBusinessHours(config.away, "Not/A_Zone", day)).toBe(false);
  });

  test("send-queue preserves FIFO per-key and across-key admission past MAX_KEYS", async () => {
    const q = createWhatsAppSendQueue(() => 0);
    const seen = new Map<string, number[]>();
    const promises: Promise<void>[] = [];
    for (let i = 0; i < 650; i++) {
      const key = `k${i}`;
      promises.push(
        q.enqueue(key, async () => {
          const list = seen.get(key) ?? [];
          list.push(1);
          seen.set(key, list);
        }),
      );
      if (i % 10 === 0) {
        promises.push(
          q.enqueue(key, async () => {
            const list = seen.get(key) ?? [];
            list.push(2);
            seen.set(key, list);
          }),
        );
      }
    }
    await Promise.all(promises);
    await new Promise((r) => setTimeout(r, 0));
    expect(q.size).toBe(0);
    expect(seen.size).toBe(650);
    expect(seen.get("k0")).toEqual([1, 2]);
    expect(seen.get("k640")).toEqual([1, 2]);
    expect(seen.get("k649")).toEqual([1]);
  });

  test("quick-replies uses 1-row aggregate uniqueness/count check and avoids duplicate membership lookup", async () => {
    f = await setup();
    const deps = { db: f.db };
    const first = await createWhatsAppQuickReply(deps, f.owner.id, f.org.id, {
      shortcut: "/Ola",
      title: "Saudação",
      body: "Olá, {nome}!",
    });
    expect(first.shortcut).toBe("ola");

    await expect(
      createWhatsAppQuickReply(deps, f.owner.id, f.org.id, { shortcut: "ola", body: "Dup" }),
    ).rejects.toMatchObject({ code: "whatsapp.shortcut_taken" });

    // Updating the same reply with its own shortcut succeeds
    const updated = await updateWhatsAppQuickReply(deps, f.owner.id, f.org.id, first.id, {
      shortcut: "ola",
      body: "Oi, {nome}!",
    });
    expect(updated.body).toBe("Oi, {nome}!");

    const second = await createWhatsAppQuickReply(deps, f.owner.id, f.org.id, { shortcut: "pix", body: "Chave Pix" });
    await expect(
      updateWhatsAppQuickReply(deps, f.owner.id, f.org.id, second.id, { shortcut: "ola" }),
    ).rejects.toMatchObject({ code: "whatsapp.shortcut_taken" });

    expect(await deleteWhatsAppQuickReply(deps, f.owner.id, f.org.id, first.id)).toEqual({ deleted: true });
  });

  test("voices mayUseVoice filters own voices for non-owner workspaces without redundant ownership checks", async () => {
    f = await setup();
    // Create a second organization so single-org shortcut doesn't trigger
    const otherOrgId = crypto.randomUUID();
    await f.db.insert(schema.organizations).values({ id: otherOrgId, name: "Other" });

    const voiceOut = {
      voices: async () => [
        { id: "own-1", name: "Owner Clone", group: "own" as const, previewUrl: null },
        { id: "lib-1", name: "Library Voice", group: "library" as const, previewUrl: null },
      ],
      speak: async () => new Uint8Array(),
    };
    const deps = { db: f.db, voiceOut: voiceOut as never };
    expect((await voicesFor(deps, otherOrgId)).map((v) => v.id)).toEqual(["lib-1"]);
    expect(await mayUseVoice(deps, otherOrgId, "own-1")).toBe(false);
    expect(await mayUseVoice(deps, otherOrgId, "lib-1")).toBe(true);
  });

  test("pix CRC-16 LUT and cached BRL formatter match specification", () => {
    expect(crc16ccitt("123456789")).toBe("29B1");
    const msg = formatPixWhatsAppMessage({
      brCode: "0002016304ABCD",
      amount: 150,
      description: "Pedido #42",
      merchantName: "LOJA EXEMPLO",
    });
    expect(msg).toContain("Valor: *R$ 150,00*");
    expect(msg).toContain("0002016304ABCD");
  });

  test("ask-member memberNamedLike matches exact full name, unique first name, and rejects ambiguity", () => {
    const people = [
      { userId: "u1", name: "João Pedro Almeida" },
      { userId: "u2", name: "Maria Silva" },
      { userId: "u3", name: "Maria Oliveira" },
    ];
    expect(memberNamedLike(people, "Joao")).toBe("u1");
    expect(memberNamedLike(people, "João Pedro Almeida")).toBe("u1");
    expect(memberNamedLike(people, "Maria")).toBeNull();
    expect(memberNamedLike(people, "Maria Oliveira")).toBe("u3");
    expect(memberNamedLike(people, "Al")).toBeNull();
  });
});

describe("Connectors & Mail optimizations", () => {
  test("connectors/sites connectorsForUrl matches exact, www, trailing dot, path and suffix in order", () => {
    const keys = Object.keys(CONNECTOR_SITES);
    expect(connectorsForUrl("https://github.com/org/repo")).toEqual(["github"]);
    expect(connectorsForUrl("https://www.business.facebook.com./ads")).toEqual(["meta-ads", "facebook"]);
    expect(connectorsForUrl("https://acme.atlassian.net/browse/PROJ-1")).toEqual(["atlassian"]);
    expect(connectorsForUrl("https://docs.google.com/spreadsheets/d/123")).toEqual([
      "google-sheets",
      "google-workspace",
    ]);
    expect(connectorsForUrl("https://example.com/nope")).toEqual([]);
    // Verify meta-ads precedes facebook in CONNECTOR_SITES order
    expect(keys.indexOf("meta-ads")).toBeLessThan(keys.indexOf("facebook"));
  });

  test("apps-catalog & listing preloaded connectorStates and catalogSummary preserve parity", async () => {
    f = await setup();
    const server = { oauthApps: { github: {}, "google-workspace": {} }, composio: null, cloud: false };
    expect(offersCatalog("github", server.oauthApps)).toBe(true);
    const apps = await appsCatalog(f.db, f.org.id, server, f.owner.id);
    expect(apps.length).toBeGreaterThan(20);
    const summary = catalogSummary(apps);
    expect(summary).toContain("Connected here: none yet.");
    expect(summary).toContain('apps_catalog with "app"');

    // Also test preloaded === unpreloaded connectorStates
    const listing = connectorListing(server);
    const s1 = await connectorStates(f.db, f.org.id, server, { usable: [], listed: [] }, f.owner.id);
    const s2 = await connectorStates(f.db, f.org.id, server, { usable: [], listed: [] }, f.owner.id, {
      connections: [],
      mailboxes: [],
      listing,
    });
    expect(s2).toEqual(s1);
    expect(findApps(apps, "text to speech").some((a) => a.id === "elevenlabs")).toBe(true);
  });

  test("connectors/classify handles Set-backed rules and concurrent judgeTools preserving order", async () => {
    const readTools = ["custom_alpha", "custom_beta"];
    const writeTools = ["custom_gamma"];
    expect(classifyByRules({ name: "custom_alpha" }, new Set(readTools), new Set(writeTools))?.level).toBe("read");
    expect(classifyByRules({ name: "custom_gamma" }, new Set(readTools), new Set(writeTools))?.level).toBe("write");

    let inFlight = 0;
    let peak = 0;
    const judge = {
      ask: async (req: { questions: Record<string, unknown> }) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        const out: Record<string, { choice: string }> = {};
        for (const k of Object.keys(req.questions)) {
          out[k] = { choice: k.startsWith("level_") ? "write" : "changes_undoable" };
        }
        return out;
      },
    };
    const tools = Array.from({ length: 65 }, (_, i) => ({ name: `ambig_op_${i}`, description: `op ${i}` }));
    const judged = await judgeTools(judge as never, { orgId: "o1", server: "mcp", tools });
    expect(peak).toBeGreaterThan(1);
    expect([...judged.keys()]).toEqual(tools.map((t) => t.name));

    const classified = await classifyTools([{ name: "custom_alpha" }, { name: "custom_gamma" }, { name: "ambig_x" }], {
      orgId: "o1",
      server: "mcp",
      judge: judge as never,
      readTools,
      writeTools,
    });
    expect(classified.get("custom_alpha")?.source).toBe("preset");
    expect(classified.get("custom_gamma")?.source).toBe("preset");
    expect(classified.get("ambig_x")?.source).toBe("judge");
  });

  test("composio-files fillFileInputs runs uploads concurrently and preserves structure", async () => {
    let inFlight = 0;
    let peak = 0;
    const store = async (id: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return `stored://${id}`;
    };
    const schemaObj = {
      type: "object",
      properties: {
        cover: { type: "string", file_uploadable: true },
        attachments: { type: "array", items: { type: "string", file_uploadable: true } },
        note: { type: "string" },
      },
    };
    const res = await fillFileInputs(
      schemaObj,
      { cover: "f0", attachments: ["f1", "f2", "f3", "f4"], note: "ok" },
      store,
    );
    expect(peak).toBeGreaterThan(1);
    expect(res).toEqual({
      cover: "stored://f0",
      attachments: ["stored://f1", "stored://f2", "stored://f3", "stored://f4"],
      note: "ok",
    });

    const unchanged = { note: "only" };
    expect(await fillFileInputs(schemaObj, unchanged, store)).toBe(unchanged);
  });

  test("mail/retire-millionsend batches webhook deletes in parallel and commits in one transaction", async () => {
    f = await setup();
    const wrapper = createLocalKeyWrapper("k".repeat(32));
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      const whId = `00000000-0000-4000-8000-00000000000${i}`;
      const sealed = await sealSecret(
        wrapper,
        JSON.stringify({ apiKey: "ms_test", webhook: { id: whId, secret: "s" } }),
        mailAccountAad(f.org.id, id),
      );
      await f.db.insert(schema.mailAccounts).values({
        id,
        orgId: f.org.id,
        provider: "millionsend",
        via: "millionsend",
        address: `box${i}@acme.test`,
        status: "active",
        externalAccountId: crypto.randomUUID(),
        secretCiphertext: sealed.ciphertext,
        wrappedDataKey: sealed.wrappedDataKey,
        kekId: sealed.kekId,
        revokedAt: i === 3 ? new Date("2026-11-01T00:00:00Z") : null,
      });
      await f.db.insert(schema.agentScopes).values({
        orgId: f.org.id,
        agentId: f.agent.id,
        connectionId: id,
        scope: "mail:read",
      });
    }
    // Fail only webhook 1 (503), succeed on 0, 2, 3
    const fakeFetch = (async (url: string) => {
      await new Promise((r) => setTimeout(r, 10));
      return new Response(null, { status: url.endsWith("000000000001") ? 503 : 200 });
    }) as unknown as typeof fetch;

    const result = await retireMillionSendMailboxes({
      db: f.db,
      keyWrappers: [wrapper],
      orgId: f.org.id,
      fetch: fakeFetch,
    });
    const [id0, id1, id2, id3] = ids as [string, string, string, string];
    expect(result).toEqual({ checked: 4, webhooksLeft: [id1] });

    const rows = await f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, f.org.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(id0)?.secretCiphertext).toBeNull();
    expect(byId.get(id1)?.secretCiphertext).not.toBeNull();
    expect(byId.get(id1)?.revokedAt).not.toBeNull();
    expect(byId.get(id2)?.secretCiphertext).toBeNull();
    expect(byId.get(id3)?.revokedAt).toEqual(new Date("2026-11-01T00:00:00Z"));
    // Scopes removed for the 3 newly revoked accounts, kept untouched for already-revoked account 3
    const leftScopes = await f.db.select().from(schema.agentScopes).where(eq(schema.agentScopes.orgId, f.org.id));
    expect(leftScopes.map((s) => s.connectionId).filter((id) => id !== null)).toEqual([id3]);
    // Audit entries recorded only for the 3 newly revoked accounts
    const audits = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, f.org.id));
    const disc = audits.filter((a) => a.action === "mail_account.disconnected");
    expect(disc.length).toBe(3);
  });
});

describe("Meetings & Live Voice hot paths", () => {
  test("meeting-live refreshMeetingLive computes state atomically in 1 UPDATE across all transitions", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    expect(await refreshMeetingLive(deps, crypto.randomUUID())).toBeNull();

    const sessionId = crypto.randomUUID();
    await f.db.insert(schema.meetingSessions).values({
      id: sessionId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      requestedByUserId: f.owner.id,
      source: "ui",
      platform: "google_meet",
      urlHash: "h1",
      urlCiphertext: "c",
      urlWrappedDataKey: "w",
      urlKekId: "k",
      urlLabel: "meet.google.com/abc",
      title: "Sync",
      displayName: "Doug",
      speechMode: "chain",
      status: "live",
      interactive: true,
      sessionCode: "code1",
    });

    // listening
    expect((await refreshMeetingLive(deps, sessionId))?.assistantState).toBe("listening");

    // thinking (running lookup turn)
    const turnId = crypto.randomUUID();
    await f.db.insert(schema.meetingTurns).values({
      id: turnId,
      orgId: f.org.id,
      sessionId,
      triggerSeq: 1,
      kind: "lookup",
      status: "running",
      request: "check",
    });
    expect((await refreshMeetingLive(deps, sessionId))?.assistantState).toBe("thinking");

    // sharing via patch.screenShare overrides thinking
    const share = {
      shareId: "sh1",
      source: "artifact" as const,
      label: "Deck",
      startedAt: new Date().toISOString(),
    };
    expect((await refreshMeetingLive(deps, sessionId, { screenShare: share }))?.assistantState).toBe("sharing");
    // Omitted screenShare keeps existing screenShare -> still sharing
    expect((await refreshMeetingLive(deps, sessionId))?.assistantState).toBe("sharing");

    // speaking utterance overrides sharing
    const uttId = crypto.randomUUID();
    await f.db.insert(schema.meetingUtterances).values({
      id: uttId,
      orgId: f.org.id,
      sessionId,
      turnId,
      text: "Oi",
      status: "speaking",
    });
    expect((await refreshMeetingLive(deps, sessionId))?.assistantState).toBe("speaking");

    // End speaking and clear screenShare -> falls back to thinking
    await f.db.update(schema.meetingUtterances).set({ status: "done" }).where(eq(schema.meetingUtterances.id, uttId));
    expect((await refreshMeetingLive(deps, sessionId, { screenShare: null }))?.assistantState).toBe("thinking");

    // Non-live session -> idle
    await f.db.update(schema.meetingSessions).set({ status: "ended" }).where(eq(schema.meetingSessions.id, sessionId));
    expect((await refreshMeetingLive(deps, sessionId))?.assistantState).toBe("idle");
  });

  test("live-voice gemini & house trim added instructions in O(1) and zero-copy subarray PCM base64", () => {
    const geminiSent: Record<string, unknown>[] = [];
    const g = geminiSession(
      {
        instructions: "Base",
        voice: "Aoede",
        language: "pt-BR",
        delegate: false,
        speakFirst: false,
        model: "gemini-live",
      },
      {
        upstream: (m) => geminiSent.push(m as Record<string, unknown>),
        event: () => {},
        audio: () => {},
        reconnect: () => {},
      },
    );
    g.open();
    g.fromModel(JSON.stringify({ setupComplete: {} }));
    for (let i = 0; i < 40; i++) {
      g.command({ type: "session.instructions.append", content: `G-note-${i}-${"x".repeat(250)}` });
    }
    // Verify resumed setup includes trimmed instructions within 6000 added chars
    geminiSent.length = 0;
    g.open();
    const setupMsg = geminiSent[0]?.setup as { systemInstruction?: { parts?: { text?: string }[] } } | undefined;
    const setupInstr = setupMsg?.systemInstruction?.parts?.[0]?.text ?? "";
    const addedPart = setupInstr.split("# Added during the call\n")[1] ?? "";
    expect(addedPart.length).toBeGreaterThan(0);
    expect(addedPart.length).toBeLessThanOrEqual(6000);
    expect(addedPart).toContain("G-note-39-");
    expect(addedPart).not.toContain("G-note-0-");

    // Zero-copy subarray PCM base64 parity
    g.fromModel(JSON.stringify({ setupComplete: {} }));
    geminiSent.length = 0;
    const backing = new Uint8Array([0, 1, 2, 10, 20, 30, 40, 99]);
    const slice = backing.subarray(3, 7);
    g.audioIn(slice);
    const rtInput = geminiSent[0]?.realtimeInput as { audio?: { data?: string } } | undefined;
    expect(rtInput?.audio?.data).toBe(Buffer.from([10, 20, 30, 40]).toString("base64"));

    // House session
    const houseSent: Record<string, unknown>[] = [];
    const h = houseSession(
      { instructions: "Base", voice: "Cherry", language: "pt-BR", delegate: false, speakFirst: false },
      {
        upstream: (m) => houseSent.push(m as Record<string, unknown>),
        event: () => {},
        audio: () => {},
      },
    );
    h.open();
    h.fromModel(JSON.stringify({ type: "session.updated" }));
    for (let i = 0; i < 40; i++) {
      h.command({ type: "session.instructions.append", content: `H-note-${i}-${"y".repeat(250)}` });
    }
    const lastUpdate = houseSent.at(-1) as { session?: { instructions?: string } } | undefined;
    const hAdded = (lastUpdate?.session?.instructions ?? "").split("# Added during the call\n")[1] ?? "";
    expect(hAdded.length).toBeGreaterThan(0);
    expect(hAdded.length).toBeLessThanOrEqual(6000);
    expect(hAdded).toContain("H-note-39-");
    expect(hAdded).not.toContain("H-note-0-");

    houseSent.length = 0;
    h.audioIn(slice);
    expect((houseSent[0] as { audio: string }).audio).toBe(Buffer.from([10, 20, 30, 40]).toString("base64"));
  });

  test("live-voice-prompt clockText matches Intl formatting and caches formatter per timezone", () => {
    const at = new Date("2026-06-15T14:30:00Z");
    const expected = `${at.toLocaleString("en-GB", {
      timeZone: "America/Sao_Paulo",
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })} (America/Sao_Paulo)`;
    expect(clockText(at, "America/Sao_Paulo")).toBe(expected);
    expect(clockText(at, "America/Sao_Paulo")).toBe(expected);
    expect(() => clockText(at, "Invalid/Zone")).toThrow(RangeError);
  });
});
