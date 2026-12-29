import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  brandMissing,
  createApiKeyConnection,
  createBrandToolSource,
  createChannel,
  createInvitation,
  createNativeConnectorToolSource,
  DEFAULT_KNOWLEDGE,
  DEFAULT_KNOWLEDGE_HINT_MAX_CHARS,
  defaultKnowledgeBySlug,
  defaultKnowledgeHint,
  dougPicks,
  dougPicksFor,
  insertMessage,
  lostInvitations,
  matchingDefaultKnowledge,
  OFFICE_LIMITS,
  OFFICE_PART_BYTES,
  openPersonAgentDm,
  postPersonMessage,
  rightHandId,
  saveOnboarding,
  setDougTeamTexts,
  type ToolContext,
  useDougTeam,
} from "../src";
import { oauthCovers } from "../src/connectors/native/oauth-scopes";
import { tiktok } from "../src/connectors/native/tiktok";
import { conversationMeant, oneSlip } from "../src/context/find-conversation";
import { createStrategyTools } from "../src/context/strategy-tools";
import { matchesMediaDirection } from "../src/default-knowledge/media-direction";
import { TRADE_KNOWLEDGE } from "../src/default-knowledge/trades";
import { AGENT_FILES, SKILL_FILES } from "../src/doug-team/files.gen";
import { BUSINESSES } from "../src/doug-team/picks";
import { bodyOf, dougTeamTexts } from "../src/doug-team/texts";
import { fitResult } from "../src/local-apps/rpc";
import { normalizePath, OfficePackage } from "../src/office/package";
import { readBiff } from "../src/office/xls-read";
import type { Company } from "../src/people/register";
import { contactsOf, proofOf } from "../src/people/site";
import { zip } from "../src/zip";
import { addMember, type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture | undefined;
const prevTexts = dougTeamTexts();

afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
  setDougTeamTexts(prevTexts);
});

function makeBiffRecord(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint16(0, type, true);
  view.setUint16(2, payload.byteLength, true);
  out.set(payload, 4);
  return out;
}

function wrapInCfb(stream: Uint8Array): Uint8Array {
  const sectorSize = 512;
  const streamSectors = Math.max(1, Math.ceil(stream.byteLength / sectorSize));
  const dataEnd = 1 + streamSectors;
  const perFat = sectorSize / 4;
  let fatCount = Math.ceil((dataEnd + 1) / perFat);
  while (Math.ceil((dataEnd + fatCount) / perFat) > fatCount) fatCount++;
  const totalSectors = dataEnd + fatCount;
  const bytes = new Uint8Array((totalSectors + 1) * sectorSize);
  const view = new DataView(bytes.buffer);
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  view.setUint16(0x1e, 9, true);
  view.setUint16(0x20, 6, true);
  view.setUint32(0x2c, fatCount, true);
  view.setUint32(0x30, 0, true);
  view.setUint32(0x38, 0, true);
  view.setUint32(0x3c, 0xfffffffe, true);
  view.setUint32(0x44, 0xfffffffe, true);
  const fatStart = dataEnd;
  for (let i = 0; i < fatCount; i++) view.setUint32(0x4c + i * 4, fatStart + i, true);
  const setFat = (sector: number, val: number) => {
    const fSec = fatStart + Math.floor(sector / perFat);
    const off = (sector % perFat) * 4;
    view.setUint32((fSec + 1) * sectorSize + off, val, true);
  };
  for (let s = 0; s < totalSectors; s++) setFat(s, 0xffffffff);
  setFat(0, 0xfffffffe);
  for (let i = 0; i < streamSectors; i++) {
    setFat(1 + i, i + 1 < streamSectors ? 2 + i : 0xfffffffe);
  }
  for (let i = 0; i < fatCount; i++) setFat(fatStart + i, 0xfffffffd);
  const writeDir = (idx: number, name: string, type: number, child: number, start: number, size: number) => {
    const at = sectorSize + idx * 128;
    for (let i = 0; i < name.length; i++) view.setUint16(at + i * 2, name.charCodeAt(i), true);
    view.setUint16(at + name.length * 2, 0, true);
    view.setUint16(at + 0x40, (name.length + 1) * 2, true);
    view.setUint8(at + 0x42, type);
    view.setUint32(at + 0x44, 0xffffffff, true);
    view.setUint32(at + 0x48, 0xffffffff, true);
    view.setUint32(at + 0x4c, child, true);
    view.setUint32(at + 0x74, start, true);
    view.setUint32(at + 0x78, size, true);
  };
  writeDir(0, "Root Entry", 5, 1, 0xfffffffe, 0);
  writeDir(1, "Workbook", 2, 0xffffffff, 1, stream.byteLength);
  bytes.set(stream, 2 * sectorSize);
  return bytes;
}

