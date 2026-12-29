import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import type { Message, ThreadInfo } from "../src/api/types";
import { type ConversationSession, heldRunsOf, inCurrentSession, lateRepliesIn } from "../src/conversation/types";
import { consultPair, pairItemOf } from "../src/lib/consult-group";
import { consultationsOf } from "../src/lib/consultations";
import { offersOptions, openPickOf, savedFilesOf } from "../src/lib/file-pick";
import {
  contextMarks,
  excludedRuns,
  moveEdge,
  selectionInfo,
  selectionOf,
  suggestRange,
  threadTitle,
  timeSpan,
} from "../src/lib/threads";
import { buildTimeline, mergeTimeline } from "../src/lib/timeline";

const msg = (id: string, i: number): Message => ({
  id,
  channelId: "c",
  threadId: null,
  author: { type: "person", id: "u" },
  body: id,
  mentionedAgentIds: [],
  agentRunId: null,
  createdAt: new Date(1.7e12 + i * 1000).toISOString(),
});
const rows = Array.from({ length: 6 }, (_, i) => msg(String(i), i));
const context = (a: number, b: number, excludedMessageIds: string[]) => ({
  firstMessageId: String(a),
  lastMessageId: String(b),
  excludedMessageIds,
  channelId: "c",
  moved: false,
  count: b - a + 1,
});
const thread = (ctx: ThreadInfo["context"], state = "open") => ({ state, context: ctx }) as ThreadInfo;

test("thread marks, exclusions and collapsed rows agree across every six-row selection and edge movement", () => {
  for (let mask = 0; mask < 64; mask++)
    for (let a = 0; a < 6; a++)
      for (let b = a; b < 6; b++) {
        const excluded = rows.filter((_, i) => mask & (1 << i)).map((m) => m.id);
        const ctx = context(a, b, [...excluded, "gone", ...excluded]);
        const sel = selectionOf(rows, ctx);
        if (!sel) throw new Error("loaded range missing");
        const range = rows.slice(a, b + 1);
        const inside = range.filter((m) => excluded.includes(m.id));
        const kept = range.filter((m) => !excluded.includes(m.id));
        expect([...sel.excluded]).toEqual(inside.map((m) => m.id));
        expect(selectionInfo(rows, sel)).toEqual({
          ia: a,
          ib: b,
          range,
          included: kept,
          left: inside,
          count: kept.length,
          from: kept[0]?.createdAt ?? null,
          to: kept.at(-1)?.createdAt ?? null,
        });
        const runs = excludedRuns(rows, sel);
        expect([...runs.heads.values()].flat()).toEqual(inside);
        expect([...runs.hidden]).toEqual(
          inside.filter((m) => m.id !== String(a) && excluded.includes(String(Number(m.id) - 1))).map((m) => m.id),
        );
        expect([...contextMarks([thread(ctx)], rows, "c")]).toEqual(kept.map((m) => m.id));
        for (const edge of ["a", "b"] as const) {
          const j = mask % 6;
          const next = moveEdge(rows, sel, edge, String(j));
          const lo = edge === "a" ? Math.min(j, b) : a,
            hi = edge === "b" ? Math.max(j, a) : b;
          expect([next.a, next.b, ...next.excluded]).toEqual([
            String(lo),
            String(hi),
            ...inside.filter((m) => +m.id >= lo && +m.id <= hi).map((m) => m.id),
          ]);
        }
      }
});

test("ineligible contexts never read a timeline and overlapping ranges scan each message a bounded number of times", () => {
  let reads = 0;
  const history = Array.from({ length: 1000 }, (_, i) => ({
    ...msg(String(i), i),
    get id() {
      reads++;
      return String(i);
    },
  }));
  const ctx = context(800, 899, ["802", "803", "808"]);
  const ignored = [
    thread({ ...ctx, moved: true }),
    thread({ ...ctx, channelId: "elsewhere" }),
    thread(ctx, "archived"),
    thread(null),
  ];
  expect([...contextMarks(ignored, history, "c")]).toEqual([]);
  const ranges = Array.from({ length: 50 }, (_, i) => thread(context(800 + i, 899, ctx.excludedMessageIds)));
  const marks = contextMarks([...ignored, ...ranges, thread(context(803, 804, []), "closed")], history, "c");
  expect([...marks]).toEqual([
    ...Array.from({ length: 100 }, (_, i) => String(800 + i)).filter((id) => !ctx.excludedMessageIds.includes(id)),
    "803",
  ]);
  expect(reads).toBeLessThan(8000);
});

