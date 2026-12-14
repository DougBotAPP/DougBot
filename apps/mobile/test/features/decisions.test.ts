import { expect, test } from "bun:test";
import {
  DECISION_CHIPS,
  decisionCounts,
  decisionKindOf,
  decisionsFor,
  teamIdeasFor,
} from "../../src/features/activity/logic";

test("only the unfiltered list replaces proposal notifications with the team ideas section", () => {
  const pending = { id: "p", status: "pending" as const, stale: false, canDecide: true };
  const proposals = [pending, { ...pending, stale: true }, { ...pending, canDecide: false }];
  expect(teamIdeasFor(proposals, "all", " ")).toEqual([pending]);
  expect(teamIdeasFor(proposals, "approve", "")).toEqual([]);
  expect(teamIdeasFor(proposals, "all", "relatório")).toEqual([]);
});

// Decisões' chips (docs/adr/doug-0057-redesign-vidro-celular.md) read what the server already sends as waiting: approvals,
// connection requests, money and anything else, never a store of their own.
test("each waiting kind lands under one chip, anything unknown only under Tudo", () => {
  expect(DECISION_CHIPS).toEqual(["all", "approve", "connect", "spend"]);
  for (const kind of ["approval", "join_request", "change_request", "proposal_waiting", "dashboard_proposal"])
    expect(decisionKindOf(kind)).toBe("approve");
  for (const kind of ["browser_handoff", "secret_request", "admin_ask", "device.access_request", "computer_ready"])
    expect(decisionKindOf(kind)).toBe("connect");
  for (const kind of ["usage_limit", "composio_limit", "org_standing", "plan_lent"])
    expect(decisionKindOf(kind)).toBe("spend");
  for (const kind of ["agent_question", "team_watch", "widget_alert", "something_new"])
    expect(decisionKindOf(kind)).toBe("other");
});

test("a chip shows its kind in the list's order, Tudo everything, and the counts agree", () => {
  const items = [
    { kind: "approval", id: "a" },
    { kind: "secret_request", id: "b" },
    { kind: "agent_question", id: "c" },
    { kind: "usage_limit", id: "d" },
    { kind: "join_request", id: "e" },
  ];
  expect(decisionsFor(items, "all").map((n) => n.id)).toEqual(["a", "b", "c", "d", "e"]);
  expect(decisionsFor(items, "approve").map((n) => n.id)).toEqual(["a", "e"]);
  expect(decisionsFor(items, "connect").map((n) => n.id)).toEqual(["b"]);
  expect(decisionsFor(items, "spend").map((n) => n.id)).toEqual(["d"]);
  expect(decisionCounts(items)).toEqual({ all: 5, approve: 2, connect: 1, spend: 1 });
});
