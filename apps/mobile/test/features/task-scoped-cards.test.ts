import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A file of the app's chat, as text: the screen and its cards need the whole app around them to render. */
const source = (path: string) => readFileSync(join(import.meta.dir, "../../src/features/chat", path), "utf8");

describe("a card holds its task, never the conversation (docs/adr/doug-0152-task-scoped-cards.md)", () => {
  test("the working line stays beside a waiting card's bar", () => {
    const screen = source("ChatScreen.tsx");
    const at = screen.indexOf("const workLine: ComponentProps<typeof WorkingLine> | null =");
    const gate = screen.slice(at, screen.indexOf("? {", at));
    expect(gate).toContain("member");
    expect(gate).not.toContain("awayAsk");
    expect(gate).not.toContain("waitingFirst");
  });

  test("calm chat's question opens its free answer on the card, and the hint says only a quote answers it", () => {
    const cards = source("cards.tsx");
    const calm = cards.slice(cards.indexOf("function CalmQuestion("), cards.indexOf("// ── Thread link"));
    expect(calm).toContain("onPress={onWrite}");
    expect(calm).toContain('t(choices.length > 0 ? "ask.otherAnswer" : "question.answer")');
    expect(calm).toContain('{t("question.answerHere")}');
    expect(cards).toContain("onWrite={write}");
  });
});