describe("office limits, package, and xls-read optimizations", () => {
  test("OFFICE_LIMITS.unpackedBytes stays in sync with OFFICE_PART_BYTES", () => {
    expect(OFFICE_LIMITS.unpackedBytes).toBe(OFFICE_PART_BYTES);
    expect(OFFICE_LIMITS.unpackedBytes).toBe(40_000_000);
  });

  test("normalizePath fast path matches fallback across clean, dirty, and escaping paths", () => {
    expect(normalizePath("")).toBe("");
    expect(normalizePath("xl/worksheets/sheet1.xml")).toBe("xl/worksheets/sheet1.xml");
    expect(normalizePath("_rels/.rels")).toBe("_rels/.rels");
    expect(normalizePath("/xl/workbook.xml")).toBe("xl/workbook.xml");
    expect(normalizePath("xl/worksheets/../styles.xml")).toBe("xl/styles.xml");
    expect(normalizePath("a\\b\\./c/")).toBe("a/b/c");
    expect(normalizePath("a//b")).toBe("a/b");
    expect(normalizePath("../escape.xml")).toBeNull();
    expect(normalizePath("a/../../escape.xml")).toBeNull();
  });

  test("OfficePackage.text decodes UTF-8, UTF-16LE, and UTF-16BE repeatedly with hoisted decoders", () => {
    const utf8 = new TextEncoder().encode("<root>olá</root>");
    const le = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x58, 0x00, 0x59]);
    const archive = zip([
      ["utf8.xml", utf8],
      ["le.xml", le],
      ["be.xml", be],
    ]);
    const pkg = OfficePackage.open(archive);
    expect(pkg.text("utf8.xml")).toBe("<root>olá</root>");
    expect(pkg.text("le.xml")).toBe("AB");
    expect(pkg.text("be.xml")).toBe("XY");
    expect(pkg.text("utf8.xml")).toBe("<root>olá</root>");
  });

  test("readBiff fast path preserves RK, MULRK, NUMBER, LABELSST, BLANK, MULBLANK, FORMULA+STRING, and date1904", () => {
    const chunks: Uint8Array[] = [];
    const push = (type: number, data: Uint8Array) => chunks.push(makeBiffRecord(type, data));

    const bofG = new Uint8Array(16);
    new DataView(bofG.buffer).setUint16(0, 0x0600, true);
    new DataView(bofG.buffer).setUint16(2, 0x0005, true);
    push(0x0809, bofG);

    // Default XF 0 (alcV=bottom=2 -> no style), styled XF 1 (wrap=1, format=14 date)
    const xf0 = new Uint8Array(20);
    xf0[6] = 0x20;
    push(0x00e0, xf0);
    const xf1 = new Uint8Array(20);
    new DataView(xf1.buffer).setUint16(2, 14, true);
    xf1[6] = 0x28;
    push(0x00e0, xf1);

    // Date1904 enabled
    const dm = new Uint8Array(2);
    new DataView(dm.buffer).setUint16(0, 1, true);
    push(0x0022, dm);

    // SST with 2 strings (Latin-1 including accented char + UTF-16LE)
    const s0 = "Café";
    const s1 = "Δx";
    const sst = new Uint8Array(8 + 3 + s0.length + 3 + s1.length * 2);
    const sstView = new DataView(sst.buffer);
    sstView.setUint32(0, 2, true);
    sstView.setUint32(4, 2, true);
    sstView.setUint16(8, s0.length, true);
    sst[10] = 0;
    for (let i = 0; i < s0.length; i++) sst[11 + i] = s0.charCodeAt(i);
    const s1Off = 11 + s0.length;
    sstView.setUint16(s1Off, s1.length, true);
    sst[s1Off + 2] = 1;
    for (let i = 0; i < s1.length; i++) sstView.setUint16(s1Off + 3 + i * 2, s1.charCodeAt(i), true);
    push(0x00fc, sst);

    const bsName = "Sheet1";
    const bs = new Uint8Array(8 + bsName.length);
    bs[6] = bsName.length;
    bs[7] = 0;
    for (let i = 0; i < bsName.length; i++) bs[8 + i] = bsName.charCodeAt(i);
    const bsIdx = chunks.length;
    push(0x0085, bs);
    push(0x000a, new Uint8Array(0));

    const sheetOffset = chunks.reduce((a, b) => a + b.byteLength, 0);
    const bsChunk = chunks[bsIdx];
    if (!bsChunk) throw new Error("missing boundsheet");
    new DataView(bsChunk.buffer).setUint32(4, sheetOffset, true);

    const bofW = new Uint8Array(16);
    new DataView(bofW.buffer).setUint16(0, 0x0600, true);
    new DataView(bofW.buffer).setUint16(2, 0x0010, true);
    push(0x0809, bofW);

    // LABELSST (0,0) -> "Café"
    const lbl0 = new Uint8Array(10);
    new DataView(lbl0.buffer).setUint32(6, 0, true);
    push(0x00fd, lbl0);

    // LABELSST (0,1) -> "Δx"
    const lbl1 = new Uint8Array(10);
    new DataView(lbl1.buffer).setUint16(2, 1, true);
    new DataView(lbl1.buffer).setUint32(6, 1, true);
    push(0x00fd, lbl1);

    // RK int (1,0) -> 42 (42 << 2 | 2), RK float/100 (1,1) -> 12.34
    const rk0 = new Uint8Array(10);
    const rk0v = new DataView(rk0.buffer);
    rk0v.setUint16(0, 1, true);
    rk0v.setUint32(6, (42 << 2) | 0x02, true);
    push(0x027e, rk0);

    // MULRK row 1 cols 1..2: float RK (100.0 / 100 = 1.0) and int RK with date1904 style (xf=1, v=10 -> 1472)
    const mulrk = new Uint8Array(4 + 6 * 2 + 2);
    const mv = new DataView(mulrk.buffer);
    mv.setUint16(0, 1, true);
    mv.setUint16(2, 1, true);
    mv.setUint16(4, 0, true);
    mv.setUint32(6, 0x40590000 | 0x01, true); // 100.0 / 100 = 1
    mv.setUint16(10, 1, true);
    mv.setUint32(12, (10 << 2) | 0x02, true); // 10 + 1462 = 1472
    mv.setUint16(16, 2, true);
    push(0x00bd, mulrk);

    // NUMBER (2,0) = 3.5, and NUMBER NaN (2,1) skipped when unstyled
    const num0 = new Uint8Array(14);
    const n0v = new DataView(num0.buffer);
    n0v.setUint16(0, 2, true);
    n0v.setFloat64(6, 3.5, true);
    push(0x0203, num0);

    const numNaN = new Uint8Array(14);
    const n1v = new DataView(numNaN.buffer);
    n1v.setUint16(0, 2, true);
    n1v.setUint16(2, 1, true);
    n1v.setFloat64(6, Number.NaN, true);
    push(0x0203, numNaN);

    // BLANK unstyled (3,0) skipped; BLANK styled (3,1) kept; MULBLANK (3,2..3) unstyled + styled
    const b0 = new Uint8Array(6);
    new DataView(b0.buffer).setUint16(0, 3, true);
    push(0x0201, b0);
    const b1 = new Uint8Array(6);
    new DataView(b1.buffer).setUint16(0, 3, true);
    new DataView(b1.buffer).setUint16(2, 1, true);
    new DataView(b1.buffer).setUint16(4, 1, true);
    push(0x0201, b1);

    const mb = new Uint8Array(4 + 4 + 2);
    const mbv = new DataView(mb.buffer);
    mbv.setUint16(0, 3, true);
    mbv.setUint16(2, 2, true);
    mbv.setUint16(4, 0, true);
    mbv.setUint16(6, 1, true);
    mbv.setUint16(8, 3, true);
    push(0x00be, mb);

    // FORMULA numeric cached result (4,0) = 9.25 (unparsed formula token -> keeps cached value)
    const fm = new Uint8Array(22);
    const fmv = new DataView(fm.buffer);
    fmv.setUint16(0, 4, true);
    fmv.setFloat64(6, 9.25, true);
    fmv.setUint16(20, 0, true);
    push(0x0006, fm);

    // FORMULA string cached result (4,1) + following STRING "done"
    const fmStr = new Uint8Array(22);
    const fsv = new DataView(fmStr.buffer);
    fsv.setUint16(0, 4, true);
    fsv.setUint16(2, 1, true);
    fmStr[6] = 0;
    fmStr[12] = 0xff;
    fmStr[13] = 0xff;
    push(0x0006, fmStr);

    const strRec = new Uint8Array(3 + 4);
    new DataView(strRec.buffer).setUint16(0, 4, true);
    strRec[2] = 0;
    strRec.set([100, 111, 110, 101], 3); // "done"
    push(0x0207, strRec);

    push(0x000a, new Uint8Array(0));

    const total = chunks.reduce((a, b) => a + b.byteLength, 0);
    const stream = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      stream.set(c, pos);
      pos += c.byteLength;
    }

    const wb = readBiff(wrapInCfb(stream));
    const sheet = wb.sheets[0];
    expect(sheet?.name).toBe("Sheet1");
    const byCoord = new Map(sheet?.cells.map((c) => [`${c.r},${c.c}`, c]));
    expect(byCoord.get("0,0")?.v).toBe("Café");
    expect(byCoord.get("0,1")?.v).toBe("Δx");
    expect(byCoord.get("1,0")?.v).toBe(42);
    expect(byCoord.get("1,1")?.v).toBe(1);
    expect(byCoord.get("1,2")?.v).toBe(1472);
    expect(byCoord.get("2,0")?.v).toBe(3.5);
    expect(byCoord.has("2,1")).toBe(false);
    expect(byCoord.has("3,0")).toBe(false);
    expect(byCoord.get("3,1")?.s).toBeDefined();
    expect(byCoord.has("3,2")).toBe(false);
    expect(byCoord.get("3,3")?.s).toBeDefined();
    expect(byCoord.get("4,0")?.v).toBe(9.25);
    expect(byCoord.get("4,1")?.v).toBe("done");
  });
});

