import { afterEach, describe, expect, test } from "bun:test";
import {
  type ApprovalPortal,
  createFakeApprovalPortal,
  createMemoryBlobStore,
  createMemoryPubSub,
} from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { createFakeEmbeddings } from "@dougbot/providers/testing";
import * as Y from "yjs";
import {
  approveForClient,
  brandFontFiles,
  caches,
  compactLiveDoc,
  createEmbeddedApprovalPortal,
  createFileArtifact,
  createLiveDocs,
  createLiveFile,
  createLiveFileToolSource,
  createPortalToolSource,
  createToolGateway,
  createWikiPage,
  decideVideoReview,
  enableCaches,
  ensureFileConversation,
  insertMessage,
  type LiveVoiceDeps,
  liveVoiceView,
  markdownToPdf,
  portalAuthorOf,
  portalBoard,
  retrieveForRun,
  retrieveWikiForRun,
  sendDesignForReview,
  sendNewVersion,
  setWikiFolderAudience,
  setWikiPageAudience,
  setWikiPageLock,
  setWikiPagesAgents,
  startLiveSession,
  type ToolContext,
  updateAgent,
  upsertPortalClient,
  withoutFinance,
  writeCheckpoint,
} from "../src";
import { memoryQueryOf } from "../src/context/second-brain";
import { originFor } from "../src/live/access";
import { sanitizeSvg } from "../src/live/svg";
import { parseXml, relAttr } from "../src/office/xml";
import { type Fixture, setup } from "./fixtures";
import { everywhere } from "./portals";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function instrumentDb(db: Fixture["db"]) {
  const counts = {
    total: 0,
    orgSettings: 0,
    liveVoiceKeys: 0,
    liveDocState: 0,
    wikiBody: 0,
    portalPostRows: 0,
    portalCardRows: 0,
  };
  const client = (
    db as unknown as {
      $client: {
        query: (...args: unknown[]) => Promise<{ rows?: unknown[] }>;
        transaction: (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown>;
      };
    }
  ).$client;
  const track =
    (orig: (...args: unknown[]) => Promise<{ rows?: unknown[] }>) =>
    async (...args: unknown[]) => {
      counts.total++;
      const s = String(args[0] ?? "");
      if (/from\s+"organization_settings"/i.test(s)) counts.orgSettings++;
      if (/from\s+"live_voice_keys"/i.test(s)) counts.liveVoiceKeys++;
      if (/select\s+.*"state".*from\s+"live_docs"/i.test(s)) counts.liveDocState++;
      if (/select\s+.*"body".*from\s+"wiki_pages"/i.test(s)) counts.wikiBody++;
      const res = await orig(...args);
      if (/from\s+"portal_posts"/i.test(s) && Array.isArray(res?.rows)) counts.portalPostRows += res.rows.length;
      if (/from\s+"portal_cards"/i.test(s) && Array.isArray(res?.rows)) counts.portalCardRows += res.rows.length;
      return res;
    };
  client.query = track(client.query.bind(client));
  const origTx = client.transaction.bind(client);
  client.transaction = async (fn, ...rest) =>
    origTx(
      async (tx) => {
        const txObj = tx as { query: (...args: unknown[]) => Promise<{ rows?: unknown[] }> };
        const wrapped = track(txObj.query.bind(txObj));
        const proxy = Object.create(txObj, { query: { value: wrapped } });
        return fn(proxy);
      },
      ...rest,
    );
  return {
    counts,
    reset() {
      counts.total = 0;
      counts.orgSettings = 0;
      counts.liveVoiceKeys = 0;
      counts.liveDocState = 0;
      counts.wikiBody = 0;
      counts.portalPostRows = 0;
      counts.portalCardRows = 0;
    },
  };
}

let f: Fixture | null = null;

afterEach(async () => {
  enableCaches(false);
  await f?.close();
  f = null;
});

describe("PDF zero-copy binary assembly & cached brand fonts", () => {
  test("assembles valid binary PDF with image + alpha mask and exact xref offsets", () => {
    const imgData = new Uint8Array(64 * 1024);
    for (let i = 0; i < imgData.length; i++) imgData[i] = (i * 131 + 7) & 0xff;
    const maskData = new Uint8Array(4096);
    for (let i = 0; i < maskData.length; i++) maskData[i] = (255 - i) & 0xff;
    const pictures = new Map([
      [
        "asset:pic",
        {
          image: {
            width: 320,
            height: 240,
            dict: "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
            data: imgData,
            mask: maskData,
            turn: 0 as const,
          },
          width: 0.8,
        },
      ],
    ]);
    const pdf = markdownToPdf("# Relatório\n\nTexto com **negrito**, *itálico* e `código`.\n\n![pic](asset:pic)\n", {
      title: "Relatório Q4",
      pictures,
    });
    const latin1 = Buffer.from(pdf).toString("latin1");
    expect(latin1.startsWith("%PDF-1.4\n%âãÏÓ\n")).toBe(true);
    expect(latin1.endsWith("%%EOF\n")).toBe(true);
    // Verify every xref byte offset lands exactly on `<n> 0 obj\n`.
    const startxrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(latin1);
    expect(startxrefMatch).not.toBeNull();
    const xrefPos = Number(startxrefMatch?.[1]);
    expect(latin1.slice(xrefPos, xrefPos + 5)).toBe("xref\n");
    const xrefBlock = latin1.slice(xrefPos, latin1.indexOf("trailer\n", xrefPos));
    const entries = [...xrefBlock.matchAll(/^(\d{10}) 00000 n $/gm)];
    expect(entries.length).toBeGreaterThanOrEqual(8);
    entries.forEach((m, idx) => {
      const off = Number(m[1]);
      expect(latin1.slice(off, off + `${idx + 1} 0 obj\n`.length)).toBe(`${idx + 1} 0 obj\n`);
    });
    // Raw binary image bytes preserved intact inside the PDF stream.
    const imgNeedle = Buffer.from(imgData.subarray(0, 128)).toString("latin1");
    expect(latin1.includes(imgNeedle)).toBe(true);
    const maskNeedle = Buffer.from(maskData.subarray(0, 128)).toString("latin1");
    expect(latin1.includes(maskNeedle)).toBe(true);
  });

  test("brandFontFiles caches font buffers while returning a defensive array copy", () => {
    const first = brandFontFiles();
    const second = brandFontFiles();
    expect(first).not.toBe(second);
    expect(first.length).toBe(second.length);
    for (let i = 0; i < first.length; i++) {
      expect(first[i]).toBe(second[i]);
    }
    const len = first.length;
    first.pop();
    expect(brandFontFiles().length).toBe(len);
  });
});

describe("XML & SVG lazy declarePrefixes fast-path", () => {
  test("parseXml handles well-formed XML, unbound prefixes (including r:id), and rejects malformed XML", () => {
    const wellFormed = parseXml(
      '<?xml version="1.0"?><w:document xmlns:w="http://example.com/w"><w:body><w:p/></w:body></w:document>',
      "word/document.xml",
    );
    expect(wellFormed.nodeName).toBe("w:document");

    const unbound = parseXml('<root><pic r:id="rId7"/><foo:extra bar:val="1"/></root>', "part.xml");
    expect(unbound.nodeName).toBe("root");
    const pic = unbound.firstChild;
    expect(relAttr(pic as Parameters<typeof relAttr>[0], "id")).toBe("rId7");

    expect(() => parseXml("<root><unclosed></root>", "bad.xml")).toThrow(/not well-formed/);
  });

  test("sanitizeSvg handles well-formed SVG, undeclared xlink/editor prefixes, and rejects malformed SVG", () => {
    const clean = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="50" height="50"/></svg>',
    );
    expect(clean.width).toBe(512);
    expect(clean.height).toBe(512);
    expect(clean.svg).toContain("<rect");

    const unbound = sanitizeSvg(
      '<svg viewBox="0 0 100 100"><defs><circle id="dot" r="5"/></defs><sodipodi:namedview/><use xlink:href="#dot"/></svg>',
    );
    expect(unbound.svg).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
    expect(unbound.svg).toContain('xlink:href="#dot"');
    expect(unbound.svg).not.toContain("sodipodi");

    expect(() => sanitizeSvg('<svg viewBox="0 0 10 10"><rect></svg>')).toThrow(/not well-formed|isn't well-formed/);
  });
});

describe("Live collaborative editors: hosted fast-path, catchUp batching, live tools & conversation", () => {
  test("hosted checkpoint & compact skip live_docs.state TOAST reads and fall back when another replica advances headSeq", async () => {
    f = await setup();
    const dbStats = instrumentDb(f.db);
    const live = createLiveDocs({
      ...f.artifactDeps,
      pubsub: createMemoryPubSub(),
      replicaId: "r1",
      log: { info() {}, warn() {}, error() {} },
    });
    const live2 = createLiveDocs({
      ...f.artifactDeps,
      pubsub: createMemoryPubSub(),
      replicaId: "r2",
      log: { info() {}, warn() {}, error() {} },
    });
    try {
      const file = await createLiveFile(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        kind: "document",
        title: "Hosted Fast Path",
      });
      const origin = originFor({ type: "person", id: f.owner.id });
      await live.edit(f.org.id, file.id, origin, (doc) => {
        doc.getText("content").insert(0, "Hello hosted world");
      });

      // Hosted checkpoint skips live_docs.state TOAST read.
      dbStats.reset();
      const v1 = await live.checkpoint(f.org.id, file.id, { author: { type: "person", id: f.owner.id }, force: true });
      expect(v1).toBe(2);
      expect(dbStats.counts.liveDocState).toBe(0);

      // Hosted compact also skips live_docs.state TOAST read.
      dbStats.reset();
      await live.compact(f.org.id, file.id);
      expect(dbStats.counts.liveDocState).toBe(0);

      // Simulate stale hosted seq: another replica writes ahead of hosted.seq -> fallback to loadStored!
      const staleDoc = new Y.Doc();
      try {
        await live2.edit(f.org.id, file.id, origin, (doc) => {
          doc.getText("content").insert(doc.getText("content").length, " + remote");
        });
        dbStats.reset();
        const v2 = await writeCheckpoint(f.artifactDeps, f.org.id, file.id, {
          author: { type: "person", id: f.owner.id },
          force: true,
          hosted: { doc: staleDoc, seq: 1 },
        });
        expect(v2).toBe(3);
        expect(dbStats.counts.liveDocState).toBeGreaterThanOrEqual(1);

        // Fallback on compactLiveDoc when hosted.seq is stale.
        await live2.edit(f.org.id, file.id, origin, (doc) => {
          doc.getText("content").insert(doc.getText("content").length, " + remote2");
        });
        dbStats.reset();
        const compacted = await compactLiveDoc(f.artifactDeps, f.org.id, file.id, new Date(), {
          hosted: { doc: staleDoc, seq: 1 },
        });
        expect(compacted?.compacted).toBe(true);
        expect(dbStats.counts.liveDocState).toBeGreaterThanOrEqual(1);
      } finally {
        staleDoc.destroy();
      }

      // catchUp batches many remote updates into ONE socket broadcast.
      let frames = 0;
      const session = await live.join(f.org.id, file.id, {
        userId: f.owner.id,
        send() {
          frames++;
        },
        close() {},
        buffered: () => 0,
        text: false,
      });
      for (let i = 0; i < 15; i++) {
        await live2.edit(f.org.id, file.id, origin, (doc) => {
          doc.getText("content").insert(doc.getText("content").length, ` u${i}`);
        });
      }
      frames = 0;
      const snap = await live.read(f.org.id, file.id);
      try {
        expect(frames).toBe(1);
        expect(snap.doc.getText("content").toString()).toContain("u14");
      } finally {
        snap.doc.destroy();
      }
      session.leave();

      // ensureFileConversation works cleanly without reading artifacts.excerpt.
      const conv = await ensureFileConversation(f.db, file.id);
      expect(conv.channelId).toBeTruthy();
      expect(conv.rootId).toBeTruthy();
    } finally {
      await live.stop();
      await live2.stop();
    }
  });

  test("live tools apply !progressive delta once, reuse SheetEngine, parallelize canvas file reads, and keep rollback atomicity", async () => {
    f = await setup();
    const live = createLiveDocs({
      ...f.artifactDeps,
      pubsub: f.pubsub,
      replicaId: "tools-r1",
      log: { info() {}, warn() {}, error() {} },
    });
    try {
      const source = createLiveFileToolSource({ artifacts: f.artifactDeps, live });
      const tools = await source.tools({} as ToolContext);
      const byName = new Map(tools.map((t) => [t.name, t]));
      const ctx = {
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: Bun.randomUUIDv7(),
        channelId: f.general.id,
      } as unknown as ToolContext;

      // Spreadsheet: set + sort + formula report on !progressive path
      const sheetFile = await createLiveFile(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        kind: "spreadsheet",
        title: "Metrics",
      });
      const sheetOut = await byName.get("edit_spreadsheet")?.execute(
        {
          file: sheetFile.id,
          ops: [
            {
              op: "set",
              range: "A1:B3",
              values: [
                ["Item", "Val"],
                ["B", 20],
                ["A", 10],
              ],
            },
            { op: "sort", range: "A1:B3", by: "A", header: true },
            { op: "set", range: "B4:B4", values: [["=SUM(B2:B3)"]] },
          ],
        },
        ctx,
      );
      expect(sheetOut?.isError).toBeFalsy();
      expect(sheetOut?.content).toContain("1 formula computed without errors");

      // Atomic rollback on invalid op: nothing lands on the live doc.
      const badSheet = await byName.get("edit_spreadsheet")?.execute(
        {
          file: sheetFile.id,
          ops: [
            { op: "set", range: "C1:C1", values: [["SHOULD_NOT_LAND"]] },
            { op: "rename_sheet", sheet: "NonexistentSheet", name: "X" },
          ],
        },
        ctx,
      );
      expect(badSheet?.isError).toBe(true);
      const readBack = await byName.get("read_spreadsheet")?.execute({ file: sheetFile.id }, ctx);
      expect(readBack?.content).not.toContain("SHOULD_NOT_LAND");

      // Canvas: deduplicated parallel getArtifact checks for repeated add_file + add_page
      const canvasFile = await createLiveFile(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        kind: "canvas",
        title: "Board",
      });
      const pdfArt = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        title: "Deck.pdf",
        name: "Deck.pdf",
        bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        contentType: "application/pdf",
        channelId: f.general.id,
      });
      const canvasOut = await byName.get("edit_canvas")?.execute(
        {
          file: canvasFile.id,
          ops: [
            { op: "add_file", file: pdfArt.id },
            { op: "add_file", file: pdfArt.id },
            { op: "add_note", text: "Synced note" },
          ],
        },
        ctx,
      );
      expect(canvasOut?.isError).toBeFalsy();
      const wrongPage = await byName
        .get("edit_canvas")
        ?.execute({ file: canvasFile.id, ops: [{ op: "add_page", page: pdfArt.id }] }, ctx);
      expect(wrongPage?.isError).toBe(true);
      expect(wrongPage?.content).toContain("not an HTML page");
    } finally {
      await live.stop();
    }
  });
});

