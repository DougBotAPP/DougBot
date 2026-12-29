import { expect, test } from "bun:test";
import { toolItemsLive } from "@dougbot/client/lib/work";
import {
  forgetKeptSizes,
  keepColumns,
  keepOpen,
  keepSize,
  keptColumns,
  keptHeightAfter,
  keptOpen,
  keptSize,
  MAX_KEPT,
  PAST_RULE,
} from "../../src/features/chat/kept-sizes";

import {
  AGENT_WORDS_MIN,
  fitTableColumns,
  type Inline,
  leavingWords,
  lineFit,
  PHRASE_FADE_MS,
  type PhraseTurn,
  rowFrame,
  TABLE_LINK_MIN,
  TABLE_TEXT_MIN,
  tableColumnWidths,
  tableResolvesLate,
} from "../../src/features/chat/logic";
import { appendedMessages, placeCorrection, type ScrollRow, unseenBelow } from "../../src/features/chat/scroll";
import {
  keptTurn,
  recentTurn,
  rememberTurn,
  stoppedOf,
  withContinued,
  withOpacity,
} from "../../src/features/chat/turn";

test("the permanent work row never hides appended replies from the arrival and reading logic", () => {
  for (const live of [[], ["browser"], ["draft", "wait"]]) {
    const rows = (messages: string[]): ScrollRow[] => [
      ...messages.map((key) => ({ key, kind: "message" as const })),
      ...[...live, "work"].map((key) => ({ key, kind: "other" as const })),
    ];
    for (let n = 1; n < 9; n++) {
      const added = Array.from({ length: n }, (_, i) => String(i));
      expect(appendedMessages(rows(["a"]), rows(["older", "a", ...added])).map((r) => r.key)).toEqual(added);
    }
  }
});
test("rounding cannot force a scrollbar while the flexible columns still have room", () => {
  for (const kind of ["text", "link"] as const)
    for (const scale of [1, 1.3, 1.5, 2]) {
      const floor = Math.round((kind === "text" ? TABLE_TEXT_MIN : TABLE_LINK_MIN) * scale);
      for (let code = 0; code < 4 ** 4; code++) {
        const widths = Array.from({ length: 4 }, (_, i) => floor + (Math.floor(code / 4 ** i) % 4));
        const total = widths.reduce((a, b) => a + b, 0);
        for (let frame = 4 * floor - 1; frame <= total; frame++) {
          const fitted = fitTableColumns(widths, [kind, kind, kind, kind], frame, scale);
          expect(fitted.widths.every((w, i) => w >= floor && w <= (widths[i] ?? 0))).toBe(true);
          expect(fitted.scrolls).toBe(frame < 4 * floor);
          expect(fitted.widths.reduce((a, b) => a + b, 0)).toBe(Math.max(4 * floor, frame));
        }
      }
    }
});

test("a measured column never walks its cells again and long unmeasured tables stay within bounds", () => {
  const row: Inline[][] = [[{ kind: "text", text: "x" }]];
  const long = Array<Inline[][]>(160000).fill(row);
  expect(tableColumnWidths(row, long, {})).toEqual(tableColumnWidths(row, [row], {}));
  let reads = 0;
  const tracked = new Proxy(row, {
    get(t, k) {
      reads++;
      return Reflect.get(t, k);
    },
  });
  expect(tableColumnWidths(row, [tracked], { 0: 80 })).toEqual([81]);
  expect(reads).toBe(0);
});

test("fractional widths at the minimum leave no horizontal scroll", () => {
  for (const delta of [0.125, 0.25, 0.5, 0.75]) {
    const result = fitTableColumns([TABLE_TEXT_MIN + delta, 80], ["text", "number"], TABLE_TEXT_MIN + 80);
    expect(result).toEqual({ widths: [TABLE_TEXT_MIN, 80], scrolls: false });
  }
});

test("f90586bc67 b275f8ea86 68b67e796e clipped measurements cannot oscillate but content below the cap can shrink", () => {
  for (const cap of [0, 20, 120, 400]) {
    const height = cap + PAST_RULE;
    expect(height).toBeGreaterThan(cap);
    for (const measured of [0, cap / 2, cap, height, height + 1, Infinity, Number.NaN])
      for (const folded of [true, false]) {
        const next = keptHeightAfter(height, measured, folded, cap);
        if (Number.isFinite(measured) && measured !== height && (!folded || measured < cap || measured > height)) {
          expect(next).toBe(measured);
          expect(keptHeightAfter(measured, measured, folded, cap)).toBeNull();
        } else expect(next).toBeNull();
      }
  }
});

test("4cb604effe 72be7d711e final measurements and open tools survive remounts until the oldest key is dropped", () => {
  forgetKeptSizes();
  try {
    for (let i = 0; i < MAX_KEPT; i++) keepSize(String(i), i);
    keepSize("0", 999);
    const widths = { 0: 80 };
    keepColumns("table", widths);
    widths[0] = 1;
    keepOpen("tools", true);
    expect(keptSize("0")).toBe(999);
    expect(keptSize("1")).toBeUndefined();
    expect(keptSize("2")).toBeUndefined();
    for (let i = 3; i < MAX_KEPT; i++) expect(keptSize(String(i))).toBe(i);
    expect(keptColumns("table")).toEqual({ 0: 80 });
    expect(keptOpen("tools")).toBe(true);
  } finally {
    forgetKeptSizes();
  }
});

