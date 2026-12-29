import { expect, test } from "bun:test";
import { opensConnectAi } from "@dougbot/client/lib/notifications";
import { array, bool, exhaust, forAll, int, pick, product, record } from "@dougbot/ui/testing/property";
import { decisionControls } from "../../src/features/activity/decisions";
import { decisionApprovals, waitingApprovals } from "../../src/features/approvals/logic";
import { computerReadyHref, hrefForPush, notificationHref } from "../../src/features/links/logic";
import { approval, notification } from "./fixtures";

test("36ef7e6fcd: visible decisions follow the first request on each card, with counts for this viewer only", () => {
  const now = Date.UTC(2026, 1, 1);
  const item = record({
    id: int(0, 9),
    messageId: pick(["a", "b", "constructor", "", null]),
    canDecide: bool,
    status: pick(["pending", "pending", "refused", "approved"] as const),
    deadline: pick([-1, 0, 1, 100, 10000]),
    created: int(0, 5),
  });
  forAll(
    array(item, { max: 40 }),
    (input) => {
      const list = input.map(({ id, created, deadline, ...rest }) =>
        approval({
          ...rest,
          id: String(id),
          createdAt: new Date(now + created).toISOString(),
          expiresAt: new Date(now + deadline).toISOString(),
        }),
      );
      const original = list.slice();
      const eligible = list.filter((a) => a.canDecide && a.status === "pending" && Date.parse(a.expiresAt) > now);
      const sorted = eligible.sort(
        (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || Number(a.id) - Number(b.id),
      );
      const position = (a: (typeof list)[number]) =>
        sorted.findIndex((b) => b === a || (a.messageId !== null && b.messageId === a.messageId));
      const expected = sorted.slice().sort((a, b) => position(a) - position(b));
      const index = decisionApprovals(list, now);
      expect(waitingApprovals(list, now)).toEqual(expected);
      expect([...index.keys()]).toEqual([...new Set(expected.map((a) => a.id))]);
      for (const [id, entry] of index) {
        const first = expected.find((a) => a.id === id);
        expect(entry.request).toBe(first);
        expect(entry.onCard).toBe(
          first?.messageId ? eligible.filter((a) => a.messageId === first.messageId).length : 0,
        );
      }
      expect(list).toEqual(original);
    },
    { runs: 450 },
  );
});

test("1bd48f12ce, 267688c694 and 933c42ac21: phone push, inbox and web agree when a ready computer needs an AI", () => {
  exhaust(
    product([true, false], [true, false], [0, 1, 3], ["waiting", "ready", "no_ai"] as const),
    ([known, any, count, state]) => {
      const ai = known
        ? { any, agents: Array.from({ length: count }, (_, i) => ({ agentId: String(i), state })) }
        : undefined;
      const connects = known && !any && count > 0;
      const href = connects ? "/connect-ai?ready=1" : "/computer-setup";
      const n = notification({ id: "n", kind: "computer_ready", source: { machineId: "m1" } });
      expect(computerReadyHref(ai)).toBe(href);
      expect(notificationHref(n, ai)).toBe(href);
      expect(hrefForPush({ kind: n.kind, orgId: "o1", notificationId: n.id }, ai)).toBe(href);
      expect(opensConnectAi(n, ai)).toBe(connects);
      expect(opensConnectAi({ kind: "mention" }, ai)).toBe(false);
    },
  );
});

test("ea85cc6933: only the relevant embedded action is shown, and money or grouped requests require review", () => {
  const kinds = ["change_request", "admin_ask", "usage_limit", "approval", "mention"] as const;
  const tools = ["budget", "Payment", "billing", "charge", "spend", "send_mail"] as const;
  exhaust(
    product(kinds, ["channel_agent", "connector", undefined], tools, [0, 1, 2], [true, false], [true, false]),
    ([kind, reason, tool, onCard, canDecide, inScope]) => {
      const request = approval({ id: "a", canDecide, tool: inScope ? "write" : tool, scope: inScope ? tool : "write" });
      const n = notification({ id: "n", kind, latest: { reason } });
      const { inline, decidable, spending } = decisionControls(n, { request, onCard });
      expect(inline).toBe(
        kind === "change_request" || kind === "usage_limit" || (kind === "admin_ask" && reason === "channel_agent")
          ? kind
          : null,
      );
      expect(spending).toBe(tool !== "send_mail");
      expect(decidable).toBe(kind === "approval" && canDecide && tool === "send_mail" && onCard < 2 ? request : null);
      expect(decisionControls(n).decidable).toBeNull();
    },
  );
});
