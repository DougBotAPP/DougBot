import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The card in Gestão and its task draw the work as the conversation did
// (docs/adr/doug-0200-the-card-looks-like-the-chat.md), on the phone with the same pieces as its chat.

const read = (path: string) => readFileSync(join(import.meta.dir, "../../src/features", path), "utf8");

describe("a card's work on the phone", () => {
  test("the card and the task read the sheet, and draw it with the chat's own parts", () => {
    for (const screen of ["portal/CardScreen.tsx", "issues/IssueScreen.tsx"]) {
      expect(read(screen)).toContain("readCardSheet(");
      expect(read(screen)).toContain("<CardSheet pieces={sheet}");
    }
    expect(read("blocks/CardSheet.tsx")).toMatch(/import \{[^}]*\bPart\b[^}]*\} from "\.\/SpecBlock"/);
  });

  test("a sheet has buttons of its own, so it is never inside one: Editar stands beside the label", () => {
    const card = read("portal/CardScreen.tsx");
    expect(card).toMatch(/\{sheet && changes && draft === null \? \(\s*<EditPill/);
    const box = card.slice(card.indexOf(") : sheet ? ("), card.indexOf("<CardSheet pieces={sheet}"));
    expect(box).not.toContain("Pressable");
  });

  test("a script's title and its controls wrap: nothing is squeezed or cut at the card's edge", () => {
    const styles = read("blocks/SpecBlock.tsx");
    for (const row of ["tlNameRow", "tlControls"])
      expect(new RegExp(`\\b${row}: \\{[^}]*flexWrap: "wrap"`).test(styles)).toBe(true);
  });
});
