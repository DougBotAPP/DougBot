import { describe, expect, test } from "bun:test";
import { array, bool, forAll, int, tuple } from "@dougbot/ui/testing/property";
import { ApiError } from "../src/api/http";
import { reviewById } from "../src/video-reviews/tabs";
import type { VideoReviewSummary } from "../src/video-reviews/types";
import { linkedReviewIds, reviewLinksIn, reviewWords, timecode, voiceFailure } from "../src/video-reviews/words";

const ORG = "0198a4b2-1111-7aaa-8bbb-123456789abc";
const R1 = "00148f70-2e9f-4ee2-a508-14b26906c861";
const R2 = "0198a4b2-2222-7aaa-8bbb-123456789abc";

describe("video review words", () => {
  test("a message's review links, each once, in order", () => {
    const body = `Pronto! https://dougbot.app/org/${ORG}/review/${R1} e a outra (https://dougbot.app/org/${ORG}/review/${R2}). De novo: https://dougbot.app/org/${ORG}/review/${R1}`;
    expect(reviewLinksIn(body)).toEqual([
      { orgId: ORG, reviewId: R1 },
      { orgId: ORG, reviewId: R2 },
    ]);
    expect(reviewLinksIn(`https://dougbot.app/org/${ORG}/review`)).toEqual([]);
    expect(reviewLinksIn(`https://dougbot.app/org/${ORG}/review/${R1}x`)).toEqual([]);
  });

  test("Portuguese for any pt, English otherwise", () => {
    expect(reviewWords("pt-BR").open).toBe("Revisar");
    expect(reviewWords("es").open).toBe("Review");
    expect(timecode(83_400)).toBe("1:23.4");
  });

  test("a refused voice note says why, in each language, and leaves other failures alone", () => {
    const refused = (code: string) => new ApiError(422, code, "x");
    const pt = reviewWords("pt-BR");
    expect(voiceFailure(pt, refused("video_review.no_words"))).toBe(pt.voiceNoWords);
    expect(voiceFailure(pt, refused("video_review.empty_note"))).toBe(pt.voiceEmpty);
    expect(voiceFailure(pt, refused("video_review.too_large"))).toBe(pt.voiceTooLong);
    expect(voiceFailure(reviewWords("en"), refused("video_review.no_speech"))).toBe(reviewWords("en").voiceOff);
    expect(pt.voiceNoWords).not.toBe(pt.failed);
    expect(voiceFailure(pt, refused("validation.failed"))).toBeNull();
    expect(voiceFailure(pt, new Error("net"))).toBeNull();
    expect(voiceFailure(pt, null)).toBeNull();
  });
});

test("210cd4c052 linked cards follow the first occurrence and append the decision at most once", () => {
  forAll(tuple(array(tuple(bool, int(0, 9), bool)), int(0, 10)), ([rows, decision]) => {
    const id = (i: number) => R1.slice(0, -2) + String(i).padStart(2, "0");
    const text = rows.map(([mine, i, bad]) => `/org/${mine ? ORG : R2}/review/${id(i)}${bad ? "x" : ""}`).join(" ");
    const valid = rows.filter(([, , bad]) => !bad);
    const expected = valid
      .filter(([, value], i) => valid.findIndex(([, n]) => n === value) === i)
      .map(([mine, i]) => ({ orgId: mine ? ORG : R2, reviewId: id(i) }));
    const links = reviewLinksIn(text);
    expect(links).toEqual(expected);
    const local = expected.filter((r) => r.orgId === ORG).map((r) => r.reviewId);
    expect(linkedReviewIds(links, ORG, null)).toEqual(local);
    expect(linkedReviewIds(links, ORG, { videoReview: { id: id(decision) } })).toEqual([
      ...new Set([...local, id(decision)]),
    ]);
  });
});

test("cards resolve only against the supplied snapshot, retaining its first match across repeated lookups", () => {
  forAll(array(int(0, 35), { min: 30, max: 80 }), (ids) => {
    const rows = ids.map((id) => ({ id: String(id) }) as VideoReviewSummary);
    for (const list of [rows, rows.toReversed(), rows.slice(4), []]) {
      for (const id of ["absent", ...new Set(ids.map(String))]) {
        expect(reviewById(list, id)).toBe(list.find((r) => r.id === id));
      }
    }
  });
});
