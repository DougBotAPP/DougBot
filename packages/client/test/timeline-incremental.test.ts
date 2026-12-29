import { describe, expect, test } from "bun:test";
import type { Approval, Message } from "../src/api/types";
import { upsertMessage } from "../src/lib/message-order";
import { appendTimelineMessages, buildTimeline, type TimelineItem } from "../src/lib/timeline";
import type { LiveRun } from "../src/realtime/streams";

const joao = { type: "person" as const, id: "joao" };
const ana = { type: "person" as const, id: "ana" };
const ada = { type: "agent" as const, id: "ada" };
const atlas = { type: "agent" as const, id: "atlas" };

const makeMsg = (id: string, iso: string, author: Message["author"], extra: Partial<Message> = {}): Message => ({
  id,
  channelId: "c1",
  threadId: null,
  author,
  body: `body ${id}`,
  mentionedAgentIds: [],
  agentRunId: author.type === "agent" ? `run-${id}` : null,
  createdAt: iso,
  ...extra,
});

/** Runs a guaranteed cold full rebuild on a fresh copied array (bypasses append lineage and last-call cache). */
function coldBuild(messages: readonly Message[], approvals: Approval[], runs: LiveRun[]): TimelineItem[] {
  // Break any last-call prefix match by invoking cold build on empty first, then on a fresh array copy.
  buildTimeline([], [], []);
  return buildTimeline(messages.slice(), approvals.slice(), runs.slice());
}

