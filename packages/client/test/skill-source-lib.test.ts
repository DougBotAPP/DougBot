import { expect, test } from "bun:test";
import { skillSourceKey } from "../src/lib/skills";

test("a Doug team house skill says whose it is, never that it was written here", () => {
  expect(skillSourceKey({ source: "manual", sourceUrl: null, house: true })).toBe("house");
  expect(skillSourceKey({ source: "manual", sourceUrl: null })).toBe("manual");
  expect(skillSourceKey({ source: "url", sourceUrl: "https://github.com/acme/skills", house: false })).toBe("github");
  expect(skillSourceKey({ source: "url", sourceUrl: "https://example.com/s.zip" })).toBe("url");
});
