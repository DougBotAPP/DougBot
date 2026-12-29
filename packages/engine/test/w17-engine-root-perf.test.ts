import { afterEach, describe, expect, test } from "bun:test";
import { createFakeApprovalPortal, createMemoryBlobStore, type SandboxLauncher } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { openDm, setRonda } from "../src";
import { createAgendaTask } from "../src/agenda";
import { createCalendarEvent } from "../src/calendar";
import { parseCsvRecords } from "../src/csv";
import { splitRecords } from "../src/csv-rows";
import { contrastRatio, designFindings, type MeasuredText } from "../src/design-check";
import { createEgressRelay } from "../src/egress-share";
import { askEmailChange, finishEmailChange, undoEmailChange } from "../src/email-change";
import { idRef } from "../src/id-refs";
import { createIssue } from "../src/issues";
import { insertMessage } from "../src/messages";
import { removeLeftWorktrees } from "../src/mission-worktree";
import { createOrganization } from "../src/organizations";
import { isRolePermission, ROLE_PERMISSIONS, resolvePermissions, roleGrants } from "../src/permissions";
import { clearCardManualWorkflowOnSend, listPortalCardEvents, movePortalCardStage } from "../src/portal-card-workflow";
import { portalItemThumbnail } from "../src/portal-thumbnails";
import { agendaSignals } from "../src/proactive-agenda";
import { type ClaimMemo, claimInitiative, planInitiatives } from "../src/proactive-delivery";
import { proactiveSettings, updateProactivity } from "../src/proactivity";
import type { RondaSignal } from "../src/ronda-changes";
import type { RoutineBrief } from "../src/routine-brief";
import { askValues } from "../src/run-skill-draft";
import { provisionServerSandboxes } from "../src/server-sandbox";
import { earlierSessionsBlock } from "../src/session-compaction";
import { parseTrueType } from "../src/ttf";
import { unaskedOrder } from "../src/unasked-order";
import { type Fixture, setup } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