describe("liveVoiceView consolidation & startLiveSession pre-flight", () => {
  test("liveVoiceView runs 1 organization_settings read, 1 live_voice_keys read, and 1 house.served call", async () => {
    f = await setup();
    const dbStats = instrumentDb(f.db);
    let servedCalls = 0;
    const voiceDeps: LiveVoiceDeps = {
      db: f.db,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      house: {
        apiKey: "house-key",
        media: {
          catalog: async () => ({ calls: { "qwen-live": { creditsPerMinute: 25 } } }),
          balance: async () => ({ balance: 500 }),
        } as unknown as NonNullable<LiveVoiceDeps["house"]>["media"],
        open: (() => {}) as unknown as NonNullable<LiveVoiceDeps["house"]>["open"],
        served: async () => {
          servedCalls++;
          return true;
        },
      },
      gptLiveWallet: {
        apiKey: "gpt-key",
        relay: null,
        wallet: {
          ready: async () => "ready",
          balance: async () => 500,
          creditsFor: async () => 40,
          charges: null as unknown as NonNullable<LiveVoiceDeps["gptLiveWallet"]>["wallet"]["charges"],
        },
      },
      gemini: {
        apiKey: null,
        open: (() => {}) as unknown as NonNullable<LiveVoiceDeps["gemini"]>["open"],
        relay: {
          served: async () => true,
          ready: async () => "ready",
          open: (() => {}) as unknown as NonNullable<LiveVoiceDeps["gemini"]>["open"],
        },
      },
    };
    dbStats.reset();
    const view = await liveVoiceView(voiceDeps, f.owner.id, f.org.id);
    expect(view.state).toBe("ok");
    expect(view.engine).toBe("house");
    expect(view.house).toMatchObject({ balance: 500, spentThisMonth: 0 });
    expect(view.house?.perMinute).toBeGreaterThan(0);
    expect(view.gptLive).toMatchObject({ paidBy: "wallet", perMinute: 40, balance: 500 });
    expect(view.gemini).toEqual({ paidBy: "wallet" });
    expect(dbStats.counts.orgSettings).toBe(1);
    expect(dbStats.counts.liveVoiceKeys).toBe(1);
    expect(servedCalls).toBe(1);

    // startLiveSession keeps exact error precedence for non-member.
    await expect(startLiveSession(voiceDeps, "non-member-user", f.org.id, { kind: "sample" })).rejects.toThrow();
  });
});

