import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The phone's storage helper over SecureStore, held in memory here.
const kept = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  getItemAsync: async (key: string) => kept.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void kept.set(key, value),
  deleteItemAsync: async (key: string) => void kept.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));

const src = (file: string) => readFileSync(join(import.meta.dir, "../../src", file), "utf8");

/**
 * "Hoje"'s sheet of what stopped (a self-hosted test of 5 December 2026): the × on its only notice took the notice and
 * left an empty sheet over a dimmed screen, since only the card heard its own closing.
 */
describe("the sheet of what stopped", () => {
  test("a closing is kept on the phone, read back at once and heard by whoever counts the notices", async () => {
    const { closedNotices, forgetClosedNotices, keepClosedNotices, noticeClosed, subscribeClosedNotices } =
      await import("../../src/features/shared/closed-notices");
    let heard = 0;
    const stop = subscribeClosedNotices(() => heard++);
    keepClosedNotices("outages-dismissed", ["mac:1", "mac:2"]);
    expect(closedNotices("outages-dismissed")).toEqual(["mac:1", "mac:2"]);
    expect(heard).toBe(1);
    // What is over is forgotten, and nothing is said when nothing changes.
    forgetClosedNotices("outages-dismissed", new Set(["mac:2"]));
    forgetClosedNotices("outages-dismissed", new Set(["mac:2"]));
    expect(closedNotices("outages-dismissed")).toEqual(["mac:2"]);
    expect(heard).toBe(2);
    // The house's notice, closed only until the app opens again, is said the same way.
    noticeClosed();
    expect(heard).toBe(3);
    stop();
  });

  test("the sheet closes with its last notice, and every notice in it says its closing", () => {
    const line = src("features/chats/StoppedLine.tsx");
    const sheet = line.slice(line.indexOf("function StoppedSheet()"));
    expect(sheet).toContain("const nothing = useStoppedParts().parts.length === 0;");
    expect(sheet).toContain("if (nothing) sheet.close();");
    expect(line).toContain("useNoticeClosings();");
    expect(src("features/agents/HouseTexts.tsx")).toContain("noticeClosed();");
    for (const file of ["features/ai/AiLimitNotices.tsx", "features/outages/OutageNotice.tsx"])
      expect(src(file)).toContain("keepClosedNotices(");
  });
});
