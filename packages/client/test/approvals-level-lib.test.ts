import { expect, test } from "bun:test";
import {
  APPROVALS_LEVELS,
  approvalsLevelOf,
  auditUnasked,
  changesWhenAsks,
  followsWorkspace,
  levelsBefore,
  ownApprovalsCount,
  shownApprovalsLevel,
  undoNeedsReason,
} from "../src/lib/approvals-level";

test("an agent's level: its own, and risky from a server that doesn't say", () => {
  expect(APPROVALS_LEVELS).toEqual(["always", "risky", "never"]);
  expect(approvalsLevelOf({ approvalsLevel: "never" })).toBe("never");
  expect(approvalsLevelOf({})).toBe("risky");
  expect(approvalsLevelOf(undefined)).toBe("risky");
});

test("while a change is on its way the row shows what was asked for", () => {
  const agent = { approvalsLevel: "risky" as const };
  expect(shownApprovalsLevel(agent, { isPending: false, variables: { approvalsLevel: "never" } })).toBe("risky");
  expect(shownApprovalsLevel(agent, { isPending: true, variables: { approvalsLevel: "never" } })).toBe("never");
  // Another field of the agent is being saved: the level stays as saved.
  expect(shownApprovalsLevel(agent, { isPending: true, variables: {} })).toBe("risky");
});

test("the audit marks a call that ran without its card because the agent never asks", () => {
  expect(auditUnasked({ details: { approvalsLevel: "never" } })).toBe(true);
  expect(auditUnasked({ details: { approvalRules: ["r1"] } })).toBe(false);
});

test("an agent follows the workspace only when the server says so, and the own ones are counted", () => {
  expect(followsWorkspace({ approvalsLevelOwn: false })).toBe(true);
  expect(followsWorkspace({ approvalsLevelOwn: true })).toBe(false);
  expect(followsWorkspace({})).toBe(false);
  expect(ownApprovalsCount([{ approvalsLevelOwn: true }, { approvalsLevelOwn: false }, {}])).toBe(1);
});

test("Change when it asks: a waiting request, for who decides it and manages its agent", () => {
  // The agent as the server sends it to me: `canManage` ("Edit agents" where it reaches, ADR 0085 addendum).
  const managed = { canManage: true };
  expect(changesWhenAsks(managed, { status: "pending", canDecide: true })).toBe(true);
  expect(changesWhenAsks(managed, { status: "pending", canDecide: false })).toBe(false);
  expect(changesWhenAsks(managed, { status: "approved", canDecide: true })).toBe(false);
  // Deciding it isn't setting its agent's level: someone's private agent stays out of reach of the key alone.
  expect(changesWhenAsks({ canManage: false }, { status: "pending", canDecide: true })).toBe(false);
  expect(changesWhenAsks({}, { status: "pending", canDecide: true })).toBe(false);
  expect(changesWhenAsks(undefined, { status: "pending", canDecide: true })).toBe(false);
});

test("what Undo puts back: one agent's choice, or every own choice I manage with the workspace's level", () => {
  const agents = [
    { id: "ada", approvalsLevel: "never" as const, approvalsLevelOwn: true, canManage: true },
    { id: "atlas", approvalsLevel: "risky" as const, approvalsLevelOwn: false, canManage: true },
    // Its own choice, on an agent I don't manage: the server would refuse setting it back.
    { id: "iara", approvalsLevel: "always" as const, approvalsLevelOwn: true, canManage: false },
  ];
  expect(levelsBefore("risky", agents, "atlas")).toEqual({
    workspace: "risky",
    agents: [{ id: "atlas", level: null }],
  });
  expect(levelsBefore("risky", agents, "ada")).toEqual({ workspace: "risky", agents: [{ id: "ada", level: "never" }] });
  expect(levelsBefore("always", agents)).toEqual({ workspace: "always", agents: [{ id: "ada", level: "never" }] });
});

test('Undo is checked before any change: "never" back on an agent with no reason written stops it whole', () => {
  const ada = { id: "ada", approvalsLevel: "risky" as const, approvalsLevelOwn: true, neverAskReasonSet: false };
  const bia = { id: "bia", approvalsLevel: "risky" as const, approvalsLevelOwn: false, neverAskReasonSet: true };
  const kept = { ...ada, neverAskReasonSet: true };
  const back = (level: "never" | "risky") => ({ workspace: "risky" as const, agents: [{ id: "ada", level }] });
  expect(undoNeedsReason(back("never"), [ada, bia], false)).toBe(true);
  // The reason stayed when the level changed: it comes back with it.
  expect(undoNeedsReason(back("never"), [kept, bia], false)).toBe(false);
  expect(undoNeedsReason(back("risky"), [ada, bia], false)).toBe(false);
  // Already on "never": no new choice.
  expect(undoNeedsReason(back("never"), [{ ...ada, approvalsLevel: "never" }], false)).toBe(false);
  // An older server doesn't say: never blocks.
  expect(undoNeedsReason(back("never"), [{ ...ada, neverAskReasonSet: undefined }], false)).toBe(false);
  // The workspace's "never" back lands on its followers first.
  const everyone = { workspace: "never" as const, agents: [] };
  expect(undoNeedsReason(everyone, [bia], true)).toBe(false);
  expect(undoNeedsReason(everyone, [{ ...bia, neverAskReasonSet: false }], true)).toBe(true);
});