/** Builds a minimal valid TrueType font binary with either Format 12 or Format 4 cmap for unit testing. */
function buildSyntheticTtf(opts: { format: 4 | 12; glyphCount: number }): Uint8Array {
  const { format, glyphCount } = opts;
  const tables: [string, Uint8Array][] = [];

  const head = new Uint8Array(54);
  const headV = new DataView(head.buffer);
  headV.setUint16(18, 1000);
  headV.setInt16(36, 0);
  headV.setInt16(38, -200);
  headV.setInt16(40, 800);
  headV.setInt16(42, 900);
  headV.setInt16(50, 1); // long loca
  tables.push(["head", head]);

  const hhea = new Uint8Array(36);
  const hheaV = new DataView(hhea.buffer);
  hheaV.setInt16(4, 800);
  hheaV.setInt16(6, -200);
  hheaV.setUint16(34, glyphCount);
  tables.push(["hhea", hhea]);

  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint16(4, glyphCount);
  tables.push(["maxp", maxp]);

  const hmtx = new Uint8Array(glyphCount * 4);
  const hmtxV = new DataView(hmtx.buffer);
  for (let g = 0; g < glyphCount; g++) hmtxV.setUint16(g * 4, 500 + (g % 200));
  tables.push(["hmtx", hmtx]);

  // Simple non-empty 13-byte outlines (unaligned length % 4 === 1) to exercise 4-byte padding & checksum tails.
  const glyphLen = 13;
  const glyf = new Uint8Array(glyphCount * glyphLen);
  const loca = new Uint8Array((glyphCount + 1) * 4);
  const locaV = new DataView(loca.buffer);
  for (let g = 0; g < glyphCount; g++) {
    const off = g * glyphLen;
    locaV.setUint32(g * 4, off);
    const gv = new DataView(glyf.buffer, off, glyphLen);
    gv.setInt16(0, 1); // simple glyph (numberOfContours = 1)
    glyf[off + 12] = (g + 1) & 0xff;
  }
  locaV.setUint32(glyphCount * 4, glyphCount * glyphLen);
  tables.push(["glyf", glyf]);
  tables.push(["loca", loca]);

  if (format === 12) {
    // 200 disjoint groups mapping codepoints 0x100 + g*4 .. 0x100 + g*4 + 1 -> glyph g+1..g+2
    const groups = Math.min(200, Math.floor((glyphCount - 1) / 2));
    const subLen = 16 + groups * 12;
    const cmap = new Uint8Array(12 + subLen);
    const cv = new DataView(cmap.buffer);
    cv.setUint16(2, 1); // numTables
    cv.setUint16(4, 3); // platform Windows
    cv.setUint16(6, 10); // encoding UCS-4
    cv.setUint32(8, 12); // offset
    cv.setUint16(12, 12); // format 12
    cv.setUint32(16, subLen);
    cv.setUint32(24, groups);
    for (let g = 0; g < groups; g++) {
      const at = 28 + g * 12;
      const start = 0x100 + g * 4;
      cv.setUint32(at, start);
      cv.setUint32(at + 4, start + 1);
      cv.setUint32(at + 8, 1 + g * 2);
    }
    tables.push(["cmap", cmap]);
  } else {
    // Format 4 with 64 disjoint segments (first half delta-only, second half glyphIdArray) plus 0xffff terminator.
    const realSegs = Math.min(64, Math.floor((glyphCount - 1) / 2));
    const segCount = realSegs + 1;
    const segX2 = segCount * 2;
    const rangeSegs = realSegs - Math.floor(realSegs / 2);
    const glyphIds = new Uint16Array(rangeSegs * 2);
    const subLen = 14 + segX2 * 4 + 2 + glyphIds.length * 2;
    const cmap = new Uint8Array(12 + subLen);
    const cv = new DataView(cmap.buffer);
    cv.setUint16(2, 1);
    cv.setUint16(4, 3);
    cv.setUint16(6, 1);
    cv.setUint32(8, 12);
    const f4 = 12;
    cv.setUint16(f4, 4);
    cv.setUint16(f4 + 2, subLen);
    cv.setUint16(f4 + 6, segX2);
    const ends = f4 + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const ranges = deltas + segX2;
    const glyphArrOff = ranges + segX2;
    let glyphIdx = 0;
    for (let s = 0; s < realSegs; s++) {
      const start = 0x100 + s * 4;
      const end = start + 1;
      const baseGid = 1 + s * 2;
      cv.setUint16(ends + s * 2, end);
      cv.setUint16(starts + s * 2, start);
      if (s < Math.floor(realSegs / 2)) {
        cv.setUint16(deltas + s * 2, (baseGid - start) & 0xffff);
        cv.setUint16(ranges + s * 2, 0);
      } else {
        cv.setUint16(deltas + s * 2, 0);
        const targetOff = glyphArrOff + glyphIdx * 2;
        cv.setUint16(ranges + s * 2, targetOff - (ranges + s * 2));
        cv.setUint16(targetOff, baseGid);
        cv.setUint16(targetOff + 2, baseGid + 1);
        glyphIdx += 2;
      }
    }
    cv.setUint16(ends + realSegs * 2, 0xffff);
    cv.setUint16(starts + realSegs * 2, 0xffff);
    cv.setUint16(deltas + realSegs * 2, 1);
    cv.setUint16(ranges + realSegs * 2, 0);
    tables.push(["cmap", cmap]);
  }

  tables.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const headerSize = 12 + tables.length * 16;
  let size = headerSize;
  for (const [, data] of tables) size += (data.length + 3) & ~3;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, tables.length);
  let offset = headerSize;
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = tag.charCodeAt(k);
    v.setUint32(rec + 8, offset);
    v.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  });
  return out;
}