describe("connectors, people, rpc, default-knowledge, and doug-team optimizations", () => {
  test("tiktok upload_draft sends zero-copy subarray sharing file.bytes buffer", async () => {
    const fileBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    let uploadedBody: unknown = null;
    const http = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/video/init/")) {
        return Response.json({
          data: { publish_id: "pub_1", upload_url: "https://upload.example.test/video" },
          error: { code: "ok" },
        });
      }
      uploadedBody = init?.body;
      return new Response(null, { status: 201 });
    }) as typeof fetch;

    const uploadTool = tiktok.tools.upload_draft;
    if (!uploadTool) throw new Error("missing upload_draft");
    const out = await uploadTool.run(
      { file: "vid-1", caption: "Demo" },
      {
        secret: { accessToken: "tok" },
        connection: {
          id: "00000000-0000-0000-0000-000000000001",
          orgId: "00000000-0000-0000-0000-000000000002",
          label: "TikTok",
          accountLabel: "@creator",
          accountId: "u1",
          oauthScopes: null,
        },
        http,
        db: {} as never,
        ctx: {} as never,
        file: async () => ({ name: "clip.mp4", contentType: "video/mp4", bytes: fileBytes, version: 1 }),
      },
    );
    expect(out.isError).toBeFalsy();
    expect(uploadedBody).toBeInstanceOf(Uint8Array);
    const sent = uploadedBody as Uint8Array;
    expect(sent.buffer).toBe(fileBytes.buffer);
    expect([...sent]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("oauthCovers bounded cache preserves exact results past 64 distinct scope sets", () => {
    for (let i = 0; i < 80; i++) {
      const conn = { oauthScopes: `scope.read.${i}, scope.write.${i} extra.${i}` };
      expect(oauthCovers(conn, [`scope.write.${i}`])).toBe(true);
      expect(oauthCovers(conn, [`scope.write.${i}`])).toBe(true);
      expect(oauthCovers(conn, [`missing.${i}`])).toBe(false);
    }
    expect(oauthCovers({ oauthScopes: null }, ["anything"])).toBe(true);
    expect(oauthCovers({ oauthScopes: "" }, [])).toBe(true);
    expect(oauthCovers({ oauthScopes: "" }, ["a"])).toBe(false);
  });

  test("people/site proofOf and contactsOf preserve exact extraction and edge cases", () => {
    const company: Company = {
      cnpj: "11222333000181",
      name: "Padaria Exemplo Sul",
      legalName: "Padaria Exemplo Sul Ltda",
      active: true,
      status: "ATIVA",
      opened: "2020-01",
      activity: "Padaria",
      activityCode: 4721102,
      size: "ME",
      kind: "LTDA",
      capital: 10000,
      address: "Rua das Palmeiras Ficticias, 250",
      district: "Centro",
      city: "Florianopolis",
      uf: "SC",
      phones: ["4833001122"],
      email: null,
      domain: "padariaexemplo.test",
      owners: [],
      soleTrader: false,
    };
    const noMatchCompany: Company = { ...company, phones: [], address: null, domain: "" };
    expect(proofOf({ host: "other.test", html: "<p>hello</p>", text: "hello" }, noMatchCompany)).toBeNull();
    expect(proofOf({ host: "other.test", html: "", text: "CNPJ 11.222.333/0001-81" }, company)).toBe("cnpj");
    expect(proofOf({ host: "other.test", html: '<a href="tel:4833001122">', text: "fone" }, company)).toBe("phone");
    expect(proofOf({ host: "other.test", html: "", text: "Rua das Palmeiras Ficticias, 250 - Centro" }, company)).toBe(
      "address",
    );
    expect(proofOf({ host: "www.padariaexemplo.test", html: "", text: "Atendendo Florianopolis" }, company)).toBe(
      "mailbox",
    );

    const html = [
      '<a href="#top">Top</a>',
      '<a href="mailto:vendas@padariaexemplo.test?subject=Oi">Mail</a>',
      '<a href="mailto:noreply@padariaexemplo.test">Skip</a>',
      '<a href="tel:+554833001122">Tel</a>',
      '<a href="https://WA.ME/5548999990000">WA</a>',
      '<a href="https://instagram.com/padariaexemplo">IG</a>',
      '<a href="https://instagram.com/reel/12345">Skip IG</a>',
      '<a href="/institucional/contato">Deep Contact</a>',
      '<a href="/contato#form">Shallow Contact</a>',
      '<a href="/a/b/equipe">Deep Team</a>',
      '<a href="/quem-somos">Shallow Team</a>',
    ].join("\n");
    const contacts = contactsOf({
      url: "https://padariaexemplo.test/",
      html,
      text: "Contato: atendimento@padariaexemplo.test",
    });
    expect(contacts.emails).toEqual(["vendas@padariaexemplo.test", "atendimento@padariaexemplo.test"]);
    expect(contacts.whatsapp).toEqual(["+55 (48) 99999-0000"]);
    expect(contacts.phones).toEqual(["(48) 3300-1122"]);
    expect(contacts.social).toEqual(["https://www.instagram.com/padariaexemplo"]);
    expect(contacts.pages).toEqual({
      contact: "https://padariaexemplo.test/contato",
      team: "https://padariaexemplo.test/quem-somos",
    });

    // Non-root page with anchor resolves to itself if it matches contact/team
    const onContact = contactsOf({
      url: "https://padariaexemplo.test/contato",
      html: '<a href="#form">Form</a>',
      text: "",
    });
    expect(onContact.pages.contact).toBe("https://padariaexemplo.test/contato");
  });

  test("local-apps fitResult incremental UTF-8 counter matches exact maxBytes cap", () => {
    const items = Array.from({ length: 400 }, (_, i) => (i % 9 === 0 ? undefined : { id: i, label: `ação-${i}` }));
    const maxBytes = 2048;
    const out = fitResult(items, [], maxBytes) as { items: unknown[]; truncated: true; total: number };
    expect(out.truncated).toBe(true);
    expect(out.total).toBe(400);
    expect(out.items.length).toBeGreaterThan(0);
    const keptBytes = Buffer.byteLength(JSON.stringify({ items: out.items, truncated: true }), "utf8");
    expect(keptBytes).toBeLessThanOrEqual(maxBytes);
    const nextBytes = Buffer.byteLength(
      JSON.stringify({ items: [...out.items, items[out.items.length]], truncated: true }),
      "utf8",
    );
    expect(nextBytes).toBeGreaterThan(maxBytes);

    // Tiny budget smaller than wrapper overhead yields empty items array cleanly.
    const tiny = fitResult(items, [], 10) as { items: unknown[]; truncated: true; total: number };
    expect(tiny).toEqual({ items: [], truncated: true, total: 400 });
  });

  test("default-knowledge lookup, hint, trades, and media-direction preserve exact matching semantics", () => {
    for (const k of DEFAULT_KNOWLEDGE) {
      expect(defaultKnowledgeBySlug(k.slug)).toBe(k);
      expect(defaultKnowledgeBySlug(` ${k.slug.toUpperCase()} `)).toBe(k);
      expect(defaultKnowledgeBySlug(`skills/${k.slug}/SKILL.md`)).toBe(k);
    }
    expect(defaultKnowledgeBySlug("")).toBeNull();
    expect(defaultKnowledgeBySlug("workspace-custom-skill")).toBeNull();
    expect(defaultKnowledgeHint().length).toBeGreaterThan(0);
    expect(defaultKnowledgeHint().length).toBeLessThanOrEqual(DEFAULT_KNOWLEDGE_HINT_MAX_CHARS);

    // Trade matching across accents, uppercase, code-talk lines, and alternating text/standing
    const slugs = (text: string, standing = "") => matchingDefaultKnowledge(text, standing).map((k) => k.slug);
    expect(slugs("Atendimento da CLÍNICA odontológica")).toContain("oficio-saude");
    expect(slugs("Comprei um APÊ novo")).toContain("oficio-imobiliaria");
    expect(slugs("papê não é casa")).not.toContain("oficio-imobiliaria");
    expect(slugs("corrija o frete em src/shipping.ts\nrode `bun test`")).toEqual([]);
    expect(slugs("corrija em src/shipping.ts\nPolítica de devolução e reembolso")).toContain("oficio-loja");
    expect(slugs("mensagem comum", "Consultoria e proposta comercial")).toContain("oficio-servicos");
    expect(slugs("Reclamação no Reclame Aqui")).toContain("oficio-atendimento");
    expect(slugs("Lançamento do meu curso na Hotmart")).toContain("oficio-infoproduto");
    expect(TRADE_KNOWLEDGE).toHaveLength(6);

    // Media direction pre-check parity
    expect(matchesMediaDirection("Quero um vídeo promocional vertical de 15s")).toBe(true);
    expect(matchesMediaDirection("Faça um comercial novo pra mim")).toBe(true);
    expect(matchesMediaDirection("packshot com luz lateral")).toBe(true);
    expect(matchesMediaDirection("docker imagem iso de disco")).toBe(false);
    expect(matchesMediaDirection("linha 1 comum\nlinha 2 comum\ncria uma foto do produto")).toBe(true);
    expect(matchesMediaDirection("linha 1 comum\nlinha 2 comum")).toBe(false);
  });

  test("doug-team texts bodyOf and dougPicks match exact behavior", () => {
    const cases: [string, string][] = [
      ["---\nname: a\n---\nHello world\n", "Hello world"],
      ["---\r\nname: a\r\n---\r\nHello CRLF\r\n", "Hello CRLF"],
      ["---\rname: a\r---\rHello CR", "Hello CR"],
      ["No frontmatter\r\nLine 2  ", "No frontmatter\r\nLine 2"],
      ["---\n---\nNot closed properly", "---\n---\nNot closed properly"],
      ["---\nno closing\nbody", "---\nno closing\nbody"],
      ["---\na: 1\n---", ""],
      ["---\na: 1\n---extra\nbody", "extra\nbody"],
    ];
    for (const [input, expected] of cases) expect(bodyOf(input)).toBe(expected);

    const agents: Record<string, string> = {};
    for (const k of Object.keys(AGENT_FILES)) agents[k] = `Body ${k}`;
    const skills: Record<string, string> = {};
    for (const k of Object.keys(SKILL_FILES)) skills[k] = `Skill ${k}`;
    setDougTeamTexts({ agents, skills });

    const allPicks = dougPicks();
    for (const b of BUSINESSES) {
      expect(allPicks[b]).toEqual(dougPicksFor(b));
    }
    const beforeLen = allPicks.agency.length;
    allPicks.agency.push("mutated");
    expect(dougPicks().agency).toHaveLength(beforeLen);
  });
});

