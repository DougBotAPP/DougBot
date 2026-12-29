import { afterEach, expect, jest, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { buildTimeline, type TimelineItem } from "@dougbot/client/lib/timeline";
import { array, exhaust, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { timelineIndex } from "@/chat/run-slots";
import { windowStart } from "@/chat/timeline-window";
import { earlierKey, firstNewKey, landedKey, unseenOf } from "@/chat/unseen";
import { ApprovalGroupAsk } from "@/components/ApprovalAsk";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, renderPage, settle } from "./render";

afterEach(cleanup);

exhaust(
  [
    [1, 2],
    [3, 1, 2],
    [2, 2],
    [1, 3, 1, 2],
    [0, 2],
  ],
  (delays) => {
    test(`a shared request card retires deadlines ${delays} without another server update`, async () => {
      const state = seedState();
      const a = state.approvals[0];
      if (!a) throw Error("missing approval fixture");
      const initial = Date.now();
      const items = delays.map((d, i) => ({
        ...a,
        id: String(i),
        tool: `other_tool_${i}`,
        title: `Other action ${i}`,
        expiresAt: new Date(initial + d * 60000).toISOString(),
      }));
      function Probe() {
        const [show, setShow] = useState(false);
        return show ? (
          <ApprovalGroupAsk items={items} agent={undefined} members={new Map()} />
        ) : (
          <button type="button" id="start" onClick={() => setShow(true)}>
            start
          </button>
        );
      }
      const page = await renderPage(<Probe />, { api: createFakeApi(state), org: true });
      const start = page.container.querySelector("#start");
      if (!start) throw Error("missing trigger");
      jest.useFakeTimers();
      try {
        jest.setSystemTime(initial);
        fireEvent.click(start);
        const buttons = () =>
          Array.from(page.container.querySelectorAll("button")).filter((b) => b.textContent?.startsWith("Aprovar"));
        for (let minute = 0; minute < Math.max(...delays); minute++) {
          expect(buttons().length).toBeGreaterThan(0);
          act(() => {
            jest.advanceTimersByTime(59999);
          });
          expect(buttons().length).toBeGreaterThan(0);
          act(() => {
            jest.advanceTimersByTime(1);
          });
        }
        expect(buttons()).toHaveLength(0);
        expect(items.every((row) => row.status === "pending")).toBe(true);
      } finally {
        cleanup();
        jest.useRealTimers();
      }
    });
  },
);

exhaust([5, 28, 101, 135], (size) => {
  test(`6487fb793c linked rows and their context stay mounted in a conversation with ${size} messages`, async () => {
    const state = seedState();
    const base = state.messages.find((m) => m.channelId === ENG_ID);
    if (!base) throw Error("missing channel");
    state.messages = Array.from({ length: size }, (_, i) => ({
      ...base,
      threadId: null,
      id: `posted-${i}`,
      clientId: `client-${i}`,
      body: `chat row ${i}`,
      createdAt: new Date(Date.now() - (size - i) * 60000).toISOString(),
    }));
    const target = size > 100 ? 0 : Math.min(3, size - 1);
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?m=posted-${target}`, { api: createFakeApi(state) });
    await settle(10);
    const row = (i: number) => document.querySelector(`.channel__messages [data-message-id="posted-${i}"]`);
    expect(row(target)?.classList.contains("ac-msg--focus")).toBeTrue();
    expect(row(0)).toBeTruthy();
    expect(row(size - 1)).toBeTruthy();
  });
});

test("75aeef64ba new rows preserve the mounted prefix, including duplicate keys and local ids", () => {
  const m = seedState().messages[0];
  if (!m) throw Error("no message");
  const row = record({ day: pick([true, false, false]), key: int(0, 20), id: int(0, 20) });
  forAll(
    record({
      rows: array(row, { max: 50 }),
      limit: int(1, 20),
      kept: int(0, 21),
      focus: int(0, 21),
      divider: int(0, 21),
    }),
    ({ rows, limit, kept, focus, divider }) => {
      const items: TimelineItem[] = rows.map((r) =>
        r.day
          ? { kind: "day", key: String(r.key), iso: m.createdAt }
          : { kind: "message", key: String(r.key), grouped: false, message: { ...m, id: String(r.id) } },
      );
      const indexed = timelineIndex(items);
      const keys = items.map((r) => r.key);
      const msg = String(focus),
        mark = String(divider);
      const linked = items.findIndex((i) => i.kind === "message" && i.message.id === msg);
      const start = windowStart({
        keys: indexed.rowKeys,
        limit,
        kept: String(kept),
        focus: [
          { index: indexed.ids.get(msg) ?? -1, before: 8 },
          { index: indexed.keys.get(mark) ?? -1, before: 4 },
        ],
      });
      const rest = Math.max(0, items.length - limit);
      const boundary = (position: number, pad: number) =>
        position < 0 || position >= rest ? rest : Math.max(0, position - pad);
      expect(start).toBe(
        Math.min(rest, boundary(keys.indexOf(String(kept)), 0), boundary(linked, 8), boundary(keys.indexOf(mark), 4)),
      );
      const first = keys[start];
      if (first !== undefined) {
        const next = timelineIndex([...items, { kind: "day", iso: m.createdAt, key: "new" }]);
        expect(windowStart({ keys: next.rowKeys, kept: first, limit })).toBeLessThanOrEqual(start);
      }
    },
  );
});

test("a landing, an unread badge and a link near the end never scan the offscreen prefix again", () => {
  const m = seedState().messages[0];
  if (!m) throw Error("no message");
  let reads = 0;
  const items = Array.from(
    { length: 5000 },
    (_, i): TimelineItem => ({
      kind: "message",
      get key() {
        reads++;
        return `r${i}`;
      },
      grouped: false,
      message: { ...m, author: { type: "agent", id: "a" }, meta: {}, id: String(i), agentRunId: "run" },
    }),
  );
  const index = timelineIndex(items);
  reads = 0;
  expect(firstNewKey(index, "r4998")).toBe("r4999");
  expect(landedKey(index, new Set(["run"]), new Set())).toBe("r4999");
  expect(earlierKey(index, "r4998", "r4999")).toBe("r4998");
  expect(unseenOf(index, "r4998", "me").count).toBe(2);
  expect(windowStart({ keys: index.rowKeys, kept: "r4950", limit: 20 })).toBe(4950);
  expect(reads).toBeLessThan(5);
});

test("a thread marker breaks only the next author's group without changing the order, quotes or dates", () => {
  const m = seedState().messages[0];
  if (!m) throw Error("no message");
  forAll(array(record({ special: pick([true, false]), author: pick(["one", "two"]), gap: int(0, 7) })), (rows) => {
    let time = Date.parse(m.createdAt);
    const all = rows.map((r, i) => {
      time += r.gap * 60000;
      return {
        ...m,
        id: String(i),
        author: { type: "agent" as const, id: r.author },
        meta: {},
        threadId: null,
        createdAt: new Date(time).toISOString(),
      };
    });
    const old = buildTimeline(all, [], []);
    const expected = old.map((row, i) => {
      const previous = old[i - 1];
      return row.kind === "message" && previous?.kind === "message" && rows[Number(previous.message.id)]?.special
        ? { ...row, grouped: false }
        : row;
    });
    expect(buildTimeline(all, [], [], (m) => Boolean(rows[Number(m.id)]?.special))).toEqual(expected);
  });
});
