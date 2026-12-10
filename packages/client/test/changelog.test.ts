import { describe, expect, test } from "bun:test";
import { CHANGE_BODY_MAX, CHANGELOG, changesByDay, changeWords, dayMark, unseenChanges } from "../src/lib/changelog";

// Novidades are written for people (docs/adr/doug-0166-novidades.md): never commit words, numbers or hashes.
const MACHINE_WORDS = /#\d+|\b[0-9a-f]{7,40}\b|\b(feat|fix|chore|refactor|test)(\(|:)|\bcommit\b|;|—|\bPR\b/;

describe("changelog", () => {
  test("ids are unique and the newest comes first", () => {
    expect(new Set(CHANGELOG.map((e) => e.id)).size).toBe(CHANGELOG.length);
    const dates = CHANGELOG.map((e) => e.date);
    expect(dates).toEqual([...dates].sort().reverse());
    for (const e of CHANGELOG) expect(e.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("every entry speaks both languages in people's words", () => {
    for (const e of CHANGELOG) {
      for (const words of [e.pt, e.en]) {
        const all = [words.title, words.body, words.example ?? ""].join("\n");
        expect(words.title.length).toBeGreaterThan(0);
        expect(words.body.length).toBeGreaterThan(0);
        // Short: one sentence, no wall of text.
        expect(`${e.id}: ${words.body.length <= CHANGE_BODY_MAX}`).toBe(`${e.id}: true`);
        expect(`${e.id}: ${words.title.length <= 48}`).toBe(`${e.id}: true`);
        expect(`${e.id}: ${all.match(MACHINE_WORDS)?.[0] ?? ""}`).toBe(`${e.id}: `);
      }
      if (e.where) expect(e.where.startsWith("/")).toBe(true);
    }
  });

  test("unseen counts what came after the last one seen", () => {
    const [a, b, c] = CHANGELOG;
    if (!a || !b || !c) throw new Error("needs three entries");
    expect(unseenChanges(CHANGELOG, null)).toBe(CHANGELOG.length);
    expect(unseenChanges(CHANGELOG, a.id)).toBe(0);
    expect(unseenChanges(CHANGELOG, c.id)).toBe(2);
    expect(unseenChanges(CHANGELOG, "gone")).toBe(CHANGELOG.length);
  });

  test("groups by day in order and picks the reader's language", () => {
    const days = changesByDay(CHANGELOG);
    expect(days.flatMap((d) => d.entries)).toEqual([...CHANGELOG]);
    expect(new Set(days.map((d) => d.date)).size).toBe(days.length);
    const first = CHANGELOG[0];
    if (!first) throw new Error("empty");
    expect(changeWords(first, "pt-BR")).toBe(first.pt);
    expect(changeWords(first, "es")).toBe(first.en);
  });

  test("a day reads as its short mark", () => {
    expect(dayMark("2026-12-09", "pt-BR")).toBe("09.dez");
    expect(dayMark("2026-12-08", "en")).toBe("08.dec");
    expect(dayMark("2027-02-01", "pt")).toBe("01.fev");
  });
});
