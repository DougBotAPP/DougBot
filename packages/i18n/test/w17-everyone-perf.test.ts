import { describe, expect, test } from "bun:test";
import { EVERYONE_WORD, EVERYONE_WORDS, isEveryoneWord, mentionsEveryone } from "../src/everyone";

describe("everyone mention fast paths", () => {
  test("mentionsEveryone matches all locale words with handle bounds and skips texts without @", () => {
    for (const word of Object.values(EVERYONE_WORD)) {
      expect(mentionsEveryone(`@${word}`)).toBe(true);
      expect(mentionsEveryone(`hi @${word}!`)).toBe(true);
      expect(mentionsEveryone(`@${word.toUpperCase()} please check`)).toBe(true);
      expect(mentionsEveryone(`email@${word}.com`)).toBe(false);
      expect(mentionsEveryone(`prefix@${word}`)).toBe(false);
      expect(mentionsEveryone(`@${word}extra`)).toBe(false);
      expect(mentionsEveryone(`${word} without at-sign`)).toBe(false);
    }
    expect(mentionsEveryone("normal message with no mention at all")).toBe(false);
    expect(mentionsEveryone("mentioning @alice and @bob only")).toBe(false);
  });

  test("isEveryoneWord uses Set lookup case-insensitively across all configured words", () => {
    for (const word of EVERYONE_WORDS) {
      expect(isEveryoneWord(word)).toBe(true);
      expect(isEveryoneWord(word.toUpperCase())).toBe(true);
    }
    expect(isEveryoneWord("")).toBe(false);
    expect(isEveryoneWord("alice")).toBe(false);
    expect(isEveryoneWord("everyone-else")).toBe(false);
  });
});
