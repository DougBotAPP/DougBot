import { describe, expect, test } from "bun:test";
import type { DougCentralDecision, DougCentralOverview, DougCentralWorkspace } from "../src/lib/doug-central";
import {
  approveNeedsConfirm,
  briefingSeconds,
  centralFollowUps,
  clockOf,
  decisionPlace,
  delegateGroups,
  dougCentralClientId,
  dougCentralCounts,
  dougIsDimmed,
  dougIsLive,
  dougPulse,
  showsDougCentralEntry,
  startsInDougCentral,
  targetNeedsConfirm,
  targetOrgIds,
  withDougColor,
} from "../src/lib/doug-central-view";

const ws = (over: Partial<DougCentralWorkspace> & Pick<DougCentralWorkspace, "orgId">): DougCentralWorkspace => ({
  name: over.orgId,
  logo: null,
  color: "green",
  colorChosen: false,
  standing: "active",
  state: "ok",
  canTalk: true,
  doug: { agentId: "a", name: "Doug", handle: "doug", dmChannelId: "dm" },
  activity: { working: 0, open: 0, dougWorking: false },
  decisions: 0,
  unread: 0,
  waiting: 0,
  lastMessage: null,
  ...over,
});

const decision = (over: Partial<DougCentralDecision> & Pick<DougCentralDecision, "orgId" | "targetId">) =>
  ({
    key: `approval:${over.targetId}`,
    kind: "approval",
    title: "t",
    detail: null,
    outside: false,
    agent: null,
    client: null,
    createdAt: "2026-12-18T10:00:00.000Z",
    dueAt: null,
    risk: "low",
    actions: ["approve", "adjust", "refuse", "delegate"],
    review: false,
    open: { place: "conversation", channelId: "c", threadId: null, messageId: null, link: null },
    ...over,
  }) satisfies DougCentralDecision;

describe("a Doug's pulse", () => {
  test("the most pressing thing first: unreadable, closed, no Doug, decisions, work, unread, quiet", () => {
    expect(dougPulse(ws({ orgId: "a", state: "unavailable", decisions: 3 }))).toEqual({ kind: "unavailable" });
    expect(dougPulse(ws({ orgId: "a", standing: "suspended", decisions: 3 }))).toEqual({ kind: "suspended" });
    expect(dougPulse(ws({ orgId: "a", doug: null, decisions: 3 }))).toEqual({ kind: "noDoug" });
    expect(dougPulse(ws({ orgId: "a", decisions: 2, unread: 5 }))).toEqual({ kind: "decisions", count: 2 });
    expect(dougPulse(ws({ orgId: "a", activity: { working: 3, open: 1, dougWorking: true } }))).toEqual({
      kind: "working",
      count: 3,
    });
    expect(dougPulse(ws({ orgId: "a", activity: { working: 0, open: 0, dougWorking: true } }))).toEqual({
      kind: "dougWorking",
    });
    expect(dougPulse(ws({ orgId: "a", unread: 4 }))).toEqual({ kind: "unread", count: 4 });
    expect(dougPulse(ws({ orgId: "a" }))).toEqual({ kind: "idle" });
  });

  test("live only while it works in an open workspace; dimmed when it can't be acted on", () => {
    const working = { working: 1, open: 1, dougWorking: false };
    expect(dougIsLive(ws({ orgId: "a", activity: working }))).toBe(true);
    expect(dougIsLive(ws({ orgId: "a", activity: working, standing: "hold" }))).toBe(false);
    expect(dougIsLive(ws({ orgId: "a", activity: working, state: "unavailable" }))).toBe(false);
    expect(dougIsDimmed(ws({ orgId: "a" }))).toBe(false);
    expect(dougIsDimmed(ws({ orgId: "a", state: "unavailable" }))).toBe(true);
    expect(dougIsDimmed(ws({ orgId: "a", standing: "deleting" }))).toBe(true);
  });
});