test("72be7d711e the first posted view survives later run changes, only fresh work is adopted", () => {
  for (let i = 0; i < 30; i++) {
    const id = `turn-${i}`;
    const call = {
      kind: "call" as const,
      id,
      tool: "shell",
      connector: null,
      detail: null,
      code: null,
      output: [],
      running: true,
    };
    const work = [call];
    rememberTurn(id, { work, at: 0 });
    const first = keptTurn(id, id, 8000);
    expect(first?.items).toEqual(toolItemsLive(work, true));
    expect(recentTurn(id, 8001)).toBeNull();
    const updated = [{ ...call, output: [{ stream: "stdout" as const, text: "updated" }] }];
    rememberTurn(id, { work: updated, at: 8002 });
    expect(recentTurn(id, 8003)?.items).toEqual(toolItemsLive(updated, true));
    expect(keptTurn(id, id, 9000)).toBe(first);
  }
  expect(recentTurn("turn-5", 8003)).toBeNull();
  expect(recentTurn("turn-6", 8003)).not.toBeNull();
});

test("e844442d1d every table with a late loading pill keeps measuring that column", () => {
  for (const span of [
    { kind: "mention", text: "@a" },
    { kind: "link", text: "x", href: "https://example.org" },
    { kind: "channel", name: "c", text: "#c" },
    { kind: "id", id: "m", text: "m" },
    { kind: "text", text: "plain" },
  ] as const)
    for (const n of [0, 1, 7]) {
      const rows: Inline[][][] = Array.from({ length: 8 }, () => [[]]);
      rows[n] = [[span]];
      expect(tableResolvesLate(rows[0] ?? [], rows.slice(1))).toBe(span.kind !== "text");
    }
});

test("8460d04db0 02553d197b a departed phrase cannot reappear, and an agent alone keeps the line", () => {
  const phrase: PhraseTurn = {
    n: 1,
    since: 300,
    now: ["new", "", "", "", "", "", ""],
    was: ["old", "", "", "", "", "", ""],
  };
  for (const elapsed of [0, 1, PHRASE_FADE_MS - 1, PHRASE_FADE_MS, 10000]) {
    for (const reduced of [true, false])
      expect(leavingWords(phrase, reduced, phrase.since + elapsed)).toBe(
        !reduced && elapsed < PHRASE_FADE_MS ? phrase.was : null,
      );
  }
  for (const agents of [1, AGENT_WORDS_MIN - 0.01, AGENT_WORDS_MIN, 300.2]) {
    expect(lineFit({ agents }, false)).toEqual({});
    expect(lineFit({ agents }, true).agents).toBe(agents < AGENT_WORDS_MIN ? null : Math.ceil(agents));
  }
});

test("bf9fdef54a a kept place compensates for displacement in both directions beyond the tolerance", () => {
  for (const delta of [-100, -41, -40, 0, 40, 41, 100])
    for (const extra of [-60, 0, 60]) {
      const target = 200 + delta;
      expect(
        placeCorrection(
          { end: false, key: "k", position: 100, scroll: 200 },
          { scroll: 200 + extra, distanceFromEnd: 800, positionOf: () => 100 + delta },
        ),
      ).toBe(Math.abs(delta - extra) > 40 ? target : null);
    }
});

test("a327a198f7 row padding always cancels out of the vertical gap", () => {
  for (let pad = 0; pad < 40; pad++)
    for (const gap of [0, 2, 7, 18, 40]) {
      const frame = rowFrame(pad, gap);
      expect(frame.marginTop + 2 * frame.paddingVertical + frame.marginBottom).toBe(gap);
    }
});

test("9897738e29 a mention tint's alpha scales with its fade", () => {
  for (let alpha = 0; alpha <= 255; alpha++)
    for (const a of [-1, 0, 0.2, 0.5, 1, 2]) {
      const hex = (v: number) => v.toString(16).padStart(2, "0");
      expect(withOpacity(`#123456${hex(alpha)}`, a)).toBe(
        `#123456${hex(Math.round(alpha * Math.min(1, Math.max(0, a))))}`,
      );
    }
});

test("2a330c6bdd stop provenance and continuation survive a round trip", () => {
  for (const byUserId of [null, "u"])
    for (const byAgentId of [null, "a"])
      for (const code of [null, "run.agent_archived"]) {
        const canceled = { byUserId, byAgentId, code };
        const meta = withContinued({ canceled }, "next");
        expect(stoppedOf(meta)).toEqual({ ...canceled, continuedRunId: "next" });
      }
});

test("the unread list preserves first appearances before and after the author index takes over", () => {
  for (const n of [1, 4, 15, 16, 17, 18, 200]) {
    const names = Array.from({ length: n }, (_, i) => `user-${i}`);
    const rows = [...names, ...names.toReversed(), ...names].map((who, i) => ({
      kind: "message" as const,
      key: String(i),
      who,
    }));
    const unread = unseenBelow([{ key: "start", kind: "message" }, ...rows], "start");
    expect(unread.authors).toEqual(names);
    expect(unread.messages).toBe(3 * n);
  }
});