describe("database-backed query and short-circuit optimizations", () => {
  test("brand-tool skips runPerson/mayWriteBrand on non-Doug and already-branded workspaces", async () => {
    f = await setup({ rightHand: true });
    const doug = (await rightHandId(f.db, f.org.id)) as string;
    const source = createBrandToolSource({ pubsub: f.pubsub });
    const fakeCtx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: doug,
      runId: "00000000-0000-0000-0000-000000000099",
      channelId: f.general.id,
      threadRootId: "00000000-0000-0000-0000-000000000099",
      triggerMessageId: "00000000-0000-0000-0000-000000000099",
    };
    // Non-Doug workspace -> brandMissing returns false from orgSettings cache without runPerson.
    expect(await source.tools(fakeCtx)).toEqual([]);

    await f.db.update(schema.organizations).set({ onboardedAt: null }).where(eq(schema.organizations.id, f.org.id));
    await useDougTeam({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { handles: ["doug", "rosa"] });
    await saveOnboarding(f.db, f.owner.id, f.org.id, { finished: true });
    expect(await brandMissing(f.db, f.org.id)).toBe(true);

    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, doug);
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "Oi" });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    if (!run) throw new Error("missing run");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: doug,
      runId: run.id,
      channelId: dm.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
    };
    const [tool] = await source.tools(ctx);
    expect(tool?.name).toBe("save_brand");
    await tool?.execute({ company: "Padaria Exemplo", tones: ["direto"] }, ctx);
    expect(await source.tools(ctx)).toEqual([]);
  });

  test("email/delivery lostInvitations uses direct lower-cased email lookup cleanly", async () => {
    f = await setup();
    const inv = await createInvitation(f.db, f.owner.id, f.org.id, {
      email: "Invite.Target@Example.Test",
      role: "member",
    });
    const dedupeKey = `email:invite:${inv.invitation.id}:${inv.invitation.expiresAt.getTime()}`;
    await f.db.insert(schema.outbox).values({
      orgId: f.org.id,
      kind: "email.send",
      dedupeKey,
      payload: {},
      status: "failed",
      lastError: "550 bounce",
    });
    expect(await lostInvitations(f.db, f.org.id, ["INVITE.TARGET@EXAMPLE.TEST"])).toEqual([
      { email: "invite.target@example.test", state: "failed" },
    ]);
    expect(await lostInvitations(f.db, f.org.id, ["other@example.test"])).toEqual([]);
    expect(await lostInvitations(f.db, f.org.id, [])).toEqual([]);
  });

  test("context/find-conversation pushes readable channel filter to SQL and handles empty readable set", async () => {
    f = await setup();
    const visible = await createChannel(f.db, f.owner.id, f.org.id, { name: "lancamento-produto" });
    const hidden = await createChannel(f.db, f.owner.id, f.org.id, { name: "secreto-diretoria" });
    const member = await addMember(f.db, f.org.id, "member", "clara");
    const dm = await openPersonAgentDm(f.db, f.org.id, member.id, f.agent.id);
    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "oi",
    });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: "00000000-0000-0000-0000-000000000001",
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
    };

    expect(await conversationMeant(ctx, "general", { channels: [], reader: null })).toMatchObject({ isError: true });
    expect(await conversationMeant(ctx, "Lançamento Produto", { channels: [visible.id], reader: null })).toEqual({
      channelId: visible.id,
      threadId: null,
    });
    expect(await conversationMeant(ctx, "secreto-diretoria", { channels: [visible.id], reader: null })).toMatchObject({
      isError: true,
    });
    expect(await conversationMeant(ctx, "@clara", { channels: [dm.id], reader: null })).toEqual({
      channelId: dm.id,
      threadId: null,
    });
    expect(oneSlip("lancamento-produto", "lancamento-prodto")).toBe(true);
    void hidden;
  });

  test("context/strategy-tools breaks out of vouchedText loop on first unvouched line", async () => {
    f = await setup({ contextTools: true });
    // Prior agent message reading outside content marks this conversation's run as outside.
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
      body: "The page says budgets moved.",
      meta: { readOutside: true },
    });
    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Aplica o plano que lemos.",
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
    if (!run) throw new Error("missing run");

    let calls = 0;
    const tools = createStrategyTools(f.context, {
      async vouchedText() {
        calls++;
        return "neither";
      },
    });
    const setStrategy = tools.find((t) => t.name === "set_strategy");
    if (!setStrategy) throw new Error("missing set_strategy");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
    };
    const res = await setStrategy.execute(
      {
        about: "Cliente Exemplo",
        headline: "Focar em busca organica no trimestre",
        parts: [
          { label: "Verba", value: "R$ 5 mil por mes" },
          { label: "Canal", value: "Blog e YouTube" },
          { label: "Meta", value: "30 leads qualificados" },
          { label: "Prazo", value: "90 dias" },
        ],
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(calls).toBe(1);
  });

  test("telegram list_chats recursive skip-scan matches exact titles, admin flags, ordering, and kicked filtering", async () => {
    const token = "123456:fake-telegram-token";
    const http = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 9001, is_bot: true, first_name: "Bot", username: "demo_bot" } });
      }
      return Response.json({ ok: true, result: true });
    }) as typeof fetch;
    const deps = () => ({
      db: f?.db as NonNullable<Fixture>["db"],
      keyWrappers: [f?.keyWrapper as NonNullable<Fixture>["keyWrapper"]],
      publicUrl: "https://chat.example.test",
      http,
      resolveHost: async () => ["93.184.216.34"],
    });
    f = await setup({
      toolSources: [{ name: "native", tools: (ctx) => createNativeConnectorToolSource(deps()).tools(ctx) }],
    });
    const ctx = await runContext(f);
    const conn = await createApiKeyConnection(deps(), f.owner.id, f.org.id, { connector: "telegram", apiKey: token });

    // Empty table case
    const emptyRes = await f.tools?.invoke(ctx, { toolUseId: "tu_0", name: "telegram_list_chats", input: {} });
    expect(emptyRes?.type === "result" && emptyRes.output.content).toContain("has heard from no chat yet");

    const base = Date.now() - 60_000;
    await f.db.insert(schema.telegramUpdates).values([
      // Chat A: has title on earlier update, null title on newest update, and is administrator
      {
        orgId: f.org.id,
        connectionId: conn.id,
        updateId: 1,
        chatId: "-1001",
        chatType: "group",
        chatTitle: "Equipe A",
        kind: "message",
        status: null,
        receivedAt: new Date(base + 1000),
      },
      {
        orgId: f.org.id,
        connectionId: conn.id,
        updateId: 2,
        chatId: "-1001",
        chatType: "supergroup",
        chatTitle: null,
        kind: "member",
        status: "administrator",
        receivedAt: new Date(base + 5000),
      },
      // Chat B: kicked later -> excluded
      {
        orgId: f.org.id,
        connectionId: conn.id,
        updateId: 3,
        chatId: "-1002",
        chatType: "supergroup",
        chatTitle: "Removido",
        kind: "message",
        status: null,
        receivedAt: new Date(base + 2000),
      },
      {
        orgId: f.org.id,
        connectionId: conn.id,
        updateId: 4,
        chatId: "-1002",
        chatType: "supergroup",
        chatTitle: "Removido",
        kind: "member",
        status: "kicked",
        receivedAt: new Date(base + 6000),
      },
      // Chat C: kicked first, then re-added as member -> included, admin=false, newest overall
      {
        orgId: f.org.id,
        connectionId: conn.id,
        updateId: 5,
        chatId: "-1003",
        chatType: "supergroup",
        chatTitle: "Voltou",
        kind: "member",
        status: "kicked",
        receivedAt: new Date(base + 3000),
      },
      {
        orgId: f.org.id,
        connectionId: conn.id,
        updateId: 6,
        chatId: "-1003",
        chatType: "supergroup",
        chatTitle: "Voltou v2",
        kind: "member",
        status: "member",
        receivedAt: new Date(base + 8000),
      },
    ]);

    const res = await f.tools?.invoke(ctx, { toolUseId: "tu_1", name: "telegram_list_chats", input: {} });
    expect(res?.type).toBe("result");
    const content = res?.type === "result" ? res.output.content : "";
    expect(content).toContain(
      JSON.stringify([
        { chat_id: "-1003", type: "supergroup", title: "Voltou v2", admin: false },
        { chat_id: "-1001", type: "supergroup", title: "Equipe A", admin: true },
      ]),
    );
  });
});