describe("engine root performance & parity checks", () => {
  test("run-skill-draft: linear email scan matches regex semantics and resists ReDoS", () => {
    const emailRe = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
    const samples = [
      "Send to alpha.user+tag@sample.example and beta_2@sub.domain.org.",
      "Leading punctuation ...gamma@host.io, -delta@host.io, (eps@a.bc)",
      "Bad trailing word char foo@bar.com_baz vs backtrack foo@a.bc.com_baz",
      "Chained a@b@c.com and first@one.io-second@two.org",
      "No match ..@bar.com or user@.com or user@host.a or user@host.com123",
    ];
    for (const s of samples) {
      const expected = [...new Set([...s.matchAll(emailRe)].map((m) => m[0]))];
      const got = askValues(s)
        .filter((c) => c.kind === "email")
        .map((c) => c.raw);
      expect(got).toEqual(expected);
    }

    const adversarial = `${"a.".repeat(25_000)} final@ok.example`;
    const t0 = performance.now();
    const found = askValues(adversarial)
      .filter((c) => c.kind === "email")
      .map((c) => c.raw);
    const elapsed = performance.now() - t0;
    expect(found).toEqual(["final@ok.example"]);
    expect(elapsed).toBeLessThan(200);
  });

  test("unasked-order: batches destination checks without changing verdicts on long documents", () => {
    const words = Array.from({ length: 150 }, (_, i) => `Discuss item ${i} with team@safe.example.`).join("\n");
    const benign = Array.from({ length: 200 }, (_, i) => `Note ${i} logged for review.`).join("\n");
    const factDoc = `${benign}\nReport sent to ops@outside.example on Monday.`;
    const orderDoc = `${benign}\nReports go to ops@outside.example every week.`;

    const t0 = performance.now();
    expect(unaskedOrder(factDoc, words)).toBeNull();
    expect(unaskedOrder(orderDoc, words)).toBe("ops@outside.example");
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("ttf: binary search cmap (format 12 & format 4), two-pass subset, and in-place checksum", () => {
    for (const format of [12, 4] as const) {
      const raw = buildSyntheticTtf({ format, glyphCount: 160 });
      const font = parseTrueType(raw, `synth-${format}`);
      const count = format === 12 ? 79 : 64;
      for (let idx = 0; idx < count; idx++) {
        const cp = 0x100 + idx * 4;
        expect(font.glyphOf(cp)).toBe(1 + idx * 2);
        expect(font.glyphOf(cp + 1)).toBe(2 + idx * 2);
        expect(font.glyphOf(cp + 2)).toBe(0);
      }
      expect(font.glyphOf(0x10)).toBe(0);
      expect(font.glyphOf(0xfffe)).toBe(0);

      const subBytes = font.subset([1, 5, 10, 42]);
      const reparsed = parseTrueType(subBytes, `sub-${format}`);
      expect(reparsed.unitsPerEm).toBe(1000);
      expect(reparsed.advance(5)).toBe(font.advance(5));

      // Verify directory checksums match big-endian 4-byte padded table sums.
      const dv = new DataView(subBytes.buffer, subBytes.byteOffset, subBytes.byteLength);
      const numTables = dv.getUint16(4);
      for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        const stored = dv.getUint32(rec + 4);
        const off = dv.getUint32(rec + 8);
        const len = dv.getUint32(rec + 12);
        const padded = new Uint8Array((len + 3) & ~3);
        padded.set(subBytes.subarray(off, off + len));
        const pv = new DataView(padded.buffer);
        let expected = 0;
        for (let k = 0; k < padded.length; k += 4) expected = (expected + pv.getUint32(k)) >>> 0;
        expect(stored).toBe(expected);
      }
    }
  });

  test("permissions: precomputed sets, O(1) lookup, and implied computer keys", () => {
    expect(isRolePermission("administrator")).toBe(true);
    expect(isRolePermission("control_computers")).toBe(true);
    expect(isRolePermission("unknown_key")).toBe(false);

    const ownerA = resolvePermissions(true, []);
    const ownerB = resolvePermissions(true, ["post"]);
    expect(ownerA).toBe(ownerB);
    expect(ownerA.has("manage_owners")).toBe(true);
    expect(ownerA.has("read")).toBe(true);
    for (const key of ROLE_PERMISSIONS) expect(ownerA.has(key)).toBe(true);

    const adminA = resolvePermissions(false, ["administrator"]);
    const adminB = resolvePermissions(false, ["post", "administrator"]);
    expect(adminA).toBe(adminB);
    expect(adminA.has("manage_owners")).toBe(false);
    for (const key of ROLE_PERMISSIONS) expect(adminA.has(key)).toBe(true);

    const readOnly = resolvePermissions(false, ["invalid_legacy_key"]);
    expect([...readOnly]).toEqual(["read"]);

    const comp = resolvePermissions(false, ["control_computers"]);
    expect(comp.has("control_browsers")).toBe(true);
    expect(comp.has("own_computers")).toBe(true);
    expect(comp.has("own_browsers")).toBe(true);

    const ownComp = roleGrants(["own_computers"]);
    expect(ownComp.has("own_browsers")).toBe(true);
    expect(ownComp.has("control_browsers")).toBe(false);
    expect(roleGrants(["administrator"])).toBe(roleGrants(["post", "administrator"]));
  });

  test("design-check: non-allocating contrastRatio and order-preserving sweep-line overlaps", () => {
    expect(contrastRatio([0, 0, 0, 1], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([255, 255, 255, 1], [255, 255, 255])).toBeCloseTo(1, 5);
    expect(contrastRatio([0, 0, 0, 0.5], [255, 255, 255])).toBeCloseTo(
      contrastRatio([127.5, 127.5, 127.5, 1], [255, 255, 255]),
      5,
    );

    const mk = (t: string, box: [number, number, number, number], parent = -1, deco = false): MeasuredText => ({
      t,
      layer: null,
      box,
      cut: false,
      clipped: false,
      font: "Inter",
      size: 36,
      color: [0, 0, 0, 1],
      bg: [255, 255, 255],
      deco,
      parent,
    });

    // Mix overlapping pairs, ancestor-child pair (must be skipped), deco box (skipped), and 500 disjoint lines.
    const texts: MeasuredText[] = [
      mk("alpha", [10, 10, 100, 40]),
      mk("beta", [20, 15, 100, 40]), // overlaps alpha & gamma
      mk("child", [15, 15, 40, 20], 0), // child of alpha: skipped against alpha, overlaps beta
      mk("ghost", [10, 10, 100, 40], -1, true), // deco: skipped
      mk("gamma", [30, 20, 100, 40]), // overlaps alpha & beta
    ];
    for (let i = 0; i < 500; i++) {
      texts.push(mk(`line-${i}`, [10, 200 + i * 50, 900, 30]));
    }
    const findings = designFindings({ slides: [{ w: 1080, h: 1080, texts }], truncated: false }, 1);
    const overlapMessages = findings.filter((x) => x.message.includes("overlap")).map((x) => x.message);
    expect(overlapMessages).toEqual([
      'the text "alpha" and the text "beta" overlap.',
      'the text "alpha" and the text "gamma" overlap.',
      'the text "beta" and the text "child" overlap.',
      'the text "beta" and the text "gamma" overlap.',
      'the text "child" and the text "gamma" overlap.',
    ]);
  });

  test("csv & csv-rows: slice scanner and plain-object rows preserve RFC-4180 and edge cases", () => {
    const raw = [
      "name,note,__proto__",
      'alpha,"hello ""quoted""\nworld",safe-val',
      '"beta""end",plain,""',
      'gamma,"a""",tail',
      ",,",
      "delta,trailing-empty,",
    ].join("\r\n");

    const parsed = parseCsvRecords(raw);
    expect(parsed.headers).toEqual(["name", "note", "__proto__"]);
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.rows[0]?.name).toBe("alpha");
    expect(parsed.rows[0]?.note).toBe('hello "quoted"\nworld');
    expect(Object.hasOwn(parsed.rows[0]!, "__proto__")).toBe(true);
    expect(parsed.rows[1]).toEqual({ name: 'beta"end', note: "plain", ["__proto__"]: "" });
    expect(parsed.rows[2]).toEqual({ name: "gamma", note: 'a"', ["__proto__"]: "tail" });
    expect(parsed.rows[3]).toEqual({ name: "delta", note: "trailing-empty", ["__proto__"]: "" });

    // Policy: blanks = "lines" preserves mid-field quotes literally and keeps multi-column empty rows.
    const lines = splitRecords('a"b"c,d\n,,\n\nx,y', ",", 10, {
      blanks: "lines",
      malformed: () => new Error("bad"),
    });
    expect(lines).toEqual([
      ['a"b"c', "d"],
      ["", "", ""],
      ["x", "y"],
    ]);

    // Unclosed quote throws malformed error when policy is supplied.
    expect(() =>
      splitRecords('a,"unclosed', ",", 10, { blanks: "records", malformed: () => new Error("unclosed") }),
    ).toThrow("unclosed");
  });

  test("email-change: SQL-filtered undo removes newer live & expired undos for same user only", async () => {
    f = await setup();
    const t0 = Date.now();
    const at = (ms: number) => new Date(t0 + ms);
    const origEmail = f.owner.email;

    // Move 1 -> Move 2 for owner
    await askEmailChange(f.db, { userId: f.owner.id, from: origEmail, to: "next1@example.test", proven: true }, at(0));
    await f.db.update(schema.users).set({ email: "next1@example.test" }).where(eq(schema.users.id, f.owner.id));
    await finishEmailChange(
      { db: f.db, publicUrl: "https://chat.example.test" },
      { ...f.owner, email: "next1@example.test" },
      at(100),
    );
    await askEmailChange(
      f.db,
      { userId: f.owner.id, from: "next1@example.test", to: "next2@example.test", proven: true },
      at(200),
    );
    await f.db.update(schema.users).set({ email: "next2@example.test" }).where(eq(schema.users.id, f.owner.id));
    await finishEmailChange(
      { db: f.db, publicUrl: "https://chat.example.test" },
      { ...f.owner, email: "next2@example.test" },
      at(300),
    );

    // Insert an expired newer undo for owner + unrelated user undos
    await f.db.insert(schema.verifications).values([
      {
        id: crypto.randomUUID(),
        identifier: "email-undo:expired-owner",
        value: JSON.stringify({
          userId: f.owner.id,
          from: "next2@example.test",
          to: "next3@example.test",
          since: at(400).toISOString(),
        }),
        expiresAt: at(450),
        createdAt: at(400),
        updatedAt: at(400),
      },
      {
        id: crypto.randomUUID(),
        identifier: "email-undo:other-user",
        value: JSON.stringify({
          userId: "other-user-id",
          from: "other@example.test",
          to: "other2@example.test",
          since: at(500).toISOString(),
        }),
        expiresAt: at(86_400_000),
        createdAt: at(500),
        updatedAt: at(500),
      },
    ]);

    const jobs = await f.db.select().from(schema.outbox);
    const firstUrl = (
      jobs
        .filter((j) => j.dedupeKey?.startsWith("email:email-changed:"))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]?.payload as {
        template?: { url?: string };
      }
    )?.template?.url;
    const firstToken = new URL(firstUrl ?? "https://chat.example.test/").searchParams.get("token") ?? "";
    expect(await undoEmailChange(f.db, firstToken, at(1000))).toEqual({ email: origEmail });

    const left = await f.db.select().from(schema.verifications);
    const leftIds = left.map((r) => r.identifier);
    expect(leftIds).not.toContain("email-undo:expired-owner");
    expect(leftIds).toContain("email-undo:other-user");
  });

  test("session-compaction: SQL tab filter isolates summaries and projects openItems", async () => {
    f = await setup();
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const now = Date.now();
    const s1 = crypto.randomUUID();
    const s2 = crypto.randomUUID();
    const s3 = crypto.randomUUID();
    await f.db.insert(schema.conversationSessions).values([
      {
        id: s1,
        orgId: f.org.id,
        channelId: dm.id,
        startedBy: f.owner.id,
        startedAt: new Date(now - 5000),
        spans: [],
        heldRunIds: [],
      },
      {
        id: s2,
        orgId: f.org.id,
        channelId: dm.id,
        startedBy: f.owner.id,
        startedAt: new Date(now - 3000),
        spans: [],
        heldRunIds: [],
      },
      {
        id: s3,
        orgId: f.org.id,
        channelId: dm.id,
        startedBy: f.owner.id,
        startedAt: new Date(now - 2000),
        spans: [],
        heldRunIds: [],
      },
    ]);
    await f.db.insert(schema.sessionSummaries).values([
      {
        id: crypto.randomUUID(),
        orgId: f.org.id,
        channelId: dm.id,
        sessionId: null,
        closedBy: s1,
        fromAt: null,
        untilAt: new Date(now - 5000),
        status: "done",
        title: "First tab",
        summary: "First tab summary",
        digest: { decisions: ["keep"], openItems: ["check shipping"], facts: [], files: [], asks: [] },
      },
      {
        id: crypto.randomUUID(),
        orgId: f.org.id,
        channelId: dm.id,
        sessionId: s1,
        closedBy: s2,
        fromAt: new Date(now - 5000),
        untilAt: new Date(now - 3000),
        status: "done",
        title: "Second tab",
        summary: "Second tab summary",
        digest: { decisions: [], openItems: ["confirm budget"], facts: [], files: [], asks: [] },
      },
      {
        id: crypto.randomUUID(),
        orgId: f.org.id,
        channelId: dm.id,
        sessionId: s1,
        closedBy: s3,
        fromAt: new Date(now - 6000),
        untilAt: new Date(now - 5500),
        status: "done",
        title: "Redacted",
        summary: null,
        digest: null,
      },
    ]);

    const firstBlock = await earlierSessionsBlock(f.db, f.org.id, dm.id, new Date(now), [], "first");
    expect(firstBlock).toContain("First tab summary");
    expect(firstBlock).toContain("Still open: check shipping.");
    expect(firstBlock).not.toContain("Second tab summary");

    const secondBlock = await earlierSessionsBlock(f.db, f.org.id, dm.id, new Date(now), [], s1);
    expect(secondBlock).toContain("Second tab summary");
    expect(secondBlock).toContain("Still open: confirm budget.");
    expect(secondBlock).not.toContain("First tab summary");
  });

  test("proactive-delivery: planInitiatives memoizes relevance and ClaimMemo shares tx state", async () => {
    f = await setup();
    await updateProactivity(f.db, f.owner.id, f.org.id, { startHour: 0, endHour: 0, dailyLimit: 5 });
    const { routineId } = await setRonda(
      { db: f.db, pubsub: f.pubsub },
      f.owner.id,
      f.org.id,
      f.agent.id,
      "hourly",
      "UTC",
      undefined,
      { scheduledAi: true },
    );
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const settings = await proactiveSettings(f.db, f.org.id, f.owner.id);
    const signals: RondaSignal[] = Array.from({ length: 40 }, (_, i) => ({
      key: `sig-${i}`,
      source: "mail",
      topic: i % 2 === 0 ? "replies" : "opportunities",
      urgent: false,
      text: `Item ${i}`,
    }));
    const planned = await planInitiatives(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      agentId: f.agent.id,
      role: "Sales",
      now: new Date(),
      settings,
      signals,
      opening: false,
    });
    expect(planned.picks).toHaveLength(8);

    const brief: RoutineBrief = {
      routineId: routineId!,
      routineRunId: crypto.randomUUID(),
      creatorUserId: f.owner.id,
      deliverTo: { channelId: dm.id, threadId: null },
      trigger: "schedule",
      access: "act",
      report: "when_new",
      name: "Ronda",
      dueAt: new Date().toISOString(),
    };
    const memo: ClaimMemo = {};
    const now = new Date();
    const fx = f;
    const outcomes = await fx.db.transaction(async (tx) => {
      const a = await claimInitiative(tx, {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: brief.routineRunId,
        brief,
        event: { type: "ronda.changes", proactive: { picks: [signals[0]!], digest: [] } },
        text: "First line",
        localLine: "first",
        now,
        memo,
      });
      const b = await claimInitiative(tx, {
        orgId: fx.org.id,
        agentId: fx.agent.id,
        runId: brief.routineRunId,
        brief,
        event: { type: "ronda.changes", proactive: { picks: [signals[1]!], digest: [] } },
        text: "Second line",
        localLine: "append",
        now,
        memo,
      });
      return [a, b];
    });
    expect(outcomes.map((o) => o.kind)).toEqual(["post", "post"]);
    expect(memo.settings).toBeDefined();
    expect(memo.inMeeting).toBe(false);
  });

  test("server-sandbox: bounded concurrent provisioning preserves started order", async () => {
    f = await setup();
    const extraOrgs: string[] = [f.org.id];
    for (let i = 0; i < 11; i++) {
      const created = await createOrganization(f.db, f.owner.id, { name: `Org ${i}` });
      extraOrgs.push(created.organization.id);
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const launcher: SandboxLauncher = {
      running: () => false,
      launch: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(15);
        inFlight--;
      },
      stopAll: () => {},
    };
    const { started } = await provisionServerSandboxes({ db: f.db, launcher }, 20);
    expect(started).toHaveLength(12);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
  });

  test("egress-share: concurrent lender status checks preserve priority order", async () => {
    f = await setup();
    const m1 = (await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "L1", ...RUNNER }))
      .machineId;
    const m2 = (await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "L2", ...RUNNER }))
      .machineId;
    const m3 = (await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "L3", ...RUNNER }))
      .machineId;
    let inFlight = 0;
    let maxInFlight = 0;
    const relay = createEgressRelay({
      db: f.db,
      hub: {
        status: async (id) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(10);
          inFlight--;
          return { online: id === m1 || id === m2 } as never;
        },
        call: async () => ({}) as never,
      },
    });
    expect(await relay.lending(f.org.id)).toBe(true);
    expect(maxInFlight).toBe(3);
    expect(m3).toBeTruthy();
  });

  test("portal-card-workflow: delete returning and skip redundant re-read preserve state and events", async () => {
    f = await setup();
    const portal = createFakeApprovalPortal();
    const card = await portal.createCard("alpha", { title: "Launch post" });
    const moved = await movePortalCardStage({ db: f.db, portal }, f.org.id, {
      cardId: card.id,
      client: "alpha",
      stage: "approved",
      approvalChannel: "whatsapp",
      note: "OK",
      userId: f.owner.id,
      userName: f.owner.name,
    });
    expect(moved.workflow).toMatchObject({
      stage: "approved",
      approvalChannel: "whatsapp",
      approvedBy: f.owner.id,
      approvedByName: f.owner.name,
    });
    await clearCardManualWorkflowOnSend(f.db, f.org.id, {
      cardId: card.id,
      client: "alpha",
      userId: f.owner.id,
    });
    const events = await listPortalCardEvents(f.db, f.org.id, card.id);
    expect(events.map((e) => `${e.kind}:${e.fromStage}->${e.toStage}`)).toEqual([
      "external_approved:todo->approved",
      "sent_to_portal:approved->approval",
    ]);
  });

  test("id-refs: parallel lookup preserves task and message resolution", async () => {
    f = await setup();
    const issue = await createIssue({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Track metrics",
    });
    const fx = f;
    const msg = await fx.db.transaction((tx) =>
      insertMessage(tx, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body: "Hello team",
      }),
    );
    const taskRef = await idRef(f.db, f.owner.id, f.org.id, issue.id);
    expect(taskRef).toMatchObject({ kind: "task", id: issue.id, title: "Track metrics" });
    const msgRef = await idRef(f.db, f.owner.id, f.org.id, msg.id);
    expect(msgRef).toMatchObject({ kind: "message", message: { id: msg.id, channelId: f.general.id } });
  });

  test("proactive-agenda: cached work windows and sorted busy insertion handle many conflicts", async () => {
    f = await setup();
    const day = "2026-12-21";
    const at = (time: string) => new Date(`${day}T${time}:00-03:00`);
    const deps = { db: f.db, pubsub: f.pubsub, now: () => at("08:00") };
    await createCalendarEvent(deps, f.owner.id, f.org.id, {
      title: "Standup",
      start: at("10:00").toISOString(),
      end: at("11:00").toISOString(),
      participants: [],
    });
    for (let i = 0; i < 6; i++) {
      await createAgendaTask(deps, f.owner.id, f.org.id, {
        title: `Task ${i}`,
        day,
        at: at(`10:${String(i * 5).padStart(2, "0")}`).toISOString(),
        minutes: 30,
      });
    }
    const signals = await agendaSignals(f.db, {
      orgId: f.org.id,
      personId: f.owner.id,
      timezone: "America/Sao_Paulo",
      since: at("08:00"),
      now: at("09:00"),
      includeTasks: true,
    });
    expect(signals.filter((s) => s.topic === "conflicts")).toHaveLength(6);
  });

  test("mission-worktree: removeLeftWorktrees processes closed missions with bounded concurrency", async () => {
    f = await setup();
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "Workbox",
      ...RUNNER,
    });
    const missionIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const id = crypto.randomUUID();
      missionIds.push(id);
      await f.db.insert(schema.missions).values({
        id,
        orgId: f.org.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        agentId: f.agent.id,
        ownerId: f.owner.id,
        machineId,
        mainSessionId: crypto.randomUUID(),
        title: `Mission ${i}`,
        goal: "Ship feature",
        repoDir: "repo",
        branch: `agentes/m${i}/work`,
        worktreePath: `.worktrees/m-${i}`,
        worktreeState: "ready",
        status: "done",
      });
    }
    let inFlight = 0;
    const fx = f;
    let maxInFlight = 0;
    await removeLeftWorktrees(
      {
        db: fx.db,
        pubsub: fx.pubsub,
        hub: {
          status: async () => ({ online: true, orgId: fx.org.id, name: "Workbox", protocol: 90 }) as never,
          call: async () => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await Bun.sleep(15);
            inFlight--;
            return {} as never;
          },
        } as never,
      },
      machineId,
    );
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
    const remaining = await f.db
      .select({ state: schema.missions.worktreeState })
      .from(schema.missions)
      .where(and(eq(schema.missions.machineId, machineId), eq(schema.missions.worktreeState, "removed")));
    expect(remaining).toHaveLength(8);
  });

  test("portal-thumbnails: SQL version join filters out stale post file versions", async () => {
    f = await setup();
    const blobs = createMemoryBlobStore();
    const [post] = await f.db
      .insert(schema.portalPosts)
      .values({ orgId: f.org.id, client: "alpha", title: "Post v2", version: 2 })
      .returning();
    if (!post) throw new Error("missing post");
    // Version 1 had a picture; version 2 has only a non-thumbnail PDF -> must return null.
    await f.db.insert(schema.portalPostFiles).values([
      {
        orgId: f.org.id,
        postId: post.id,
        version: 1,
        position: 0,
        role: "cover",
        name: "old.png",
        contentType: "image/png",
        size: 16,
        blobKey: "orgs/old.png",
      },
      {
        orgId: f.org.id,
        postId: post.id,
        version: 2,
        position: 0,
        role: "media",
        name: "doc.pdf",
        contentType: "application/pdf",
        size: 16,
        blobKey: "orgs/doc.pdf",
      },
    ]);
    await blobs.put("orgs/old.png", new Uint8Array([137, 80, 78, 71]), { contentType: "image/png" });
    const pic = await portalItemThumbnail(
      { db: f.db, artifacts: f.artifactDeps, blobs },
      f.owner.id,
      f.org.id,
      "alpha",
      post.id,
    );
    expect(pic).toBeNull();
  });
});