describe("the triage", () => {
  test("only active local memberships contribute follow-ups even when another account has the same ids", () => {
    const item = {
      id: "shared-id",
      agentId: "agent",
      agentName: "Rosa",
      text: "A entrega vence hoje",
      topic: "deadlines",
      channelId: "dm",
      messageId: "message",
      status: "open",
      until: null,
      createdAt: "2026-12-18T10:00:00.000Z",
    } as const;
    const here = { ...ws({ orgId: "a", initiatives: [item] }), source: "here" };
    const groups = centralFollowUps(
      [
        { ...here, source: "another", initiatives: [{ ...item, text: "private" }] },
        here,
        { ...here, orgId: "b", standing: "suspended" },
        { ...here, orgId: "c", standing: "hold" },
        { ...here, orgId: "d", state: "unavailable" },
        { ...here, orgId: "lost" },
        { ...ws({ orgId: "legacy" }), source: "here" },
      ],
      "here",
      new Set(["a", "b", "c", "d", "legacy"]),
    );
    expect(groups).toEqual([{ orgId: "a", name: "a", color: "green", items: [item] }]);
    expect(dougPulse(here)).toEqual({ kind: "followUps", count: 1 });
  });

  test("counts decisions, work in progress, work done and workspaces that didn't answer", () => {
    const overview = {
      workspaces: [ws({ orgId: "a" }), ws({ orgId: "b", state: "unavailable" })],
      decisions: [decision({ orgId: "a", targetId: "1" })],
    };
    const task = { runId: "r", orgId: "a", agent: null, label: null, status: "running" } as never;
    const activity = {
      generatedAt: "",
      workspaces: [
        { orgId: "a", standing: "active", state: "ok", inProgress: [task, task], done: [task], hidden: 0 },
      ] as never,
    };
    expect(dougCentralCounts(overview, activity)).toEqual({ decisions: 1, inProgress: 2, done: 1, unavailable: 1 });
    expect(dougCentralCounts(undefined)).toEqual({ decisions: 0, inProgress: 0, done: 0, unavailable: 0 });
  });

  test("a sensitive decision or one with a draft is confirmed before it's approved", () => {
    expect(approveNeedsConfirm({ risk: "low", review: false })).toBe(false);
    expect(approveNeedsConfirm({ risk: "medium", review: false })).toBe(false);
    expect(approveNeedsConfirm({ risk: "high", review: false })).toBe(true);
    expect(approveNeedsConfirm({ risk: "low", review: true })).toBe(true);
  });

  test("a batch is grouped by workspace, only what can be delegated", () => {
    const groups = delegateGroups(
      [
        decision({ orgId: "a", targetId: "1" }),
        decision({ orgId: "b", targetId: "2" }),
        decision({ orgId: "a", targetId: "3" }),
        decision({ orgId: "b", targetId: "4", actions: ["approve"] }),
      ],
      [
        { orgId: "a", name: "Acme", color: "green" },
        { orgId: "b", name: "Beta", color: "pink" },
      ],
    );
    expect(groups).toEqual([
      { orgId: "a", name: "Acme", color: "green", count: 2 },
      { orgId: "b", name: "Beta", color: "pink", count: 1 },
    ]);
  });

  test("each decision opens where it lives in its own workspace", () => {
    expect(decisionPlace(decision({ orgId: "a", targetId: "1" }))).toEqual({
      kind: "channel",
      orgId: "a",
      channelId: "c",
      threadId: null,
      messageId: null,
    });
    const portal = decision({
      orgId: "a",
      targetId: "2",
      open: { place: "portal", channelId: null, threadId: null, messageId: null, link: "https://x/p/1" },
    });
    expect(decisionPlace(portal)).toEqual({ kind: "portal", orgId: "a", link: "https://x/p/1" });
    const lost = decision({
      orgId: "a",
      targetId: "3",
      open: { place: "conversation", channelId: null, threadId: null, messageId: null, link: null },
    });
    expect(decisionPlace(lost)).toEqual({ kind: "workspace", orgId: "a" });
  });
});

describe("the global command", () => {
  const three = [ws({ orgId: "a" }), ws({ orgId: "b" }), ws({ orgId: "c", canTalk: false })];
  test("sends only to Dougs the person may write to; one Doug goes at once, the rest are confirmed", () => {
    expect(targetOrgIds({ mode: "auto" }, three)).toEqual([]);
    expect(targetOrgIds({ mode: "all" }, three)).toEqual(["a", "b"]);
    expect(targetOrgIds({ mode: "one", orgId: "c" }, three)).toEqual([]);
    expect(targetOrgIds({ mode: "several", orgIds: ["b", "c"] }, three)).toEqual(["b"]);
    expect(targetNeedsConfirm({ mode: "one", orgId: "a" })).toBe(false);
    expect(targetNeedsConfirm({ mode: "auto" })).toBe(true);
    expect(targetNeedsConfirm({ mode: "several", orgIds: [] })).toBe(true);
    expect(targetNeedsConfirm({ mode: "all" })).toBe(true);
  });

  test("every press has its own idempotency key", () => {
    const keys = new Set(Array.from({ length: 20 }, () => dougCentralClientId()));
    expect(keys.size).toBe(20);
  });
});

describe("colors, the round and where the app opens", () => {
  test("a picked color shows at once; the default gives the card back its own", () => {
    const overview = {
      workspaces: [ws({ orgId: "a", color: "green" }), ws({ orgId: "b", color: "pink" })],
      decisions: [],
      prefs: { enabled: true, offerDismissed: false, startHere: false, shouldOffer: false },
      generatedAt: "",
    } satisfies DougCentralOverview;
    const blue = withDougColor(overview, "b", "blue");
    expect(blue.workspaces.map((w) => [w.color, w.colorChosen])).toEqual([
      ["green", false],
      ["blue", true],
    ]);
    expect(withDougColor(blue, "b", null).workspaces[1]?.colorChosen).toBe(false);
    expect(withDougColor(undefined, "b", "blue")).toBeUndefined();
  });

  test("the round's length read aloud, as a clock", () => {
    expect(briefingSeconds({ chapters: [{ text: "um dois três quatro cinco" } as never] })).toBe(2);
    expect(briefingSeconds(undefined)).toBe(0);
    expect(clockOf(0)).toBe("0:00");
    expect(clockOf(65)).toBe("1:05");
  });

  test("the entry shows on a server that has it with two workspaces, and the app starts there only by choice", () => {
    const prefs = { enabled: false, offerDismissed: false, startHere: false, shouldOffer: true };
    const one = [{ id: "a", name: "A", role: "owner" as const }];
    const two = [...one, { id: "b", name: "B", role: "member" as const }];
    expect(showsDougCentralEntry({ organizations: two })).toBe(false);
    expect(showsDougCentralEntry({ organizations: one, dougCentral: prefs })).toBe(false);
    expect(showsDougCentralEntry({ organizations: two, dougCentral: prefs })).toBe(true);
    expect(showsDougCentralEntry({ organizations: one, dougCentral: { ...prefs, enabled: true } })).toBe(true);
    expect(startsInDougCentral({ organizations: two, dougCentral: { ...prefs, enabled: true } })).toBe(false);
    expect(startsInDougCentral({ organizations: two, dougCentral: { ...prefs, enabled: true, startHere: true } })).toBe(
      true,
    );
    expect(startsInDougCentral({ organizations: one, dougCentral: { ...prefs, enabled: true, startHere: true } })).toBe(
      false,
    );
    expect(startsInDougCentral({ organizations: two, dougCentral: { ...prefs, startHere: true } })).toBe(false);
  });
});
