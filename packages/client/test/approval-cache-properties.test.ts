import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { cacheApproval } from "../src/api/feature-queries";
import { keys } from "../src/api/keys";
import type { Approval } from "../src/api/types";
import { approvalCardItems, approveAllScope } from "../src/lib/approval-card";

const start = "2026-11-06T12:00:00Z";
const later = "2026-11-06T13:00:00Z";
const pending: Approval = {
  id: "a",
  runId: "run",
  agentId: "agent",
  channelId: "channel",
  threadId: null,
  messageId: "m",
  tool: "notes_create_page",
  scope: "notes:write",
  title: "Create a page",
  detail: "",
  params: {},
  status: "pending",
  expiresAt: later,
  createdAt: start,
  decidedByUserId: null,
  decidedAt: null,
  reason: null,
  canDecide: true,
  canCancel: false,
};
const approved: Approval = { ...pending, status: "approved", canDecide: false, decidedAt: start };
const scheduled = { ...approved, runAt: later, canCancel: true };
const sibling = { ...pending, id: "b" };
const list = keys.approvals("o");
const detail = keys.approval("o", "a");
const card = [...list, "card", "m"];

function* orders(events: Approval[]): Generator<Approval[]> {
  if (!events.length) yield [];
  for (const [i, event] of events.entries()) {
    for (const rest of orders(events.filter((_, j) => i !== j))) yield [event, ...rest];
  }
}

test("2e867e98ad: only a personal event adds rights, even across duplicate channel deliveries", () => {
  const qc = new QueryClient();
  for (const mine of [pending, scheduled]) {
    const channel = { ...mine, canDecide: false, canCancel: false };
    for (const order of orders([mine, channel, channel])) {
      qc.clear();
      qc.setQueryData(list, []);
      let personal = false;
      for (const event of order) {
        personal ||= event === mine;
        cacheApproval(qc, "o", event);
        expect(qc.getQueryData(detail)).toMatchObject(personal ? mine : channel);
        expect(qc.getQueryData(list)).toEqual([qc.getQueryData(detail)]);
      }
    }
  }
  qc.clear();
});

test("75dea5ed19 36ef7e6fcd: late deliveries cannot reopen a decision or erase the reason a call did not run", () => {
  const qc = new QueryClient();
  const running = { ...scheduled, canCancel: false, executedAt: later };
  const histories: Approval[][] = [
    [pending, approved],
    [pending, { ...approved, status: "refused" }],
    [pending, { ...approved, status: "expired" }],
    [{ ...pending, runAt: later }, scheduled, { ...scheduled, status: "canceled", canCancel: false }],
    [{ ...pending, runAt: later }, scheduled, { ...scheduled, status: "expired", canCancel: false }],
    [{ ...pending, runAt: later }, scheduled, running, { ...running, result: { ok: true, text: "done" } }],
    [pending, approved, { ...approved, result: { ok: false, text: "skipped", notRunAfter: "prior" } }],
  ];
  const errors = [];
  for (const history of histories) {
    for (const order of orders(history)) {
      qc.clear();
      qc.setQueryData(list, [sibling]);
      qc.setQueryData(keys.approval("other", pending.id), pending);
      for (const event of order) cacheApproval(qc, "o", event);
      const actual = qc.getQueryData<Approval>(detail);
      if (!actual) throw new Error("Missing approval");
      const rows = qc.getQueryData<Approval[]>(list);
      expect(rows).toEqual([actual, sibling]);
      expect(qc.getQueryData(keys.approval("other", pending.id))).toEqual(pending);
      if (!Bun.deepEquals(actual, history.at(-1))) errors.push(order.map((x) => x.status));
    }
  }
  qc.clear();
  expect(errors).toEqual([]);
});

test("a9b9f12c0a: an older server can still send the decider flag for a closed request", () => {
  const qc = new QueryClient();
  for (const status of ["approved", "refused", "canceled", "expired"] as const) {
    qc.clear();
    for (const request of [
      { ...approved, status },
      { ...scheduled, status, canCancel: status === "approved" },
    ]) {
      cacheApproval(qc, "o", { ...request, canDecide: true });
      expect(qc.getQueryData<Approval>(detail)?.canDecide).toBe(false);
    }
  }
  qc.clear();
});

test("5f9c2b7752: a decision stays on an older card after it leaves the newest approvals", () => {
  const qc = new QueryClient();
  for (const key of [detail, card, list]) {
    qc.clear();
    qc.setQueryData(list, [pending]);
    qc.setQueryData(card, [pending, sibling]);
    qc.setQueryData(detail, pending);
    qc.setQueryData(key, key === detail ? approved : [approved, sibling]);
    cacheApproval(qc, "o", { ...pending, canDecide: false });
    expect(qc.getQueryData(detail)).toEqual(approved);
    expect(qc.getQueryData<Approval[]>(list)?.[0]).toEqual(approved);
    qc.setQueryData(list, []);
    const items = approvalCardItems(qc.getQueryData(card), "m", qc.getQueryData(detail));
    expect(items).toEqual([approved, sibling]);
    expect(approveAllScope(items, Date.parse(start)).ids).toEqual(["b"]);
  }
  qc.clear();
});
