import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import type { CellStyle, WorkbookData } from "@dougbot/live";
import { writeAwarenessUpdate } from "@dougbot/live/protocol";
import { applyAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { statementsDuring } from "../../db/test/pglite";
import {
  createBoard,
  createKanbanToolSource,
  createMarketplaceToolSource,
  createRole,
  insertMessage,
  saveSkill,
} from "../src";
import { readGithubImport } from "../src/agent-import";
import { audienceMembers, countViewers, dashboardViewerCount } from "../src/dashboards/access";
import { parseWidgetSuggestions } from "../src/dashboards/suggestions";
import { DocPresence, MAX_SOCKET_CLIENTS } from "../src/live/awareness";
import { writeCheckpoint } from "../src/live/checkpoints";
import { shareUrl } from "../src/marketplace/share-id";
import { chartNumber } from "../src/office/chart-draw";
import { docxToDocument } from "../src/office/docx-document";
import { docxToHtml, docxToMarkdown, readDocx } from "../src/office/docx-html";
import { addFunctionPrefixes, shiftA1, stripFunctionPrefixes } from "../src/office/formulas";
import { readXlsx } from "../src/office/xlsx-read";
import { writeXlsx } from "../src/office/xlsx-write";
import { readGithubNotes } from "../src/wiki-github";
import { listZip, zip } from "../src/zip";
import { addMember, type Fixture, setup } from "./fixtures";
import { makeLiveFile } from "./live-fixtures";
import { DOC_PICTURE } from "./office-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const escXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function makeDocx(paragraphs: string[], images: Uint8Array[] = []): Uint8Array {
  const rels: string[] = [];
  const files: [string, string | Uint8Array][] = [
    [
      "_rels/.rels",
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ],
  ];
  const bodyParts = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${escXml(p)}</w:t></w:r></w:p>`);
  images.forEach((img, i) => {
    const rId = `rImg${i + 1}`;
    rels.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img${i + 1}.png"/>`,
    );
    files.push([`word/media/img${i + 1}.png`, img]);
    bodyParts.push(
      `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="${i + 1}" name="P" descr="img ${i + 1}"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="${rId}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
    );
  });
  files.push([
    "word/document.xml",
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${bodyParts.join("")}</w:body></w:document>`,
  ]);
  if (rels.length > 0) {
    files.push([
      "word/_rels/document.xml.rels",
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>`,
    ]);
  }
  return zip(files);
}

describe("office docx-html and docx-document optimizations", () => {
  test("docxToMarkdown handles interior whitespace runs in linear time without ReDoS", async () => {
    const bad = makeDocx([`a${" ".repeat(80_000)}b`, "  *bold*  ", "   "]);
    const t0 = performance.now();
    const md = await docxToMarkdown(bad);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1000);
    expect(md).toContain(`a${" ".repeat(80_000)}b`);
    expect(md).toContain("\\*bold\\*");
  });

  test("readDocx skips base64 data URLs when dataUrls is false, and docxToDocument keeps raw picture bytes", async () => {
    const bytes = makeDocx(["Hello"], [DOC_PICTURE, DOC_PICTURE]);

    const withUrls = readDocx(bytes, true);
    const imgsWithUrls = withUrls.flatMap((b) => (b.kind === "p" ? b.inlines.filter((i) => i.kind === "img") : []));
    expect(imgsWithUrls).toHaveLength(2);
    expect(imgsWithUrls[0]?.src.startsWith("data:image/png;base64,")).toBe(true);

    const withoutUrls = readDocx(bytes, true, { dataUrls: false });
    const imgsWithoutUrls = withoutUrls.flatMap((b) =>
      b.kind === "p" ? b.inlines.filter((i) => i.kind === "img") : [],
    );
    expect(imgsWithoutUrls).toHaveLength(2);
    expect(imgsWithoutUrls[0]?.src).toBe("");
    expect(imgsWithoutUrls[0]?.bytes).toEqual(DOC_PICTURE);
    expect(imgsWithoutUrls[0]?.type).toBe("image/png");

    let n = 0;
    const doc = docxToDocument(bytes, {
      pictureId: () => `pic-${++n}`,
      maxPictureBytes: 1024 * 1024,
      maxEachBytes: 1024 * 1024,
    });
    expect(doc.pictures).toHaveLength(2);
    expect(doc.pictures[0]).toEqual({ id: "pic-1", bytes: DOC_PICTURE, contentType: "image/png" });
    expect(doc.blocks.some((b) => b.type === "image" && b.asset === "pic-1" && b.alt === "img 1")).toBe(true);

    const html = await docxToHtml(bytes);
    expect(html).toContain("data:image/png;base64,");
  });
});

describe("wiki-github suffix-trie attachment matching and slash-trim", () => {
  test("matches literal, URL-encoded, case-sensitive, duplicate-name, and .xls-in-.xlsx attachments identically", async () => {
    f = await setup();
    const archive = zip([
      [
        "repo-main/notes/a.md",
        "See ![img](my%20photo%201.png) and report.xlsx and Upper.PDF and xfoo.png.bak and dup.png",
      ],
      ["repo-main/notes/b.md", "Only link to o.png; nothing else mentioned."],
      ["repo-main/assets/my photo 1.png", new Uint8Array([1, 2, 3])],
      ["repo-main/assets/report.xls", new Uint8Array([4, 5])],
      ["repo-main/assets/report.xlsx", new Uint8Array([6, 7])],
      ["repo-main/assets/Upper.PDF", new Uint8Array([8, 9])],
      ["repo-main/assets/upper.pdf", new Uint8Array([10, 11])],
      ["repo-main/assets/foo.png", new Uint8Array([12, 13])],
      ["repo-main/assets/o.png", new Uint8Array([14, 15])],
      ["repo-main/assets/missing.jpg", new Uint8Array([16, 17])],
      ["repo-main/dir1/dup.png", new Uint8Array([18])],
      ["repo-main/dir2/dup.png", new Uint8Array([19])],
      ["repo-main/secrets.txt", "should never be included"],
    ]);

    const fakeFetch = (async () =>
      new Response(archive, {
        status: 200,
        headers: { "content-type": "application/zip" },
      })) as unknown as typeof fetch;

    const out = await readGithubNotes(
      { db: f.db, fetch: fakeFetch },
      f.owner.id,
      f.org.id,
      "https://github.com/acme/vault/tree/main",
    );
    const names = listZip(out)
      .map((e) => e.path)
      .sort();
    expect(names).toEqual([
      "assets/Upper.PDF",
      "assets/foo.png",
      "assets/my photo 1.png",
      "assets/o.png",
      "assets/report.xls",
      "assets/report.xlsx",
      "dir1/dup.png",
      "dir2/dup.png",
      "notes/a.md",
      "notes/b.md",
    ]);
  });

  test("folder trim avoids ReDoS on interior slash runs", async () => {
    f = await setup();
    // Stay under ZIP's 65,535-byte uint16 filename limit while still triggering quadratic regex backtracking if unfixed.
    const folder = `a${"/".repeat(40_000)}b`;
    const encodedFolder = `a${"%2F".repeat(40_000)}b`;
    const archive = zip([[`repo-main/${folder}/note.md`, "# Hello"]]);
    const fakeFetch = (async () =>
      new Response(archive, {
        status: 200,
        headers: { "content-type": "application/zip" },
      })) as unknown as typeof fetch;

    const t0 = performance.now();
    const out = await readGithubNotes(
      { db: f.db, fetch: fakeFetch },
      f.owner.id,
      f.org.id,
      `https://github.com/acme/vault/tree/main/${encodedFolder}`,
    );
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(listZip(out).map((e) => e.path)).toEqual(["note.md"]);
  });
});

