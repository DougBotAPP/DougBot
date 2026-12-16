import { describe, expect, test } from "bun:test";
import {
  resetVoiceReview,
  setVoiceReviewValue,
  voiceReviewDraft,
  voiceReviewFieldState,
  voiceReviewParts,
  voiceReviewResult,
} from "../src/lib/voice-review";

const said = "Manda 2 caixas para a Marina por R$ 50 às 15h";
const at = (draft: ReturnType<typeof voiceReviewDraft>, kind: string) => draft.facts.findIndex((f) => f.kind === kind);

describe("voice review", () => {
  test("a field per fact, each holding what was said, and the words around them", () => {
    const draft = voiceReviewDraft(`  ${said} `);
    expect(draft.said).toBe(said);
    expect(draft.facts.map((f) => f.kind)).toEqual(["quantity", "name", "price", "time"]);
    expect(Object.values(draft.values)).toEqual(["2 caixas", "Marina", "R$ 50", "15h"]);
    expect(voiceReviewParts(draft).slice(0, 2)).toEqual([
      { key: "t0", text: "Manda " },
      { key: "f6", fact: 0 },
    ]);
  });

  test("nothing changed goes as said, with no fixes", () => {
    const draft = voiceReviewDraft(said);
    expect(voiceReviewResult(draft)).toEqual({
      ok: true,
      result: { text: said, review: { said, fixes: [] }, changes: [] },
    });
  });

  test("the corrected words are the text, and the fixes say what changed", () => {
    let draft = voiceReviewDraft(said);
    draft = setVoiceReviewValue(draft, at(draft, "price"), "R$ 500");
    draft = setVoiceReviewValue(draft, at(draft, "name"), "Mariana");
    expect(voiceReviewFieldState(draft, at(draft, "price"))).toBe("fixed");
    expect(voiceReviewFieldState(draft, at(draft, "time"))).toBe("said");
    const out = voiceReviewResult(draft);
    expect(out.ok && out.result.text).toBe("Manda 2 caixas para a Mariana por R$ 500 às 15h");
    expect(out.ok && out.result.changes).toEqual([
      { kind: "name", from: "Marina", to: "Mariana" },
      { kind: "price", from: "R$ 50", to: "R$ 500" },
    ]);
    expect(voiceReviewResult(resetVoiceReview(draft))).toMatchObject({ ok: true, result: { changes: [] } });
  });

  test("an emptied field or no words can't go", () => {
    const draft = voiceReviewDraft(said);
    const emptied = setVoiceReviewValue(draft, 0, "  ");
    expect(voiceReviewFieldState(emptied, 0)).toBe("empty");
    expect(voiceReviewResult(emptied)).toEqual({ ok: false, why: "empty" });
    expect(voiceReviewResult(voiceReviewDraft("   "))).toEqual({ ok: false, why: "nothing" });
  });

  test("the workspace's names are fields wherever they are said", () => {
    const draft = voiceReviewDraft("pede pra rosa revisar", ["Rosa"]);
    expect(draft.facts.map((f) => [f.kind, f.text])).toEqual([["name", "rosa"]]);
  });
});
