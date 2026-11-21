import { describe, expect, test } from "bun:test";
import type { AppNotification, PortalPipelineEntry } from "../src/api/types";
import {
  changeRequestQuote,
  clientChangeRequests,
  decisionKindOf,
  inDecisionFilter,
  matchesQuery,
} from "../src/lib/decisions";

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
