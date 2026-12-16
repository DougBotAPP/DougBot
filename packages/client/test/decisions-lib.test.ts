import { describe, expect, test } from "bun:test";
import type { AppNotification, PortalPipelineEntry } from "../src/api/types";
import {
  approvalAsks,
  changeHandOff,
  changeRequestQuote,
  clientChangeRequests,
  clientRoomOf,
  decisionKindOf,
  inDecisionFilter,
  matchesQuery,
} from "../src/lib/decisions";
import { openTarget, replyTarget, routineAlertRunTarget } from "../src/lib/notifications";

const n = (kind: AppNotification["kind"], reason?: string) => ({ kind, latest: reason ? { reason } : {} });

const entry = (over: Partial<PortalPipelineEntry> & Pick<PortalPipelineEntry, "id">): PortalPipelineEntry => ({
  client: "acme",
  kind: "card",
  title: "Post",
  type: "image",
  stage: "adjusting",
  members: [],
  produceOn: null,
  postOn: null,
  late: false,
  note: "Mais claro",
  link: null,
  updatedAt: 0,
  ...over,
});

describe("Decisões' chips (docs/adr/doug-0055-redesign-vidro.md §9)", () => {
  test("each waiting kind under what it asks of the person", () => {
    expect(decisionKindOf(n("approval"))).toBe("approve");
    expect(decisionKindOf(n("join_request"))).toBe("approve");
    expect(decisionKindOf(n("device.tool_request"))).toBe("approve");
    expect(decisionKindOf(n("admin_ask", "channel_agent"))).toBe("approve");
    // A connection request goes to who may connect as "Pedir a um admin" with the reason `connector`.
    expect(decisionKindOf(n("admin_ask", "connector"))).toBe("connect");
    expect(decisionKindOf(n("secret_request"))).toBe("connect");
    expect(decisionKindOf(n("computer_ready"))).toBe("connect");
    expect(decisionKindOf(n("team_watch", "mailbox"))).toBe("connect");
    expect(decisionKindOf(n("team_watch", "budget_out"))).toBe("spend");
    expect(decisionKindOf(n("usage_limit"))).toBe("spend");
    expect(decisionKindOf(n("composio_limit"))).toBe("spend");
    expect(decisionKindOf(n("agent_question"))).toBe("other");
    expect(inDecisionFilter("all", n("agent_question"))).toBe(true);
    expect(inDecisionFilter("approve", n("agent_question"))).toBe(false);
  });

  test("the search: every word, in any of the texts, accents and case aside", () => {
    expect(matchesQuery("", ["x"])).toBe(true);
    expect(matchesQuery("  ", [])).toBe(true);
    expect(matchesQuery("decisao PAINEL", ["Decisão", null, "o painel de vendas"])).toBe(true);
    expect(matchesQuery("painel cupom", ["o painel de vendas"])).toBe(false);
  });
});

describe("the clients' change requests", () => {
  test("only what waits on an adjustment with words, the latest note first", () => {
    const list = clientChangeRequests([
      entry({ id: "a", noteAt: "2026-11-20T10:00:00Z" }),
      entry({ id: "b", noteAt: "2026-11-21T10:00:00Z" }),
      entry({ id: "c", note: "  " }),
      entry({ id: "d", stage: "approval", note: null }),
      entry({ id: "e", noteAt: null, updatedAt: 5 }),
    ]);
    expect(list.map((e) => e.id)).toEqual(["b", "a", "e"]);
    expect(clientChangeRequests(undefined)).toEqual([]);
  });

  test("the client's words quoted line by line", () => {
    expect(changeRequestQuote(" Mais claro\nE maior \n")).toBe("> Mais claro\n> E maior");
  });
});

