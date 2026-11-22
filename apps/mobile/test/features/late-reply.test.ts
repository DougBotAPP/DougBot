import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/** A late reply's "Ver" on the phone (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-22). */
const src = readFileSync(new URL("../../src/features/chat/LateReply.tsx", import.meta.url), "utf8");

test('the sheet is titled with the session\'s own name or the day it began, not "Sessões anteriores"', () => {
  expect(src).toContain("(session && sessionTitle(session)) ??");
  expect(src).toContain("new Date(home.startedAt)");
  expect(src).toContain("<SheetTitle title={title} />");
});