describe("buildTimeline incremental fast-path", () => {
  test("day boundary crossing at local midnight, author grouping, and approvals match full rebuild", () => {
    const tBeforeMidnight = new Date(2026, 9, 14, 23, 58, 0).toISOString();
    const tSameDayGrouped = new Date(2026, 9, 14, 23, 59, 30).toISOString();
    const tAfterMidnight = new Date(2026, 9, 15, 0, 1, 0).toISOString();
    const tAfterMidnightGrouped = new Date(2026, 9, 15, 0, 3, 0).toISOString();
    const tGap = new Date(2026, 9, 15, 0, 10, 0).toISOString();

    const seq = [
      makeMsg("m1", tBeforeMidnight, joao),
      makeMsg("m2", tSameDayGrouped, joao),
      makeMsg("m3", tAfterMidnight, joao),
      makeMsg("m4", tAfterMidnightGrouped, joao),
      makeMsg("m5", tGap, joao),
    ];

    let list: Message[] = [seq[0] as Message];
    let tl = buildTimeline(list, [], []);
    expect(tl).toEqual(coldBuild(list, [], []));

    for (let i = 1; i < seq.length; i++) {
      list = upsertMessage(list, seq[i] as Message);
      tl = buildTimeline(list, [], []);
      expect(tl).toEqual(coldBuild(list, [], []));
    }
    // Verify midnight opened a new day divider and broke grouping across midnight.
    expect(tl.filter((item) => item.kind === "day")).toHaveLength(2);
    const m3Item = tl.find((item) => item.kind === "message" && item.message.id === "m3");
    expect(m3Item?.kind === "message" && m3Item.grouped).toBe(false);
    const m4Item = tl.find((item) => item.kind === "message" && item.message.id === "m4");
    expect(m4Item?.kind === "message" && m4Item.grouped).toBe(true);
  });

  test("falls back cleanly on notices, routine replies answering earlier reports, unresolved thread roots, edits, deletes and reconnects", () => {
    const t0 = Date.parse("2026-12-01T10:00:00.000Z");
    const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();

    const report = makeMsg("n-report", iso(1), ada, {
      meta: { notice: { kind: "routine_handoff", text: "report text", from: "«Daily»", refs: {} } },
    });
    const m1 = makeMsg("m1", iso(2), joao);
    let list = [report, m1];
    let tl = buildTimeline(list, [], []);
    expect(tl).toEqual(coldBuild(list, [], []));

    // Appending a routine reply that answers `n-report` must hide `n-report` (falls back to full rebuild).
    const answer = makeMsg("m2", iso(3), ada, {
      meta: { routine: { id: "r1", name: "Daily", noticeId: "n-report" } },
    });
    list = upsertMessage(list, answer);
    tl = buildTimeline(list, [], []);
    expect(tl).toEqual(coldBuild(list, [], []));
    expect(tl.some((i) => i.kind === "message" && i.message.id === "n-report")).toBe(false);

    // Appending an edit (same id, new body) replaces the earlier message cleanly.
    list = upsertMessage(list, { ...m1, body: "edited body" });
    tl = buildTimeline(list, [], []);
    expect(tl).toEqual(coldBuild(list, [], []));

    // Reconnect replacing the entire message array with a brand-new set.
    const reconnected = [makeMsg("r1", iso(20), ana), makeMsg("r2", iso(21), ada)];
    tl = buildTimeline(reconnected, [], []);
    expect(tl).toEqual(coldBuild(reconnected, [], []));
  });

  test("appendTimelineMessages handles StrictMode double-invoke idempotence and branching safely", () => {
    const t0 = Date.parse("2026-12-01T10:00:00.000Z");
    const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();
    const base = [makeMsg("m1", iso(1), joao)];
    const tl0 = buildTimeline(base, [], []);

    const m2a = makeMsg("m2a", iso(2), joao);
    const tl1a = appendTimelineMessages(tl0, [m2a], [], []);
    expect(tl1a).not.toBeNull();
    expect(tl1a).toEqual(coldBuild([...base, m2a], [], []));

    // Repeated identical append (StrictMode double invoke) returns the cached result.
    expect(appendTimelineMessages(tl0, [m2a], [], [])).toBe(tl1a);

    // Different branch off the already-consumed `tl0` refuses mutation and returns null for fallback.
    const m2b = makeMsg("m2b", iso(3), ana);
    expect(appendTimelineMessages(tl0, [m2b], [], [])).toBeNull();
  });

  test("randomized fuzz equivalence across appends, notices, threads, approvals, live runs, edits, deletes and reconnects", () => {
    let seed = 0x71ae11e;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const authors = [joao, ana, ada, atlas];
    const t0 = Date.parse("2026-12-01T23:50:00.000Z");

    for (let trial = 0; trial < 80; trial++) {
      let list: Message[] = [];
      let approvals: Approval[] = [];
      let runs: LiveRun[] = [];
      let nextMin = 0;
      let nextId = 0;
      let prevTimeline = buildTimeline(list, approvals, runs);

      const steps = 15 + Math.floor(rnd() * 35);
      for (let step = 0; step < steps; step++) {
        const op = rnd();
        const author = authors[Math.floor(rnd() * authors.length)] as Message["author"];
        nextMin += Math.floor(rnd() * 8); // spans grouped (<5m), ungrouped (>=5m), and midnight crossings
        const id = `t${trial}-m${nextId++}`;
        const iso = new Date(t0 + nextMin * 60_000).toISOString();

        if (op < 0.55) {
          // Normal append (sometimes in a thread, sometimes with replyTo or talker/routine/voice/local).
          const threadRoot =
            list.length > 0 && rnd() < 0.25 ? (list[Math.floor(rnd() * list.length)]?.id ?? null) : null;
          let meta: Record<string, unknown> | undefined;
          const mKind = rnd();
          if (mKind < 0.08) {
            meta = { talker: { runId: `r-${id}` } };
          } else if (mKind < 0.15 && author.type === "person") {
            meta = { routine: { id: "rt-1" } };
          } else if (mKind < 0.22 && author.type === "agent") {
            const report = list.find(
              (x) => (x.meta?.notice as { kind?: string } | undefined)?.kind === "routine_handoff",
            );
            meta = {
              routine: { id: "rt-1", name: "Daily", ...(report && rnd() < 0.5 ? { noticeId: report.id } : {}) },
            };
          } else if (mKind < 0.28 && threadRoot) {
            meta = {
              replyTo: { messageId: threadRoot, threadId: null, author: joao, authorName: "João", excerpt: "hi" },
            };
          }
          const msg = makeMsg(id, iso, author, {
            threadId: threadRoot,
            ...(meta ? { meta } : {}),
            ...(rnd() < 0.06 ? { local: "pending" } : {}),
            ...(rnd() < 0.15 ? { clientId: `cid-${id}` } : {}),
          });
          list = rnd() < 0.7 ? upsertMessage(list, msg) : [...list, msg];
        } else if (op < 0.67) {
          // Notice message (routine_handoff, follow_up, wake_skipped, agent_only, or event line).
          const kinds = ["routine_handoff", "follow_up", "wake_skipped", "agent_note", "consult_reply"] as const;
          const kind = kinds[Math.floor(rnd() * kinds.length)] as (typeof kinds)[number];
          const refs: Record<string, string> =
            kind === "wake_skipped" ? { messageId: list[0]?.id ?? "future-id", agentHandles: "ada" } : {};
          const msg = makeMsg(id, iso, ada, {
            meta: { notice: { kind, text: "notice", from: "«Daily»", refs } },
          });
          list = upsertMessage(list, msg);
        } else if (op < 0.75 && list.length > 0) {
          // Edit an existing message.
          const idx = Math.floor(rnd() * list.length);
          const target = list[idx] as Message;
          list = upsertMessage(list, { ...target, body: `${target.body} (edited)` });
        } else if (op < 0.82 && list.length > 0) {
          // Delete a message.
          const idx = Math.floor(rnd() * list.length);
          list = list.filter((_, i) => i !== idx);
        } else if (op < 0.89) {
          // Toggle approvals or streaming runs.
          if (rnd() < 0.5) {
            approvals =
              approvals.length > 0 && rnd() < 0.5
                ? approvals.slice(0, -1)
                : [...approvals, { id: `ap-${nextId}`, createdAt: iso } as Approval];
          } else {
            runs =
              runs.length > 0 && rnd() < 0.5
                ? []
                : [{ runId: `run-${nextId}`, agentId: "ada", channelId: "c1", threadId: "t-1", status: "running" }];
          }
        } else if (op < 0.94) {
          // Out-of-order older message inserted in the middle.
          const olderIso = new Date(t0 + Math.max(0, nextMin - 20) * 60_000).toISOString();
          list = upsertMessage(list, makeMsg(id, olderIso, author));
        } else {
          // Reconnect full replacement.
          list = [
            makeMsg(`${id}-a`, iso, joao),
            makeMsg(`${id}-b`, new Date(t0 + (nextMin + 1) * 60_000).toISOString(), ada),
          ];
        }

        // Compute via buildTimeline (which uses incremental fast-path whenever eligible) AND compare against cold build!
        const actual = buildTimeline(list, approvals, runs);
        const expected = coldBuild(list, approvals, runs);
        expect(actual).toEqual(expected);
        // Re-prime `prevTimeline` cleanly on `list` for the next step.
        prevTimeline = buildTimeline(list, approvals, runs);
        expect(prevTimeline).toEqual(expected);
      }
    }
  });
});
