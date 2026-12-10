import { describe, expect, test } from "bun:test";
import { meetingBridgeOf } from "../src/start";

// The compose file fills MEETING_BRIDGE_KEY from POSTGRES_PASSWORD in every install (docs/adr/doug-0126-meeting-bot.md,
// addendum 2026-12-10): a short one leaves the bot off and the app starting.
describe("meetingBridgeOf", () => {
  const warned: unknown[] = [];
  const log = { warn: (...args: unknown[]) => void warned.push(args) };
  const url = ["http://meeting-egress:8090"];

  test("a bridge with an address and a long enough key", () => {
    expect(meetingBridgeOf({ MEETING_BRIDGE_URL: url, MEETING_BRIDGE_KEY: "a".repeat(48) }, log)).not.toBeNull();
  });

  test("none without an address or a key", () => {
    expect(meetingBridgeOf({ MEETING_BRIDGE_URL: undefined, MEETING_BRIDGE_KEY: "a".repeat(48) }, log)).toBeNull();
    expect(meetingBridgeOf({ MEETING_BRIDGE_URL: url, MEETING_BRIDGE_KEY: " " }, log)).toBeNull();
  });

  test("a key under 16 characters leaves it off with a line in the log", () => {
    warned.length = 0;
    expect(meetingBridgeOf({ MEETING_BRIDGE_URL: url, MEETING_BRIDGE_KEY: "curta" }, log)).toBeNull();
    expect(warned).toHaveLength(1);
    expect(JSON.stringify(warned)).not.toContain("curta");
  });
});