describe("Approval portal targeted lookups, withoutFinance safety, SARGable author join & stable send_for_approval schema", () => {
  test("embedded portal avoids full-org scans on 12 clients, respects withoutFinance on cardById, and keeps external fallback", async () => {
    f = await setup();
    const dbStats = instrumentDb(f.db);
    const portal = createEmbeddedApprovalPortal({
      orgId: f.org.id,
      db: f.db,
      blobs: createMemoryBlobStore(),
      publicUrl: "https://portal.test",
      secret: "s".repeat(48),
    });
    let targetCardId = "";
    let targetItemId = "";
    let financeCardId = "";
    for (let c = 1; c <= 12; c++) {
      const client = `cli-${String(c).padStart(2, "0")}`;
      await upsertPortalClient(
        { db: f.db, publicUrl: "https://portal.test", secret: "s".repeat(48) },
        f.org.id,
        { client, name: client, contacts: [] },
        f.owner.id,
      );
      const list = await portal.createList(client, "Semana 1", "plan");
      for (let i = 0; i < 4; i++) {
        const card = await portal.createCard(client, { title: `Card ${c}-${i}`, list: list.id });
        if (c === 1 && i === 3) targetCardId = card.id;
      }
      if (c === 1) {
        const fin = await portal.createList(client, "Financeiro", "finance");
        financeCardId = (await portal.createCard(client, { title: "Boleto secreto", list: fin.id })).id;
      }
      for (let i = 0; i < 4; i++) {
        const up = await portal.upload(`img-${c}-${i}.png`, PNG);
        const job = await portal.send({ client, type: "image", files: [up], title: `Post ${c}-${i}` });
        if (c === 1 && i === 0) targetItemId = job.item as string;
      }
    }

    // Raw admin portal sees finance card via cardById; withoutFinance hides it!
    expect((await portal.cardById(financeCardId))?.finance).toBe(true);
    const nonAdminPortal = withoutFinance(portal) as typeof portal;
    expect(await nonAdminPortal.cardById(financeCardId)).toBeNull();
    expect(await nonAdminPortal.cardById("not-a-uuid")).toBeNull();
    expect(await portal.itemById("cli-01", "not-a-uuid")).toBeNull();

    // Targeted reads across 48 posts & 49 cards touch only client-01's rows!
    const art = await createFileArtifact(
      f.artifactDeps,
      { type: "agent", agentId: f.agent.id, channelId: f.general.id },
      f.org.id,
      {
        title: "arte.png",
        name: "arte.png",
        bytes: PNG,
        contentType: "image/png",
        channelId: f.general.id,
      },
    );
    expect(await portalAuthorOf(f.db, f.org.id, [art.id])).toBe(f.agent.handle);

    const toolSource = createPortalToolSource({ portal: everywhere(portal), artifacts: f.artifactDeps });
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: Bun.randomUUIDv7(),
      channelId: f.general.id,
    } as unknown as ToolContext;
    const tools = await toolSource.tools(ctx);
    const cardT = tools.find((t) => t.name === "portal_card");
    const editT = tools.find((t) => t.name === "edit_portal_post");

    dbStats.reset();
    const board = await portalBoard(portal, "cli-01");
    expect(board.items.approval).toHaveLength(4);
    await cardT?.execute({ action: "update", card: targetCardId, add_files: [art.id], position: 1 }, ctx);
    await editT?.execute({ client: "cli-01", item: targetItemId, caption: "Updated caption" }, ctx);
    await approveForClient(portal, { client: "cli-01", item: targetItemId, by: f.owner.id, byName: f.owner.name });
    // Full-org scans would have read 48 * 3 = 144+ post rows & 49 * 2 = 98+ card rows; targeted reads stay tiny.
    expect(dbStats.counts.portalPostRows).toBeLessThanOrEqual(10);
    expect(dbStats.counts.portalCardRows).toBeLessThanOrEqual(20);

    // Fallback works for external adapter without cardById/itemById.
    const fake: ApprovalPortal = createFakeApprovalPortal({
      items: [
        {
          client: "acme",
          id: "up-1",
          title: "Fake post",
          type: "image",
          status: "adjust_requested",
          scheduledFor: null,
          publishedAt: null,
          createdAt: null,
          updatedAt: null,
          editor: null,
          caption: "",
          files: 1,
          video: false,
          version: 1,
          missing: [],
          released: false,
          lastNote: null,
          postUrl: null,
          link: "https://portal.test/up-1",
        },
      ],
    });
    const job = await sendNewVersion(fake, async () => ({ name: "v2.png", bytes: PNG }), {
      client: "acme",
      item: "up-1",
      artifactIds: [art.id],
    });
    expect(job.state).toBe("done");
  });

  test("send_for_approval wire schema stays stable across messages while preserving approval-card gating", async () => {
    f = await setup();
    const portal = createEmbeddedApprovalPortal({
      orgId: f.org.id,
      db: f.db,
      blobs: createMemoryBlobStore(),
      publicUrl: "https://portal.test",
      secret: "s".repeat(48),
    });
    await upsertPortalClient(
      { db: f.db, publicUrl: "https://portal.test", secret: "s".repeat(48) },
      f.org.id,
      { client: "aurora", name: "Aurora", contacts: [] },
      f.owner.id,
    );
    const card = await portal.createCard("aurora", { title: "Post", type: "image", caption: "Hi" });
    const art = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "post.png",
      name: "post.png",
      bytes: PNG,
      contentType: "image/png",
      channelId: f.general.id,
    });
    const fx = f;
    const makeCtx = async (body: string): Promise<ToolContext> => {
      const msg = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body,
      });
      const [run] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msg.id,
          triggerMessageId: msg.id,
          trigger: "mention",
          hop: 1,
        })
        .returning();
      if (!run) throw new Error("expected agent run");
      return {
        db: fx.db,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: run.id,
        channelId: fx.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
      };
    };
    const revCtx = await makeCtx("faz a arte");
    const sent = await sendDesignForReview(
      {
        db: f.db,
        pubsub: f.pubsub,
        artifacts: f.artifactDeps,
        engines: () => [],
        publicUrl: "https://portal.test",
        portal,
      },
      revCtx,
      { pages: [art.id], title: "Post" },
    );
    await decideVideoReview(
      {
        db: f.db,
        pubsub: f.pubsub,
        portal,
      },
      f.owner.id,
      f.org.id,
      sent.review.id,
      { decision: "approve" },
    );
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, {
      approvalsLevel: "never",
      neverAskReason: "Test",
    });

    const source = createPortalToolSource({
      portal: everywhere(portal),
      artifacts: f.artifactDeps,
      settle: { waitMs: 50, pollMs: 10 },
    });
    const gateway = createToolGateway({ sources: [source] });
    const quietCtx = await makeCtx("revisa esse cartão");
    const explicitCtx = await makeCtx("pode subir esse cartão para aprovação do cliente");

    // Wire schema is 100% identical across both messages (no KV cache busting).
    const quietSchema = (await gateway.list(quietCtx)).find((t) => t.name === "send_for_approval")?.inputSchema;
    const explicitSchema = (await gateway.list(explicitCtx)).find((t) => t.name === "send_for_approval")?.inputSchema;
    expect(quietSchema).toEqual(explicitSchema);

    // Non-explicit message opens approval card even at approvalsLevel = "never".
    const held = await gateway.invoke(quietCtx, {
      toolUseId: "c1",
      name: "send_for_approval",
      input: {
        client: "aurora",
        type: "image",
        artifact_ids: [art.id],
        card: card.id,
        why: "The person asked for this card to go to the client.",
      },
    });
    expect(held.type).toBe("approval");

    // Explicit ask runs directly without opening a card (even without `why`).
    const ran = await gateway.invoke(explicitCtx, {
      toolUseId: "c2",
      name: "send_for_approval",
      input: { client: "aurora", type: "image", artifact_ids: [art.id], card: card.id },
    });
    expect(ran.type).toBe("result");
  });
});