describe("live checkpoints metadata pre-check", () => {
  test("skips loading state and update rows when headSeq <= checkpointSeq", async () => {
    f = await setup();
    const file = await makeLiveFile(f, "spreadsheet", { title: "Checkpoint Perf" });
    const state = Buffer.alloc(64 * 1024, 0x41).toString("base64");
    await f.db
      .update(schema.liveDocs)
      .set({ state, stateBytes: 64 * 1024, headSeq: 5, checkpointSeq: 5, compactedSeq: 0 })
      .where(eq(schema.liveDocs.artifactId, file.id));

    const fix = f;
    const stmts = await statementsDuring(() => writeCheckpoint(fix.artifactDeps, fix.org.id, file.id));
    expect(stmts).toHaveLength(1);
    expect(stmts[0]).not.toContain('"state"');
    expect(stmts[0]).not.toContain("live_doc_updates");
    expect(await writeCheckpoint(f.artifactDeps, f.org.id, file.id)).toBeNull();
  });
});

describe("live DocPresence incremental peer tracking and socket index", () => {
  test("cursor moves do not trigger changed(), multi-tab mode changes and socket handoff stay exact", () => {
    const doc = new Y.Doc();
    let changedCalls = 0;
    const presence = new DocPresence(doc, {
      broadcast() {},
      relay() {},
      changed() {
        changedCalls++;
      },
    });
    try {
      const sockA = { id: "a" };
      const sockB = { id: "b" };
      const alice = { kind: "person" as const, id: "u-alice", name: "Alice", color: "#112233" };
      const whoAlice = { user: alice, viewOnly: false, hidden: false };

      const apply = (sock: object, clientId: number, clock: number, state: Record<string, unknown> | null) => {
        const entry = presence.filter(sock, whoAlice, { clientId, clock, state });
        if (entry) applyAwarenessUpdate(presence.awareness, writeAwarenessUpdate([entry]), sock);
      };

      // Tab 1 joins viewing -> changed (1)
      apply(sockA, 1, 1, { user: alice, mode: "viewing", cursor: { x: 0, y: 0 } });
      expect(changedCalls).toBe(1);

      // 100 cursor moves in same mode -> 0 additional changed() calls
      for (let i = 2; i <= 101; i++) {
        apply(sockA, 1, i, { user: alice, mode: "viewing", cursor: { x: i, y: i } });
      }
      expect(changedCalls).toBe(1);

      // Tab 2 joins editing -> effective mode becomes editing -> changed (2)
      apply(sockB, 2, 1, { user: alice, mode: "editing", cursor: { x: 1, y: 1 } });
      expect(changedCalls).toBe(2);
      expect(presence.peers()).toEqual([{ kind: "person", id: "u-alice", mode: "editing" }]);

      // Tab 1 switches to editing too -> still editing -> no change
      apply(sockA, 1, 102, { user: alice, mode: "editing" });
      expect(changedCalls).toBe(2);

      // Client 1 hands over from sockA to sockB (same person) -> bySocket updates cleanly
      apply(sockB, 1, 103, { user: alice, mode: "editing" });
      expect(presence.socketClients(sockA)).toEqual([]);
      expect(presence.socketClients(sockB).sort()).toEqual([1, 2]);

      // Dropping sockA does not remove client 1 owned by sockB now
      presence.dropSocket(sockA, sockA);
      expect(presence.ownedClients().sort()).toEqual([1, 2]);
      expect(changedCalls).toBe(2);

      // Dropping sockB removes both clients -> changed (3)
      presence.dropSocket(sockB, sockB);
      expect(changedCalls).toBe(3);
      expect(presence.peers()).toEqual([]);
      expect(presence.socketClients(sockB)).toEqual([]);

      // Multi-entry batch from replica: client 10 leaves while client 11 joins for same peer+mode -> net no change
      const bob = { kind: "person" as const, id: "u-bob", name: "Bob", color: "#445566" };
      presence.applyRemote(
        "r1",
        writeAwarenessUpdate([{ clientId: 10, clock: 1, state: { user: bob, mode: "viewing" } }]),
      );
      expect(changedCalls).toBe(4);
      presence.applyRemote(
        "r1",
        writeAwarenessUpdate([
          { clientId: 10, clock: 2, state: null },
          { clientId: 11, clock: 1, state: { user: bob, mode: "viewing" } },
        ]),
      );
      expect(changedCalls).toBe(4);

      // Socket client cap still enforced
      const sockC = { id: "c" };
      for (let i = 1; i <= MAX_SOCKET_CLIENTS + 3; i++) {
        const res = presence.filter(sockC, whoAlice, {
          clientId: 200 + i,
          clock: 1,
          state: { user: alice, mode: "viewing" },
        });
        expect(res !== null).toBe(i <= MAX_SOCKET_CLIENTS);
      }
      expect(presence.socketClients(sockC)).toHaveLength(MAX_SOCKET_CLIENTS);
    } finally {
      presence.destroy();
      doc.destroy();
    }
  });
});

