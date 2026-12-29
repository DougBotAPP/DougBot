import { expect, test } from "bun:test";
import { buildRows, dayInView, hangsUnder, keepSameRows } from "../../src/features/chat/logic";
import { sessionFloor } from "../../src/features/chat/sessions-logic";
import { message } from "./fixtures";

test("70b0f28f05: only equal fields retain a row, even across a move or an undefined optional value", () => {
  for (const size of [1, 4, 50]) {
    const old = Array.from({ length: size }, (_, i) => ({ key: String(i), before: undefined }));
    expect(
      keepSameRows(
        old,
        old.map((r) => ({ ...r })),
      ),
    ).toBe(old);
    const reversed = keepSameRows(
      old,
      old.toReversed().map((r) => ({ ...r })),
    );
    for (const [i, r] of reversed.entries()) expect(r).toBe(old[size - 1 - i]);
    const changed = old.map(({ key }) => ({ key, after: undefined }));
    const next = keepSameRows<{ key: string; before?: undefined; after?: undefined }>(old, changed);
    for (const [i, r] of next.entries()) expect(r).toBe(changed[i]);
  }
});

test("de5556f61e: floating day follows the smallest dated index in any view order and stays stable within a day", () => {
  const prev = new Date(2026, 1, 2, 12).toISOString();
  const dates = [1, 2, 3].map((d) => new Date(2026, 1, d, 10).toISOString());
  for (const first of [true, false])
    for (let i = 0; i < 3; i++)
      for (const reverse of [true, false]) {
        const list = dates.map((iso, j) => ({ index: ((j + 3 - i) % 3) + 2, item: { kind: "day", iso } }));
        list.push({ index: first ? 0 : 1, item: { kind: "run", iso: prev } });
        expect(dayInView(reverse ? list.reverse() : list, prev)).toBe(first ? null : i === 1 ? prev : dates[i]);
      }
});

test("5896f5641e: every grouped row points to its predecessor and attachments or reactions end the bubble run", () => {
  for (const count of [2, 3, 50]) {
    const list = Array.from({ length: count }, (_, i) => message({ id: String(i).padStart(3, "0") }));
    const rows = buildRows(list).filter((r) => r.kind === "message");
    for (const [i, r] of rows.entries()) {
      expect(r.above).toBe(list[i - 1]);
      expect(Boolean(r.continued)).toBe(i < count - 1);
      expect(hangsUnder(r.message, false, [], null)).toBe(false);
      expect(hangsUnder({ ...r.message, meta: { artifacts: [{ id: "file" }] } }, false, [], null)).toBe(true);
      expect(hangsUnder(r.message, false, [{ reaction: "+1", count: 1, userIds: ["u"] }], null)).toBe(true);
    }
  }
});

test("reopening scrolls back to the earliest carried message even with mixed timestamp precision", () => {
  const first = "2026-03-01T10:00:00.000Z";
  for (const digits of ["000001", "000002", "000100", "001000"]) {
    const later = `2026-03-01T10:00:00.${digits}Z`;
    expect(sessionFloor({ startedAt: later, spans: [{ from: first, until: later }] })).toBe(first);
  }
});
