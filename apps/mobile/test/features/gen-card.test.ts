import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aspectRatio } from "@dougbot/client/lib/generation-look";
import { genCardWidth } from "../../src/features/files/gen-card-logic";

const read = (path: string) => readFileSync(join(import.meta.dir, "../..", path), "utf8");

test("a generated picture's card takes the picture's shape, never wider than 320 nor taller than 400", () => {
  expect(aspectRatio("16:9")).toBe(16 / 9);
  expect(aspectRatio("9:16")).toBe(9 / 16);
  expect(aspectRatio("auto")).toBe(1);
  expect(aspectRatio(null)).toBe(1);
  // A wide picture on a phone's column: the column, up to 320.
  expect(genCardWidth(300, 16 / 9)).toBe(300);
  expect(genCardWidth(500, 16 / 9)).toBe(320);
  // A tall one: as wide as 400 high allows, but never so narrow its foot can't fit.
  const tall = genCardWidth(500, 9 / 16);
  expect(tall).toBe(264);
  expect(tall / (9 / 16)).toBeLessThanOrEqual(470);
  // Before the column is measured, a message's picture width.
  expect(genCardWidth(0, 1)).toBe(300);
});

test("a reply's generations show in the conversation, and a lone generated picture in its frame", () => {
  expect(read("src/features/chat/MessageRow.tsx")).toContain("<GenerationsInReply message={m} />");
  // The reply's link first (its frame from the first frame), the file's details for an older reply.
  expect(read("src/features/files/MessageFiles.tsx")).toContain("only.file.generation ?? only.detail?.generation");
  expect(read("src/features/chat/logic.ts")).toContain("generationLookOf(");
  // Light motion only: loops from `useLoop`, no frame clock, no shader (docs/adr/doug-0147, addendum 2026-12-07).
  const card = read("src/features/files/GenCard.tsx");
  expect(card.match(/useLoop\(/g)).toHaveLength(1);
  expect(card).toContain("useViewability(");
  expect(card).toContain("useLoop(WAVE_MS, visible)");
  expect(card).not.toMatch(/useFrameCallback|RuntimeEffect|Shader|withRepeat\(/);
});
