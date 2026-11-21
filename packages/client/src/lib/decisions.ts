import type { AppNotification, PortalPipelineEntry } from "../api/types";

/**
 * Decisões' chips (docs/adr/doug-0055-redesign-vidro.md §9): what waits on the person, sorted by what it asks of them.
 * Read from the inbox's own rows (no store of its own): `approve` is a yes or no on something an agent or someone
 * asks to do, `connect` an app, account, key or computer to connect, `spend` money or a limit. `other` (a question,
 * a notice) shows only under Tudo.
 */
export const DECISION_FILTERS = ["all", "approve", "connect", "spend"] as const;
export type DecisionFilter = (typeof DECISION_FILTERS)[number];
export type DecisionKind = Exclude<DecisionFilter, "all"> | "other";

const APPROVE = new Set<string>([
  "approval",
  "change_request",
  "join_request",
  "company_request",
  "skill_update",
  "dashboard_proposal",
  "proposal_waiting",
  "device.join_request",
  "device.access_request",
  "device.tool_request",
  "device.cli_request",
  "device.folder_request",
]);
const CONNECT = new Set<string>([
  "secret_request",
  "computer_ready",
  "machine_connected",
  "browser_handoff",
  "browser_profile_request",
]);
const SPEND = new Set<string>(["usage_limit", "composio_limit", "plan_reset_unknown", "routine_waiting_plan"]);
/** What the right hand found (`team_watch`): its cause says which. */
const WATCH_SPEND = new Set(["budget_out", "budget_low"]);
const WATCH_CONNECT = new Set(["sign_in", "connector", "mailbox", "database", "computer"]);
/** "Pedir a um admin": an app to connect (a connection request, a webhook's service) or a yes on the rest. */
const ASK_CONNECT = new Set(["connector", "webhook"]);

export function decisionKindOf(n: Pick<AppNotification, "kind" | "latest">): DecisionKind {
  const reason = n.latest.reason ?? "";
  if (n.kind === "team_watch")
    return WATCH_SPEND.has(reason) ? "spend" : WATCH_CONNECT.has(reason) ? "connect" : "other";
  if (n.kind === "admin_ask") return ASK_CONNECT.has(reason) ? "connect" : "approve";
  if (APPROVE.has(n.kind)) return "approve";
  if (CONNECT.has(n.kind)) return "connect";
  if (SPEND.has(n.kind)) return "spend";
  return "other";
}

export const inDecisionFilter = (filter: DecisionFilter, n: Pick<AppNotification, "kind" | "latest">) =>
  filter === "all" || decisionKindOf(n) === filter;

/** Lower case without accents: "Decisão" is found by "decisao". */
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Whether every word of `query` is in some of `texts` (accents and case aside); an empty query matches all. */
export function matchesQuery(query: string, texts: readonly (string | null | undefined)[]) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fold(texts.filter(Boolean).join(" "));
  return words.every((w) => hay.includes(w));
}

/** The words a waiting row is found by: who, its own words and where it is. */
export const notificationTexts = (n: AppNotification, extra: readonly (string | null | undefined)[] = []) => [
  n.latest.title,
  n.latest.text,
  n.latest.quote,
  n.source.label,
  ...extra,
];

/**
 * The clients' change requests (docs/adr/doug-0055-redesign-vidro.md §9): one per piece of work the client sent back
 * with words, read from the portal's pipeline (a card's or a post's last note while it waits on an adjustment), the
 * latest first. Nothing is kept here: the portal says it.
 */
export function clientChangeRequests(entries: readonly PortalPipelineEntry[] | undefined): PortalPipelineEntry[] {
  return (entries ?? [])
    .filter((e) => e.stage === "adjusting" && Boolean(e.note?.trim()))
    .sort(
      (a, b) => (b.noteAt ?? "").localeCompare(a.noteAt ?? "") || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
}

/** The message a change request is handed on with: what the client asked, quoted, on which piece of which client. */
export function changeRequestQuote(note: string) {
  return note
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}
