import { expect, test } from "bun:test";
import { type ConversationSession, inCurrentSession, inSpan, sessionOfRun } from "../src/conversation/types";
import { reopenedLocally, sessionRootKey } from "../src/lib/session-tabs";

const time = (us: number) => `2026-02-01T10:00:00.${String(us).padStart(6, "0")}Z`;
const row = (id: string, us: number, continuesId: string | null = null): ConversationSession => ({
  id,
  continuesId,
  startedAt: time(us),
  endedAt: time(999),
  current: false,
  title: null,
  messages: 1,
  heldRunIds: [],
  spans: [],
});

test("f67c2f7221 a fork keeps the first continuation at database precision in any order", () => {
  for (const a of [1, 2, 998])
    for (const b of [1, 2, 998]) {
      const parent = row("root", 0);
      const one = row("a", a, "root");
      const two = row("b", b, "root");
      const pending = { ...row("pending", 0, "root"), pending: true };
      for (const input of [
        [parent, one, two, pending],
        [pending, two, one, parent],
      ]) {
        expect(sessionRootKey(one, input)).toBe(a <= b ? "root" : "a");
        expect(sessionRootKey(two, input)).toBe(a <= b ? "b" : "root");
        expect(sessionRootKey(pending, input)).toBe("root");
      }
    }
});

test("11eea46698 revisiting carried history alone never spends another stretch of the preview", () => {
  for (let n = 1; n <= 8; n++) {
    const spans = Array.from({ length: n }, (_, i) => ({ from: time(i), until: time(i + 1) }));
    const target = { ...row("old", 100), spans, ownMessages: 0, messages: n };
    expect(reopenedLocally([target], target, time(1000)).spans).toEqual(spans);
  }
});

test("24e90026d1 a tied cut assigns held work to the same visit in the preview and run lookup", () => {
  const a = { ...row("a", 999), heldRunIds: ["past"] };
  const b = { ...row("b", 999), heldRunIds: ["past", "new"] };
  const c = { ...row("c", 999), heldRunIds: ["past", "new", "later"] };
  for (const visits of [
    [c, b, a],
    [a, c, b],
    [b, a, c],
  ]) {
    for (const [target, run] of [
      [a, "new"],
      [b, "later"],
    ] as const) {
      expect(sessionOfRun(visits, run)?.id).toBe(target.id);
      expect(reopenedLocally(visits, target, time(1000)).spans.at(-1)?.late).toEqual([run]);
    }
  }
});

test("c35255276d carried and current history compare older millisecond values with exact cuts", () => {
  for (const i of [0, 1, 999, 1000, 1001, 1999, 2000]) {
    const exact = time(i);
    const saved = new Date(exact).toISOString();
    for (const createdAt of [saved, exact]) {
      const t = createdAt === saved ? Math.floor(i / 1000) * 1000 : i;
      expect(inCurrentSession({ createdAt }, row("a", 1))).toBe(t >= 1);
      expect(inSpan({ createdAt }, { from: time(1), until: time(1001) })).toBe(t >= 1 && t < 1001);
      expect(
        inSpan({ createdAt }, { from: new Date(time(0)).toISOString(), until: new Date(time(1000)).toISOString() }),
      ).toBe(t < 1000);
    }
  }
});

test("24e90026d1 the first session can start with a reply that arrived after it closed", () => {
  const next = { ...row("next", 999), heldRunIds: ["run"] };
  for (const us of [998, 999, 1000, 2000]) {
    const initial = { ...row("initial", us), id: null };
    for (const visits of [
      [next, initial],
      [initial, next],
    ]) {
      expect(sessionOfRun(visits, "run")?.id).toBeNull();
      expect(reopenedLocally(visits, initial, time(3000)).spans[0]?.late).toEqual(["run"]);
    }
  }
});
