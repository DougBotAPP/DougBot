import { expect, test } from "bun:test";
import type { Approval, Message } from "@dougbot/client";
import { buildTimeline, messageKey, mergeTimeline as web } from "@dougbot/client/lib/timeline";
import {
  BUBBLES_EDGE,
  BUBBLES_FACE,
  BUBBLES_GAP,
  buildRows,
  CHAT_TEXT,
  chatCellOf,
  chatCodeOf,
  chatNameOf,
  chatTimeOf,
  MSG_TEXT,
  mergeTimeline as mobile,
  quietInset,
  rowBodyInset,
  rowFrame,
} from "../../src/features/chat/logic";

const row = (id: string, day: number, over: Partial<Message> = {}): Message => ({
  id,
  channelId: "c",
  threadId: null,
  author: { type: "person", id: "u" },
  body: id,
  mentionedAgentIds: [],
  agentRunId: null,
  createdAt: new Date(2026, 1, day, 12).toISOString(),
  ...over,
});

// 4483beeb60, ec6c236492, 26830159f6, b64dad14b6
test("both clients hide internal notices before grouping and keep pending messages last across clock skew", () => {
  for (const kind of ["agent_note", "follow_up", "wait_result", "proposal_result", "poll_result", "work_follow_up"])
    for (const day of [1, 2, 3, 4])
      for (const direction of [1, -1]) {
        const local = row("local", day, { local: "pending", clientId: "mine" });
        const internal = row("private", 4, { meta: { notice: { kind, text: "internal" } } });
        const list = [row("a", 1), row("b", 2), internal, local];
        if (direction < 0) list.reverse();
        const threads = [[row("c", 3), row("b", 2)]];
        const expected = ["a", "b", "c", messageKey(local)];
        for (const rows of [buildRows(mobile(list, threads)), buildTimeline(web(list, threads), [], [])]) {
          expect(rows.filter((r) => r.kind === "message").map((r) => r.key)).toEqual(expected);
          expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
          expect(rows.filter((r) => r.kind === "day").length).toBe(day === 3 ? 3 : 4);
        }
      }
});

test("a five-minute group never crosses a backwards clock jump", () => {
  for (const delta of [-300001, -1, 0, 1, 299999, 300000, 300001]) {
    const a = row("a", 1),
      b = row("b", 1, { local: "pending", createdAt: new Date(Date.parse(a.createdAt) + delta).toISOString() });
    for (const rows of [buildRows([b, a]), buildTimeline([b, a], [], [])]) {
      const last = rows.at(-1);
      expect(last?.kind === "message" && last.message === b && last.grouped).toBe(delta >= 0 && delta < 300000);
    }
  }
});

test("a local copy and its echo share one row across lists, with a separate row for every other author", () => {
  for (const local of ["pending", "failed"] as const)
    for (const reverse of [false, true])
      for (const include of [false, true]) {
        const mine = row("local-x", 1, { local, clientId: "x" });
        const other = row("other", 2, { clientId: "x", author: { type: "person", id: "v" } });
        const posted = row("posted", 3, { clientId: "x" });
        const list = [mine, other, ...(include ? [posted] : [])];
        if (reverse) list.reverse();
        for (const rows of [buildRows(list), buildTimeline(list, [], [])]) {
          const shown = rows.filter((r) => r.kind === "message");
          expect(shown.map((r) => r.message.id).sort()).toEqual([include ? "posted" : "local-x", "other"].sort());
          expect(new Set(shown.map((r) => r.key)).size).toBe(2);
        }
      }
});

// 4483beeb60. A late echo can leave a retained optimistic root in an older page.
test("an optimistic copy hidden by its echo cannot return as a quote or open a day", () => {
  for (const local of ["pending", "failed"] as const)
    for (const same of [true, false]) {
      const mine = row("local-first", 1, { local, clientId: "x" });
      const echo = row("saved", 2, { clientId: "x", author: { type: "person", id: same ? "u" : "v" } });
      const reply = row("reply", 4, { threadId: mine.id });
      const page = [mine, echo, row("other", 3), reply];
      const webRows = buildTimeline(page, [], []);
      const shown = webRows.find((r) => r.kind === "message" && r.message === reply);
      expect(shown?.kind === "message" && shown.context?.messageId).toBe(same ? undefined : mine.id);
      for (const rows of [webRows, buildRows(page)])
        expect(rows.some((r) => r.kind === "day" && r.iso === mine.createdAt)).toBe(!same);
    }
});

test("adjacent replies never index the page just to look for an implicit quote", () => {
  for (const size of [10, 100, 1000]) {
    const reads = (threadId: string | null) => {
      let count = 0;
      const list = Array.from({ length: size }, (_, i) => {
        const id = String(i).padStart(4, "0");
        return {
          ...row(id, 1, { threadId }),
          get id() {
            count++;
            return id;
          },
        };
      });
      const rows = buildTimeline(list, [], []);
      expect(rows).toHaveLength(size + 1);
      return count;
    };
    expect(reads("root")).toBe(reads(null));
  }
});