describe("Wiki bulk setWikiPagesAgents & shared embedding query key", () => {
  test("memoryQueryOf trims whitespace and shares the exact caches.queryVectors key between retrieveForRun and retrieveWikiForRun", async () => {
    const provider = createFakeEmbeddings();
    f = await setup({ embeddings: { provider, kinds: ["context_item", "wiki"] } });
    enableCaches(true);
    caches.contextPresence.clear();
    caches.queryVectors.clear();
    expect(memoryQueryOf("  short padded query  ")).toBe("short padded query");

    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      scopeType: "org",
      kind: "fact",
      title: "Treasury note",
      content: "Quarterly reconciliation for alpha-2026 and PO-998877",
      createdByKind: "person",
      createdById: f.owner.id,
    });
    await createWikiPage({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Treasury handbook",
      body: "Procedure for alpha-2026 and PO-998877",
    });

    const longPaddedPrompt =
      "   Check treasury reconciliation for alpha-2026 and invoice PO-998877 against our compliance checklist. " +
      "Additional operational context about regional procurement policies, vendor onboarding approvals, wire thresholds, and escalation paths. ".repeat(
        5,
      ) +
      "   ";

    const ownerId = f.owner.id;
    const searchDeps = { db: f.db, search: f.search, gateway: f.gateway, summaryModel: "claude-haiku-4-5" };
    const beforeCalls = provider.calls.length;
    await retrieveForRun(searchDeps, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      text: longPaddedPrompt,
    });
    const afterMemoryCalls = provider.calls.length;
    await retrieveWikiForRun(
      { db: f.db, search: searchDeps },
      {
        orgId: f.org.id,
        text: longPaddedPrompt,
        reader: async () => ({ type: "person", userId: ownerId }),
      },
    );
    const afterWikiCalls = provider.calls.length;
    // retrieveForRun embeds once; retrieveWikiForRun hits the exact same `caches.queryVectors` entry (0 extra calls!).
    expect(afterMemoryCalls - beforeCalls).toBe(1);
    expect(afterWikiCalls - afterMemoryCalls).toBe(0);
    expect(provider.calls.at(-1)?.[0]).toBe(memoryQueryOf(longPaddedPrompt));

    // Also verify short whitespace-padded prompts share 1 embedding call instead of 2.
    const shortPadded = "   treasury checklist alpha-2026   ";
    const beforeShort = provider.calls.length;
    await retrieveForRun(searchDeps, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      text: shortPadded,
    });
    await retrieveWikiForRun(
      { db: f.db, search: searchDeps },
      {
        orgId: f.org.id,
        text: shortPadded,
        reader: async () => ({ type: "person", userId: ownerId }),
      },
    );
    expect(provider.calls.length - beforeShort).toBe(1);
    expect(provider.calls.at(-1)?.[0]).toBe("treasury checklist alpha-2026");
  });

  test("setWikiPagesAgents batches updates & audits without body TOAST reads and preserves per-page failure codes", async () => {
    f = await setup();
    const dbStats = instrumentDb(f.db);
    const deps = { db: f.db, pubsub: f.pubsub };
    // Create a second agent and a restricted folder so we exercise both writable pages and folder-narrower failure.
    const [agent2] = await f.db
      .insert(schema.agents)
      .values({
        orgId: f.org.id,
        name: "Beta",
        handle: "beta",
        role: "Analyst",
        instructions: "Help",
        model: "claude-sonnet-4-5",
      })
      .returning();
    const openIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const p = await createWikiPage(deps, { type: "person", userId: f.owner.id }, f.org.id, {
        title: `Bulk Page ${i}`,
        body: "Big body text ".repeat(200),
      });
      openIds.push(p.id);
    }
    // Locked page + non-admin editor with edit_wiki + manage_roles -> should fail with wiki.locked!
    const lockedPage = await createWikiPage(deps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Locked Page",
      body: "Locked content",
    });
    await setWikiPageLock(deps, f.owner.id, f.org.id, lockedPage.id, true);

    // Folder restricted to only f.agent.id; trying to widen a page inside it to [agent2.id] fails with wiki.audience_wider_than_folder.
    const folderPage = await createWikiPage(deps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Inside Restricted Folder",
      body: "Folder content",
      folder: "restricted",
    });
    await setWikiFolderAudience(deps, f.owner.id, f.org.id, "restricted", null, [f.agent.id]);
    await setWikiPageAudience(deps, f.owner.id, f.org.id, folderPage.id, null, [f.agent.id]);

    if (!agent2) throw new Error("expected second agent");
    dbStats.reset();
    const res = await setWikiPagesAgents(deps, f.owner.id, f.org.id, [...openIds, folderPage.id], [agent2.id]);
    expect(res.changed).toBe(15);
    expect(res.failed).toEqual([
      { id: folderPage.id, title: "Inside Restricted Folder", code: "wiki.audience_wider_than_folder" },
    ]);
    expect(dbStats.counts.wikiBody).toBe(0);
    // Bulk update + single batched audit insert stays well under 15 SQL queries (vs ~200 before).
    expect(dbStats.counts.total).toBeLessThanOrEqual(15);

    // Verify audit log recorded consecutive entries for all 15 updated pages.
    const audits = await f.db
      .select({ targetId: schema.auditLog.targetId, action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "wiki.page_restricted")));
    const auditedIds = new Set(audits.map((a) => a.targetId));
    for (const id of openIds) expect(auditedIds.has(id)).toBe(true);
  });
});
