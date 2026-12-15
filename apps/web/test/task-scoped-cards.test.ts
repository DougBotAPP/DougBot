import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A file of the web app, as text: these parts need the whole channel around them to render. */
const source = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");

describe("a card holds its task, never the conversation (docs/adr/doug-0152-task-scoped-cards.md)", () => {
  test("a run held on a card isn't at work: a new message shows its own 'pensando…' at once", () => {
    const page = source("pages/ChannelPage.tsx");
    const line = page.slice(page.indexOf("const WORKING"), page.indexOf("\n", page.indexOf("const WORKING")));
    expect(line).toContain('"thinking", "queued", "running"');
    expect(line).not.toContain("waiting_approval");
  });

  test("the bar says a waiting card and the work beside it, never one in place of the other", () => {
    const page = source("pages/ChannelPage.tsx");
    const bar = page.slice(page.indexOf("function ActivityBar("), page.indexOf("function InlineWorkLine("));
    // Both the waiting card's segment and the "what waits here" one count the agents at work.
    expect(bar.match(/t\("ask\.bar\.working", \{ count: working\.length \}\)/g)?.length).toBe(2);
    // Under the last message, the ask line and the work line are drawn side by side.
    expect(bar).toContain("askHere &&");
    expect(bar).toContain("(working.length > 0 || (calm && helped)) &&");
    expect(bar).not.toContain("longWorking");
  });

  test("calm chat's question is answered on the card in words, and the hint says only a quote answers it", () => {
    const cards = source("components/ChatCards.tsx");
    const calm = cards.slice(cards.indexOf("function CalmQuestion("), cards.indexOf("export function SecretCard("));
    expect(calm).toContain('t(choices.length > 0 ? "ask.otherAnswer" : "question.answer")');
    expect(calm).toContain("{write.field}");
    expect(calm).toContain('{t("question.answerHere")}');
    expect(cards).not.toContain("question.orAnswerInChat");
  });
});