describe("a client's change request, handed on", () => {
  const kinds: Record<string, "agent" | "person"> = { rosa: "agent", sony: "agent", ana: "person", bruno: "person" };
  const kindOf = (id: string) => kinds[id] ?? null;
  test("to the agent that made the piece, else the first other person on it, else nobody", () => {
    expect(changeHandOff(["ana", "rosa", "sony"], kindOf, "ana")).toBe("rosa");
    expect(changeHandOff(["ana", "bruno"], kindOf, "ana")).toBe("bruno");
    expect(changeHandOff(["ana"], kindOf, "ana")).toBeNull();
    expect(changeHandOff(["gone", "ana"], kindOf, "ana")).toBeNull();
    expect(changeHandOff([], kindOf, "ana")).toBeNull();
  });
  test("a client's group by its name, accents and case aside", () => {
    const channels = [
      { id: "g", name: "general" },
      { id: "a", name: "cafe-aurora", displayName: "Café Aurora" },
      { id: "v", name: "vento", displayName: "Vento Sul Imóveis" },
    ];
    expect(clientRoomOf(channels, { client: "aurora", name: "Café Aurora" })?.id).toBe("a");
    expect(clientRoomOf(channels, { client: "ventosul", name: "Vento Sul Imóveis" })?.id).toBe("v");
    expect(clientRoomOf(channels, { client: "ipe", name: "Ipê" })).toBeNull();
    expect(clientRoomOf(undefined, { client: "aurora" })).toBeNull();
  });
});

describe("an approval's words in Decisões (docs/adr/doug-0055-redesign-vidro.md §9)", () => {
  test("money is a spend, a piece for the client goes to the portal, the rest is a yes", () => {
    expect(approvalAsks({ tool: "meta_ads_budget", scope: "ads:spend" })).toBe("spend");
    expect(approvalAsks({ tool: "stripe_payment", scope: "billing:write" })).toBe("spend");
    expect(approvalAsks({ tool: "portal_delivery", scope: "portal:write" })).toBe("portal");
    expect(approvalAsks({ tool: "instagram_scheduler", scope: "instagram:write" })).toBe("approve");
    // "pay" inside another word is no payment.
    expect(approvalAsks({ tool: "display_layout", scope: "pages:write" })).toBe("approve");
  });

  test("a spending approval sits under Gastos, the rest under Aprovar", () => {
    const ads = { tool: "meta_ads_budget", scope: "ads:spend" };
    const post = { tool: "instagram_scheduler", scope: "instagram:write" };
    expect(decisionKindOf(n("approval"), ads)).toBe("spend");
    expect(decisionKindOf(n("approval"), post)).toBe("approve");
    expect(inDecisionFilter("spend", n("approval"), ads)).toBe(true);
    expect(inDecisionFilter("approve", n("approval"), ads)).toBe(false);
    // Not known yet: the kind alone says it.
    expect(decisionKindOf(n("approval"))).toBe("approve");
  });
});

describe("routine_alert routing and direct reply (doug-0165 addendum)", () => {
  const alert = (
    source: AppNotification["source"],
    actors: AppNotification["actors"] = [{ type: "agent", id: "a1" }],
  ): AppNotification => ({
    id: "n-alert",
    kind: "routine_alert",
    waiting: true,
    actors,
    count: 1,
    source,
    latest: { title: "Trocar o perfil do X?", text: "@dougbot_app dá 404" },
    readAt: null,
    doneAt: null,
    snoozedUntil: null,
    createdAt: "2026-12-15T10:00:00Z",
    updatedAt: "2026-12-15T10:00:00Z",
  });

  test("replyTarget supports routine_alert when an agent is present", () => {
    expect(replyTarget(alert({ routineId: "r1", agentId: "a1" }))).toEqual({
      kind: "routine_alert",
      notificationId: "n-alert",
    });
    expect(replyTarget(alert({ routineId: "r1" }, []))).toBeNull();
  });

  test("openTarget opens validated refs first, else its own alert dialog; routineAlertRunTarget opens Execuções at runId", () => {
    expect(openTarget(alert({ routineId: "r1", runId: "run-9", approvalId: "ap-1" }))).toEqual({
      to: "/org/$orgId/approvals",
      search: { open: "ap-1" },
    });
    expect(openTarget(alert({ routineId: "r1", runId: "run-9", issueNumber: 42 }))).toEqual({
      to: "/org/$orgId/issues/$number",
      params: { number: "42" },
    });
    expect(openTarget(alert({ routineId: "r1", runId: "run-9" }))).toEqual({
      to: "/org/$orgId/notifications",
      search: { open: "n-alert" },
    });
    expect(routineAlertRunTarget(alert({ routineId: "r1", runId: "run-9" }))).toEqual({
      to: "/org/$orgId/routines",
      search: { open: "r1", tab: "runs", run: "run-9" },
    });
  });

  test("mechanical guard: waiting routine_alert never lands on bare routine settings", () => {
    const target = openTarget(alert({ routineId: "r1" }));
    expect(target).not.toBeNull();
    expect(target?.to).not.toBe("/org/$orgId/routines");
  });
});