test("range suggestions stop at the cap and skip local rows, replies and markers without reading the whole tail", () => {
  for (const max of [1, 2, 5, 50]) {
    let tail = 0;
    const list = Array.from({ length: 120 }, (_, i) => msg(String(i), i));
    list.splice(
      1,
      0,
      { ...msg("waiting", 0), local: "pending" },
      { ...msg("reply", 0), threadId: "0" },
      { ...msg("marker", 0), meta: { threadStart: context(0, 1, []) } },
    );
    list.push({
      ...msg("tail", 121),
      get threadId() {
        tail++;
        return null;
      },
    });
    expect(suggestRange(list, "0", { max })?.ids).toEqual(Array.from({ length: max }, (_, i) => String(i)));
    expect(tail).toBe(0);
  }
});

test("051dd460ef: a distant answer needs the question unless a renderable quote already shows it", () => {
  for (const distance of [0, 1, 9])
    for (const excerpt of [undefined, null, 5, "", "old"]) {
      const root = msg("root", 0);
      const reply = {
        ...msg("reply", distance + 1),
        threadId: "root",
        meta: { replyTo: { messageId: "root", excerpt } },
      };
      const item = buildTimeline(
        [reply, root, ...Array.from({ length: distance }, (_, i) => msg(String(i), i + 1))],
        [],
        [],
      ).at(-1);
      if (item?.kind !== "message") throw new Error("missing answer");
      expect(item.context?.messageId).toBe(distance && typeof excerpt !== "string" ? "root" : undefined);
    }
});

test("eb09e26ca4: generated thread names strip emphasis while an explicit name remains literal", () => {
  for (const word of ["alpha", "óleo", "日本語"])
    for (const mark of ["**", "~~", "`"]) {
      const rootText = mark + word + mark;
      for (const title of [null, "  ", `  ${rootText}  `])
        expect(threadTitle({ title, rootText })).toBe(title?.trim() || word);
    }
});