describe("marketplace tools projection and shareUrl ReDoS", () => {
  test("publish_skill_to_marketplace projects 5 skill columns without fetching TOAST body", async () => {
    f = await setup();
    await saveSkill({ db: f.db, blobs: f.artifactDeps.blobs, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "release-checklist",
      description: "Checklist for releases",
      body: `# Release\n${"Step details. ".repeat(500)}`,
      metadata: {},
      source: "manual",
    });
    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "publish skill release-checklist",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();

    const src = createMarketplaceToolSource();
    const tools = await src.tools({} as never);
    const publishSkill = tools.find((t) => t.name === "publish_skill_to_marketplace");
    if (!publishSkill || !run) throw new Error("missing publish_skill_to_marketplace tool or run");
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      approved: true,
      approvedBy: f.owner.id,
    } as never;

    let out!: Awaited<ReturnType<typeof publishSkill.execute>>;
    const stmts = await statementsDuring(async () => {
      out = await publishSkill.execute({ skill_name: "missing-skill" }, ctx);
    });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("release-checklist");
    const listStmt = stmts.find((s) => s.includes('from "skills"') && s.includes("order by"));
    expect(listStmt).toBeDefined();
    expect(listStmt).not.toContain('"body"');
    expect(listStmt).not.toContain('"description"');

    // Publishing the real skill also succeeds cleanly using the 5-column projection
    const published = await publishSkill.execute({ skill_name: "release-checklist", visibility: "org" }, ctx);
    expect(published.isError).toBeUndefined();
    expect(published.content).toContain("release-checklist");
  });

  test("shareUrl strips trailing slashes in linear time without ReDoS", () => {
    expect(shareUrl("https://dougbot.app///", "abc")).toBe("https://dougbot.app/s/abc");
    expect(shareUrl("https://dougbot.app", "abc")).toBe("https://dougbot.app/s/abc");
    expect(shareUrl("///", "abc")).toBe("/s/abc");
    expect(shareUrl("", "abc")).toBe("/s/abc");

    const bad = `https://x.com/${"/".repeat(80_000)}a`;
    const t0 = performance.now();
    expect(shareUrl(bad, "id")).toBe(`${bad}/s/id`);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("kanban-tools lightweight board/list projections", () => {
  test("get_board_card and search_board_cards do not load full board cards", async () => {
    f = await setup();
    const actor = { type: "person" as const, userId: f.owner.id };
    const board = await createBoard({ db: f.db }, actor, f.org.id, {
      name: "Sales Pipeline",
      kind: "crm",
      lists: ["Lead", "Won"],
      labels: [{ name: "VIP", color: "red" }],
      fields: [{ name: "MRR", type: "currency", currency: "USD" }],
    });
    const fix = f;
    const listId = board.lists[0]?.id;
    const labelId = board.labels[0]?.id;
    const fieldId = board.fields[0]?.id;
    if (!listId || !labelId || !fieldId) throw new Error("missing board metadata");

    const cards = Array.from({ length: 30 }, (_, i) => ({
      id: Bun.randomUUIDv7(),
      orgId: fix.org.id,
      boardId: board.id,
      listId,
      title: i === 0 ? "Target Flagship Deal" : `Other Deal ${i}`,
      description: "Details",
      position: i,
      labels: [labelId],
      members: [],
      checklist: [],
      comments: [],
      values: { [fieldId]: 5000 + i },
      createdByType: "person" as const,
      createdById: fix.owner.id,
    }));
    await fix.db.insert(schema.kanbanCards).values(cards);

    const src = createKanbanToolSource({});
    const tools = await src.tools({} as never);
    const getCardTool = tools.find((t) => t.name === "get_board_card");
    const searchTool = tools.find((t) => t.name === "search_board_cards");
    const firstCard = cards[0];
    if (!getCardTool || !searchTool || !firstCard) throw new Error("missing kanban tools or card");
    const ctx = { db: fix.db, orgId: fix.org.id, agentId: fix.agent.id, channelId: fix.general.id } as never;

    let cardOut!: Awaited<ReturnType<typeof getCardTool.execute>>;
    const getStmts = await statementsDuring(async () => {
      cardOut = await getCardTool.execute({ card_id: firstCard.id }, ctx);
    });
    expect(cardOut.isError).toBeUndefined();
    expect(cardOut.content).toContain('on board "Sales Pipeline"');
    expect(cardOut.content).toContain('list "Lead"');
    expect(cardOut.content).toContain("Labels: VIP");
    expect(cardOut.content).toContain("MRR");
    // Must not select all cards of the board (`kanban_cards` queried only by target card id)
    const fullBoardCardScan = getStmts.filter(
      (s) => s.includes('from "kanban_cards"') && !s.includes('"kanban_cards"."id" ='),
    );
    expect(fullBoardCardScan).toHaveLength(0);

    let searchOut!: Awaited<ReturnType<typeof searchTool.execute>>;
    const searchStmts = await statementsDuring(async () => {
      searchOut = await searchTool.execute({ board_id: board.id, q: "Flagship", limit: 10 }, ctx);
    });
    expect(searchOut.isError).toBeUndefined();
    expect(searchOut.content).toContain("Found 1 matching cards");
    expect(searchOut.content).toContain("labels: VIP");
    expect(searchOut.content).toContain("MRR=5000");
    // Must only query kanban_cards once (for searchBoardCards), never a second time for getBoard
    const cardQueries = searchStmts.filter((s) => s.includes('from "kanban_cards"'));
    expect(cardQueries).toHaveLength(1);

    // Empty search returns cleanly
    const emptyOut = await searchTool.execute({ board_id: board.id, q: "NoSuchCardXYZ" }, ctx);
    expect(emptyOut.content).toContain("Found 0 matching cards");
    expect(emptyOut.content).toContain("No matching cards found.");

    // Non-existent board still returns Not done error
    const missingOut = await searchTool.execute({ board_id: Bun.randomUUIDv7(), q: "x" }, ctx);
    expect(missingOut.isError).toBe(true);
    expect(missingOut.content).toContain("Not done:");
  });
});

describe("Excel hot loops: formulas, xlsx-read, xlsx-write, chart-draw", () => {
  test("shiftA1 and addFunctionPrefixes preserve exact Excel semantics", () => {
    expect(shiftA1('SUM(A1:$B$2)+IF(C1>0,D1*E1,"A1+B1")+Sheet1!F1+SUM(A:C)+SUM(1:3)+#REF!', 2, 1)).toBe(
      'SUM(B3:$B$2)+IF(D3>0,E3*F3,"A1+B1")+Sheet1!G3+SUM(B:D)+SUM(3:5)+#REF!',
    );
    expect(shiftA1("'My ''Sheet'''!A1 + Table1[Col1] + 1.5e-3 + 2:5", 3, 2)).toBe(
      "'My ''Sheet'''!C4 + Table1[Col1] + 1.5e-3 + 5:8",
    );
    expect(shiftA1("A1", -1, 0)).toBe("#REF!");
    expect(shiftA1("A1", 0, -1)).toBe("#REF!");
    expect(shiftA1("A:B", 0, -1)).toBe("#REF!:A");
    expect(shiftA1("1:2", -1, 0)).toBe("#REF!");
    expect(shiftA1("1+2", 5, 5)).toBe("1+2");
    expect(shiftA1("A1", 0, 0)).toBe("A1");

    // Repeated shared-formula shifts hit compiled template cache
    const master = "IF(B2>0,ROUND((C2*$A$1-D2)/B2,2)+SUM(E2:H2),0)";
    expect(shiftA1(master, 10, 0)).toBe("IF(B12>0,ROUND((C12*$A$1-D12)/B12,2)+SUM(E12:H12),0)");
    expect(shiftA1(master, 500, 2)).toBe("IF(D502>0,ROUND((E502*$A$1-F502)/D502,2)+SUM(G502:J502),0)");

    // addFunctionPrefixes fast-path and full path
    expect(addFunctionPrefixes("SUM(A1:F1)*1.15+IF(G1>0,H1,0)")).toBe("SUM(A1:F1)*1.15+IF(G1>0,H1,0)");
    expect(addFunctionPrefixes('IFNA(XLOOKUP(A2,$G$2:$G$10,$H$2:$H$10),0)+FILTER(A:B,A:A>0)+"XLOOKUP(A1)"')).toBe(
      '_xlfn.IFNA(_xlfn.XLOOKUP(A2,$G$2:$G$10,$H$2:$H$10),0)+_xlfn._xlws.FILTER(A:B,A:A>0)+"XLOOKUP(A1)"',
    );
    expect(stripFunctionPrefixes(addFunctionPrefixes("CEILING.MATH(A1)+SORT(A1:A10)+CONCAT(A1,B1)"))).toBe(
      "CEILING.MATH(A1)+SORT(A1:A10)+CONCAT(A1,B1)",
    );
  });

  test("writeXlsx -> readXlsx round-trip preserves shared styles, formulas, rowHeights, and cellRef bounds", () => {
    const sharedStyle: CellStyle = {
      b: 1,
      fc: "#1f2937",
      bg: "#f3f4f6",
      nf: "#,##0.00",
      ha: "r",
      bd: { b: { w: 1, c: "#cccccc" } },
    };
    const plainStyle: CellStyle = { ha: "l" };
    const wb: WorkbookData = {
      sheets: [
        {
          name: "Model",
          rows: 6,
          cols: 4,
          rowHeights: { 3: 40 },
          cells: [
            { r: 0, c: 0, v: "Item", s: sharedStyle },
            { r: 0, c: 0, v: "DuplicateIgnored", s: plainStyle },
            { r: 0, c: 1, v: 100, s: sharedStyle },
            { r: 1, c: 0, v: "Row 2", s: plainStyle },
            { r: 1, c: 1, v: 200, f: "=B1*2", s: sharedStyle },
            { r: 2, c: 1, v: 300, f: "=XLOOKUP(A1,A1:A2,B1:B2)", s: sharedStyle },
            { r: 4, c: 0, v: "Footer", s: plainStyle },
          ],
        },
      ],
    };

    const bytes = writeXlsx(wb);
    const parsed = readXlsx(bytes);
    expect(parsed.sheets).toHaveLength(1);
    const s = parsed.sheets[0];
    if (!s) throw new Error("missing parsed sheet");
    expect(s.cells.find((c) => c.r === 0 && c.c === 0)?.v).toBe("Item");
    expect(s.cells.find((c) => c.r === 1 && c.c === 1)?.f).toBe("B1*2");
    expect(s.cells.find((c) => c.r === 2 && c.c === 1)?.f).toBe("XLOOKUP(A1,A1:A2,B1:B2)");
    expect(s.cells.find((c) => c.r === 1 && c.c === 1)?.s).toEqual(sharedStyle);
    expect(s.rowHeights?.[3]).toBe(40);
  });

  test("chartNumber formats compact and small numbers identically with cached Intl.NumberFormat", () => {
    expect(chartNumber(12_345, "R$")).toBe("R$12.3K");
    expect(chartNumber(5_400_000, "%")).toBe("5.4M%");
    expect(chartNumber(42.567)).toBe("42.57");
    expect(chartNumber(-9_999, "$")).toBe("$-10K");
    expect(chartNumber(100, "ms")).toBe("100 ms");
  });
});

describe("dashboards suggestions ReDoS, access CTE + Set, and agent-import ReDoS", () => {
  test("parseWidgetSuggestions strips fences and handles 80k interior spaces in linear time", () => {
    const fenced =
      '```json\n{"suggestions":[{"title":"Sales","prompt":"Track daily sales","kind":"kpi","alert":"drops 20%"}]}\n```';
    expect(parseWidgetSuggestions(fenced)).toEqual([
      { title: "Sales", prompt: "Track daily sales", kind: "kpi", alert: "drops 20%" },
    ]);
    expect(parseWidgetSuggestions("```")).toEqual([]);
    expect(parseWidgetSuggestions("```json   ```")).toEqual([]);

    const bad = `a${" ".repeat(80_000)}b`;
    const t0 = performance.now();
    expect(parseWidgetSuggestions(bad)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("audienceMembers CTE and countViewers Set match dashboardViewerCount across all audience kinds", async () => {
    f = await setup();
    const adminRole = await createRole(f.db, f.owner.id, f.org.id, {
      name: "Admin Role",
      permissions: ["administrator"],
    });
    const salesRole = await createRole(f.db, f.owner.id, f.org.id, {
      name: "Sales",
      permissions: ["post"],
    });
    const uAdmin = await addMember(f.db, f.org.id, "member", "admin-member");
    const uSales = await addMember(f.db, f.org.id, "member", "sales-member");
    const uPlain = await addMember(f.db, f.org.id, "member", "plain-member");
    const uBlocked = await addMember(f.db, f.org.id, "member", "blocked-member");
    await f.db.insert(schema.organizationMemberRoles).values([
      { orgId: f.org.id, userId: uAdmin.id, roleId: adminRole.id },
      { orgId: f.org.id, userId: uSales.id, roleId: salesRole.id },
    ]);
    await f.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, uBlocked.id));

    const fix = f;
    let members!: Awaited<ReturnType<typeof audienceMembers>>;
    const stmts = await statementsDuring(async () => {
      members = await audienceMembers(fix.db, fix.org.id);
    });
    expect(stmts).toHaveLength(1);
    expect(members.map((m) => m.userId).sort()).toEqual([fix.owner.id, uAdmin.id, uPlain.id, uSales.id].sort());
    expect(members.find((m) => m.userId === fix.owner.id)?.admin).toBe(true);
    expect(members.find((m) => m.userId === uAdmin.id)?.admin).toBe(true);
    expect(members.find((m) => m.userId === uSales.id)?.admin).toBe(false);
    expect(members.find((m) => m.userId === uPlain.id)?.admin).toBe(false);

    const roleBoardNoRoles = {
      orgId: fix.org.id,
      kind: "board" as const,
      audience: "roles" as const,
      audienceRoleIds: [] as string[],
      ownerUserId: uPlain.id,
    };
    const boards = [
      {
        orgId: fix.org.id,
        kind: "board" as const,
        audience: "workspace" as const,
        audienceRoleIds: [] as string[],
        ownerUserId: uPlain.id,
      },
      {
        orgId: fix.org.id,
        kind: "board" as const,
        audience: "roles" as const,
        audienceRoleIds: [salesRole.id],
        ownerUserId: uPlain.id,
      },
      roleBoardNoRoles,
      {
        orgId: fix.org.id,
        kind: "board" as const,
        audience: "private" as const,
        audienceRoleIds: [] as string[],
        ownerUserId: uPlain.id,
      },
      {
        orgId: fix.org.id,
        kind: "home" as const,
        audience: "workspace" as const,
        audienceRoleIds: [] as string[],
        ownerUserId: uPlain.id,
      },
    ];
    for (const b of boards) {
      expect(countViewers(b, members)).toBe(await dashboardViewerCount(fix.db, b));
    }

    // Also verify `everyone` role holding `administrator` marks all active members as admin
    const allRoles = await fix.db
      .select({ id: schema.orgRoles.id, kind: schema.orgRoles.kind })
      .from(schema.orgRoles)
      .where(eq(schema.orgRoles.orgId, fix.org.id));
    const ev = allRoles.find((r) => r.kind === "everyone");
    if (!ev) throw new Error("missing everyone role");
    await fix.db
      .update(schema.orgRoles)
      .set({ permissions: ["administrator"] })
      .where(eq(schema.orgRoles.id, ev.id));
    const membersAfter = await audienceMembers(fix.db, fix.org.id);
    expect(membersAfter.every((m) => m.admin)).toBe(true);
    expect(countViewers(roleBoardNoRoles, membersAfter)).toBe(await dashboardViewerCount(fix.db, roleBoardNoRoles));
  });

  test("readGithubImport trims folder slashes in linear time without ReDoS", async () => {
    f = await setup();
    const folder = `a${"/".repeat(80_000)}b`;
    const encodedFolder = `a${"%2F".repeat(80_000)}b`;
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/git/trees/")) {
        return new Response(
          JSON.stringify({
            tree: [{ path: `${folder}/SOUL.md`, type: "blob", mode: "100644", size: 12 }],
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("# Soul\nHello", { status: 200, headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;

    const t0 = performance.now();
    const res = await readGithubImport(
      { db: f.db, fetch: fakeFetch },
      f.owner.id,
      f.org.id,
      `https://github.com/acme/team/tree/main/${encodedFolder}`,
    );
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(res.files).toEqual([{ path: "SOUL.md", text: "# Soul\nHello" }]);
  });
});
