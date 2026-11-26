import { describe, expect, test } from "bun:test";
import type { AppNotification } from "../src/api/types";
import { openTarget } from "../src/lib/notifications";
import { labShape } from "../src/lib/simple-mode";

/* The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26). */

describe("labShape", () => {
  test("a team's workspace gets it by default, Modo Dev keeps the full app", () => {
    expect(labShape({ mode: "team", chatPrefs: {} })).toBe(true);
    expect(labShape({ mode: "team", chatPrefs: { advanced: false } })).toBe(true);
    expect(labShape({ mode: "team", chatPrefs: { advanced: true } })).toBe(false);
  });
  test("a personal workspace and a server from before the choice keep their own", () => {
    expect(labShape({ mode: "personal", chatPrefs: {} })).toBe(false);
    expect(labShape({ mode: "team" })).toBe(false);
    expect(labShape(null)).toBe(false);
  });
});

const notice = (kind: string, source: Record<string, string>, agent = "a1") =>
  ({
    id: "n1",
    kind,
    waiting: true,
    actors: [{ type: "agent", id: agent }],
    count: 1,
    source,
    latest: {},
  }) as unknown as AppNotification;

describe("an approval's notice in the lab's shape opens the conversation with its card", () => {
  test("in the agent's DM, at the card", () => {
    const n = notice("approval", { dmId: "d1", messageId: "m1", approvalId: "ap1" });
    expect(openTarget(n, { inConversation: true })).toEqual({
      to: "/org/$orgId/dm/agent/$agentId",
      params: { agentId: "a1" },
      search: { m: "m1" },
    });
  });
  test("in a group, at the card", () => {
    const n = notice("approval", { channelId: "c1", messageId: "m2", approvalId: "ap1" });
    expect(openTarget(n, { inConversation: true })).toEqual({
      to: "/org/$orgId/c/$channelId",
      params: { channelId: "c1" },
      search: { m: "m2" },
    });
  });
  test("an agent's proposal opens its DM", () => {
    expect(openTarget(notice("proposal_waiting", {}), { inConversation: true })).toEqual({
      to: "/org/$orgId/dm/agent/$agentId",
      params: { agentId: "a1" },
    });
  });
  test("outside it, the approvals page as before", () => {
    const n = notice("approval", { dmId: "d1", messageId: "m1", approvalId: "ap1" });
    expect(openTarget(n)).toEqual({ to: "/org/$orgId/approvals", search: { open: "ap1" } });
  });
});
