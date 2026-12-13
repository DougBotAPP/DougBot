import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { endsInText, stampRoom } from "../../src/features/chat/logic";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

describe("the room a bubble leaves for its time", () => {
  test("is the time's own characters with no breaking space, so the time never splits across two lines", () => {
    const room = stampRoom("5:16 PM", false);
    expect(room).toContain("5:16 PM");
    expect(room).not.toMatch(/ /);
    expect(room.startsWith(" ")).toBe(true);
  });

  test("a mark takes more, a 24-hour time less", () => {
    expect(stampRoom("18:12", true).length).toBeGreaterThan(stampRoom("18:12", false).length);
    // The mark of where it came in from (WhatsApp) before the time takes its room too, alone in a DM's bubble.
    expect(stampRoom("18:12", true, true).length).toBeGreaterThan(stampRoom("18:12", true).length);
    expect(stampRoom("", false, true).trim()).toBe("");
    expect(stampRoom("", false, true).length).toBeGreaterThan(stampRoom("", false).length);
    expect(stampRoom("18:12", false).length).toBeLessThan(stampRoom("5:16 PM", false).length);
  });
});

describe("where a text ends", () => {
  test("a line of text gets the time beside it; a card, a table or a fold gets it underneath", () => {
    expect(endsInText("Olá")).toBe(true);
    expect(endsInText("- um\n- dois")).toBe(true);
    expect(endsInText("> citado")).toBe(true);
    expect(endsInText("Antes\n\n```\nconst x = 1;\n```")).toBe(false);
    expect(endsInText("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(false);
  });

  test("a list item's words are as wide as they are, so a bubble sized to them is not zero wide", () => {
    expect(src("features/chat/MessageText.tsx")).toContain("bulletText: { flexShrink: 1 }");
  });
});

describe("a bubble's time over the corner of its last line", () => {
  const row = src("features/chat/MessageRow.tsx");
  const text = src("features/chat/MessageText.tsx");

  test("the words and the time are not a wrapping row: a wrap decided in a second pass cut the time off", () => {
    const at = row.indexOf("  bubbleLine:");
    expect(at).toBeGreaterThan(-1);
    const rule = row.slice(at, row.indexOf("\n", at));
    expect(rule).toContain('position: "relative"');
    expect(rule).not.toContain("flexWrap");
    // The wrapping row stays only for a text that ends in a card or a table.
    expect(row).toContain("stampBeside ? styles.bubbleLine : styles.bubbleLineRow");
    expect(row).toMatch(/stampCorner: \{\s+position: "absolute",\s+right: 0,\s+bottom: 1/);
  });

  test("the time's box grows with the text size instead of cutting the time off at 16 points", () => {
    const row = src("features/chat/MessageRow.tsx");
    for (const name of ["stamp", "stampCorner", "meTime"]) {
      const at = row.indexOf(`  ${name}:`);
      expect(at).toBeGreaterThan(-1);
      const rule = row.slice(at, row.indexOf("},", at));
      expect(rule).toContain("minHeight: 16");
      expect(rule).not.toMatch(/[^n]height: 16/);
    }
  });

  test("every bubble that wears a time gives its words the room for it", () => {
    expect(row).toContain("room={theirRoom}");
    expect(row).toContain('stampRoom(myStamp ? when.time(m.createdAt) : "", myStamp, myMark)');
    expect(row).toContain("const stampBeside = Boolean(body) && endsInText(body);");
    expect(src("features/me/ChatLookPage.tsx")).toContain("stampRoom(line.time, false)");
  });

  test("the room is invisible and hidden from a screen reader", () => {
    // Not `transparent`: Android draws a fully transparent text in its default color.
    expect(text).toContain('room: { color: "rgba(0,0,0,0.004)" }');
    expect(text).not.toContain('color: "transparent"');
    expect(text).toContain('importantForAccessibility="no"');
  });
});

describe("the password field", () => {
  test("says what it is when empty, not only to a screen reader", () => {
    expect(src("ui/auth/PasswordField.tsx")).toContain("placeholder={label}");
  });
});