test("dad2029d52, 2e0f7f93a2: a thread range follows the device day and the locale clock after a zone change", () => {
  const was = process.env.TZ;
  try {
    for (const zone of ["America/Lima", "America/New_York", "Asia/Kathmandu", "UTC"]) {
      process.env.TZ = zone;
      for (const locale of ["en-US", "pt-BR", "ja", "en-GB"])
        for (const delta of [0, 3600000, 86400000]) {
          const a = new Date("2026-07-14T04:30:00Z"),
            b = new Date(+a + delta);
          const day = a.getDate() === b.getDate();
          const fmt = new Intl.DateTimeFormat(locale, {
            timeZone: zone,
            ...(!day && { day: "numeric", month: "short" }),
            hour: locale === "en-US" ? "numeric" : "2-digit",
            minute: "2-digit",
          });
          const left = fmt.format(a),
            right = fmt.format(b);
          expect(timeSpan(locale, a.toISOString(), b.toISOString())).toBe(
            day ? (left === right ? left : `${left}–${right}`) : `${left} – ${right}`,
          );
        }
    }
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});

test("an empty consultation id uses the same fallback as a missing one", () => {
  for (const status of ["answered", "failed", "expired", "other"])
    for (const answer of [null, "  ", "ok"]) {
      const entry = { agentId: "a", status, answer };
      expect(consultationsOf({ consulted: [{ ...entry, consultationId: "" }] })).toEqual(
        consultationsOf({ consulted: [entry] }),
      );
    }
});

test("cc2402c22c: only a marked choice between distinct files can replace a pending offer", () => {
  const offer = { artifacts: [{ id: "a" }, { id: "b" }], pick: { artifactId: "a" } };
  for (const extra of [null, {}, { id: "" }, { id: "a" }, { id: "b" }]) {
    const meta = { ...offer, artifacts: [{ id: "a" }, extra] };
    expect(offersOptions(meta)).toBe(extra?.id === "b");
    expect(savedFilesOf({ ...meta, proof: ["a", "a", "b", "other"].map((ref) => ({ kind: "file", ref })) })).toBe(
      extra?.id === "b" ? 2 : 1,
    );
  }
  for (let mask = 0; mask < 256; mask++) {
    const list = Array.from({ length: 4 }, (_, i) => {
      const kind = (mask >> (2 * i)) & 3;
      return {
        ...msg(String(i), i % 2),
        author: { id: "u", type: kind === 0 ? ("person" as const) : ("agent" as const) },
        meta: kind === 1 ? offer : {},
      };
    });
    const winner = list
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .findLast((m) => m.author.type === "person" || m.meta === offer);
    expect(openPickOf(list)).toBe(winner?.meta === offer ? winner.id : null);
  }
});

test("571c145038, c35255276d: held replies stay in their own session across all server UTC precisions", () => {
  for (let digits = 0; digits <= 6; digits++) {
    const createdAt = `2026-03-01T10:00:00${digits ? `.${"0".repeat(digits)}` : ""}Z`;
    const start = "2026-03-01T10:00:00.000001Z";
    const current = { startedAt: start, spans: [], heldRunIds: ["run"] } as unknown as ConversationSession;
    expect(inCurrentSession({ createdAt }, current)).toBe(false);
    expect(inCurrentSession({ createdAt: start }, current)).toBe(true);
    for (const origin of [
      { agentRunId: "run" },
      { meta: { sessionRun: "run" } },
      { meta: { sayNow: { runId: "run" } } },
    ]) {
      expect(inCurrentSession({ ...origin, createdAt: start }, current)).toBe(false);
      expect(
        inCurrentSession(
          { ...origin, createdAt: start },
          { ...current, spans: [{ from: createdAt, until: start, late: ["run"] }] },
        ),
      ).toBe(true);
    }
    expect(heldRunsOf(current).has("run")).toBe(true);
  }
});

test("24e90026d1: the late line points to the earliest real answer at database precision in any page order", () => {
  const start = "2026-03-01T10:00:00.000Z";
  const current = { startedAt: start, spans: [], heldRunIds: ["r", "s"] } as unknown as ConversationSession;
  const one = { ...msg("first", 0), author: { type: "agent" as const, id: "a" }, createdAt: start, agentRunId: "r" };
  const later = { ...one, id: "second", createdAt: "2026-03-01T10:00:00.000001Z" };
  for (const extra of [
    { meta: { notice: {} } },
    { threadId: "x" },
    { meta: { ack: true } },
    { author: { type: "person" as const, id: "a" } },
  ]) {
    for (const list of [
      [one, later],
      [later, one],
    ]) {
      const lines = lateRepliesIn(
        [{ ...one, id: "ignore", ...extra }, ...list, { ...later, id: "another", agentRunId: "s" }],
        current,
      );
      expect(lines.map((l) => l.messageId)).toEqual(["first", "another"]);
    }
  }
});

test("the latest offer and timeline agree even when a person answers a microsecond later", () => {
  const base = "2026-03-01T10:00:00";
  const meta = { artifacts: [{ id: "a" }, { id: "b" }], pick: { artifactId: "a" } };
  for (let digits = 0; digits <= 6; digits++) {
    const createdAt = base + (digits ? `.${"0".repeat(digits)}Z` : "Z");
    const offer = { ...msg("z", 0), createdAt, author: { type: "agent" as const, id: "a" }, meta };
    for (const fraction of ["000000", "000001", "001", "5"]) {
      const answer = { ...msg("a", 0), createdAt: `${base}.${fraction}Z` };
      for (const list of [
        [offer, answer],
        [answer, offer],
      ]) {
        const tie = Number(fraction) === 0;
        expect(openPickOf(list)).toBe(tie && list[1] === offer ? offer.id : null);
        expect(mergeTimeline(list, [])).toEqual(tie ? [answer, offer] : [offer, answer]);
      }
    }
  }
});

test("overlapping context marks retain first encounter order, skipping previously marked spans", () => {
  let reads = 0;
  const history = Array.from({ length: 720 }, (_, i) => ({
    ...msg(String(i), i),
    get id() {
      reads++;
      return String(i);
    },
  }));
  const ranges = Array.from({ length: 160 }, (_, i) => thread(context(160 - i, 550 + i, ["301", String(200 + i)])));
  const marked = contextMarks([...ranges, thread(context(301, 301, []))], history, "c");
  expect([...marked].slice(-3)).toEqual(["1", "709", "301"]);
  expect(marked.size).toBe(709);
  expect(reads).toBeLessThan(4 * history.length);
});

test("context marks agree with a per-range scan on overlapping pages, duplicate ids and missing ends", () => {
  const entry = record({ id: int(0, 20), kind: pick(["row", "row", "reply", "local", "marker"]) });
  const span = record({ a: int(0, 20), b: int(0, 20), skip: array(int(0, 20)), archived: bool });
  forAll(
    record({ items: array(entry, { max: 70 }), spans: array(span, { max: 40 }) }),
    ({ items, spans }) => {
      const history = items.map(({ id, kind }, i) => ({
        ...msg(String(id), i),
        threadId: kind === "reply" ? "tr" : null,
        local: kind === "local" ? ("pending" as const) : undefined,
        meta: kind === "marker" ? { threadStart: context(0, 1, []) } : undefined,
      }));
      const expected = new Set<string>();
      const valid = items.filter((x) => x.kind === "row");
      for (const { a, b, skip, archived } of spans) {
        if (archived) continue;
        const start = valid.findIndex((x) => x.id === a),
          end = valid.findIndex((x) => x.id === b);
        if (start < 0 || end < start) continue;
        for (const row of valid.slice(start, end + 1)) if (!skip.includes(row.id)) expected.add(String(row.id));
      }
      const threads = spans.map((s) => thread(context(s.a, s.b, s.skip.map(String)), s.archived ? "archived" : "open"));
      expect([...contextMarks(threads, history, "c")]).toEqual([...expected]);
    },
    { runs: 400 },
  );
});

test("saved hand-offs keep their kind when the recent consultations page is unavailable", () => {
  for (const kind of ["note", "question", "unknown", null])
    for (const status of ["failed", "expired", "answered"]) {
      const items = consultationsOf({ consulted: [{ agentId: "helper", kind, status, answer: "" }] }).map(pairItemOf);
      expect(items[0]?.kind).toBe(kind === "note" || kind === "question" ? kind : undefined);
      expect(consultPair(items, 0)?.word?.key).toBe(
        kind === "note" ? "chat.consultPair.notFinished" : "chat.consultPair.noAnswer",
      );
    }
});

test("crossing the one-page scan budget keeps excluded positions eligible in any order", () => {
  for (let n = 2; n <= 24; n++) {
    const history = Array.from({ length: n }, (_, i) => msg(String(i), i));
    for (let edge = 0; edge < n; edge++) {
      const left = thread(context(0, edge, ["0"]));
      const right = thread(context(edge + 1, n - 1, [String(n - 1)]));
      for (const spans of [
        [left, right],
        [right, left],
      ]) {
        const initial = [...contextMarks(spans, history, "c")];
        const first = thread(context(0, n - 1, ["0"]));
        const full = thread(context(0, n - 1, []));
        expect([...contextMarks([...spans, first, first, full], history, "c")]).toEqual([
          ...new Set([...initial, ...history.slice(1).map((m) => m.id), "0"]),
        ]);
      }
    }
  }
});
