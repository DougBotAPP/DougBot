import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/** A late reply's "Ver" on the phone (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-22). */
const src = readFileSync(new URL("../../src/features/chat/LateReply.tsx", import.meta.url), "utf8");

test('the sheet is titled with the session\'s own name or the day it began, not "Sessões anteriores"', () => {
  expect(src).toContain("(session && sessionTitle(session)) ??");
  expect(src).toContain("new Date(home.startedAt)");
  expect(src).toContain("<SheetTitle title={title} />");
});

test("a card's week toast wraps to a second line, so its date at the end always shows", () => {
  const toast = readFileSync(new URL("../../src/ui/Toast.tsx", import.meta.url), "utf8");
  const board = readFileSync(new URL("../../src/features/portal/PlanBoard.tsx", import.meta.url), "utf8");
  expect(toast).toContain("numberOfLines={item.lines ?? 1}");
  expect(board).toContain("lines: 2,");
});