test("both clients open each visible local day once and reset grouping at midnight, including pending clock skew", () => {
  for (const month of [0, 2, 9, 10, 11])
    for (const day of [1, 8, 25, 31]) {
      const midnight = new Date(2026, month, day).getTime();
      const list = [-1, 0, 1, -1, 0].map((delta, i) =>
        row(String(i), 1, {
          createdAt: new Date(midnight + delta).toISOString(),
          ...(i > 2 ? { local: "pending" as const } : {}),
        }),
      );
      for (const rows of [buildRows(list), buildTimeline(list, [], [])]) {
        expect(rows.map((r) => (r.kind === "day" ? "day" : r.grouped))).toEqual([
          "day",
          false,
          "day",
          false,
          true,
          "day",
          false,
          "day",
          false,
        ]);
        expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
      }
    }
});

test("8bae7a305a 2d61b9cdaf: a table applies the text size step once even when only one cell metric is set", () => {
  for (const text of Object.values(CHAT_TEXT)) {
    const step = text.fontSize - CHAT_TEXT.md.fontSize;
    for (const fontSize of [undefined, 12, 14])
      for (const lineHeight of [undefined, 18, 22]) {
        expect(chatCellOf({ fontSize, lineHeight }, text)).toEqual({
          fontSize: fontSize === undefined ? text.fontSize : fontSize + step,
          lineHeight: lineHeight === undefined ? text.lineHeight : lineHeight + Math.round(1.4 * step),
        });
      }
    expect(chatTimeOf(text).lineHeight).toBe(chatNameOf(text).lineHeight);
    expect(chatTimeOf(text).fontSize).toBeGreaterThanOrEqual(10);
    expect(chatCodeOf(text).fontSize).toBe(text.fontSize - 2);
  }
});

test("b7c4a9ce01 d997030270: quiet rows and card bodies align across avatar and plate sizes", () => {
  for (const faces of [true, false]) {
    const look = { style: "bubbles" as const, faces };
    expect(rowBodyInset(look).left).toBe(quietInset(look));
    expect(quietInset(look)).toBe(BUBBLES_EDGE + (faces ? BUBBLES_FACE + BUBBLES_GAP : 0));
    if (faces) expect(quietInset(look)).toBe(MSG_TEXT);
    for (let block = 0; block <= 20; block++)
      for (const gap of [0, 1, 2, 4, 8, 12, 16, 24]) {
        const frame = rowFrame(block, gap);
        expect(frame.marginTop + 2 * frame.paddingVertical + frame.marginBottom).toBe(gap);
      }
  }
});

test("approvals break grouping without becoming the previous message for a quote", () => {
  for (let mask = 0; mask < 64; mask++) {
    const stamp = (n: number) => new Date(2026, 1, 1, 12, 0, n).toISOString();
    const messages = Array.from({ length: 5 }, (_, i) =>
      row(`m${i}`, 1, { createdAt: stamp(2 * i + 1), threadId: i === 4 ? "m0" : null }),
    );
    const approvals = Array.from(
      { length: 6 },
      (_, i) => ({ id: `a${i}`, createdAt: stamp(2 * i) }) as Approval,
    ).filter((_, i) => mask & (1 << i));
    const expected = [...messages, ...approvals].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const result = buildTimeline(messages.reverse(), approvals.reverse(), []);
    expect(result.slice(1).map((r) => r.key)).toEqual(expected.map((r) => r.id));
    const shown = result.filter((r) => r.kind === "message");
    for (const [i, r] of shown.entries()) {
      expect(r.grouped).toBe(i > 0 && i < 4 && !(mask & (1 << i)));
      expect(r.context?.messageId).toBe(i === 4 ? "m0" : undefined);
    }
    expect(buildTimeline([], approvals, []).filter((r) => r.kind === "approval")).toHaveLength(approvals.length);
  }
});

test("local day keys follow the calendar across timezone transitions, even on days of unusual length", () => {
  const changes = ["2011-12-30T10:00:00Z", "2026-03-08T07:00:00Z", "2026-11-01T06:00:00Z", "2026-10-03T15:30:00Z"];
  for (const at of changes) {
    const list = Array.from({ length: 193 }, (_, i) =>
      row(String(i), 1, {
        createdAt: new Date(Date.parse(at) + (i - 96) * 900000).toISOString(),
      }),
    );
    const keys = list
      .map((m) => {
        const date = new Date(m.createdAt);
        return `day-${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
      })
      .filter((key, i, all) => all[i - 1] !== key);
    for (const rows of [buildRows(list), buildTimeline(list, [], [])])
      expect(rows.filter((r) => r.kind === "day").map((r) => r.key)).toEqual(keys);
  }
});
