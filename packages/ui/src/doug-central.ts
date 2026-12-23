import type { Initiative } from "./proactivity";

/**
 * Doug Central's rules that the server and every app must apply the same way (docs/adr/doug-0212-doug-central.md):
 * which decision comes first, how urgent it reads, and when the app offers Doug Central. Pure, so the engine sorts and
 * offers with the very rule the apps use when they merge several servers' answers.
 */

/** Paused and snoozed reminders stay in the person's settings until they are due again. */
export type CentralInitiative = Initiative & { status: "open" | "digest" };
export function inDougCentral(item: Initiative): item is CentralInitiative {
  return item.status === "open" || item.status === "digest";
}

/** What waits on the person: an agent's approval, a proposed change, or a client's change request on the Portal. */
export const DOUG_CENTRAL_DECISION_KINDS = ["approval", "proposal", "portal"] as const;
export type DougCentralDecisionKind = (typeof DOUG_CENTRAL_DECISION_KINDS)[number];

/** How much a wrong yes could cost: an outbound message or an irreversible action is `high`. */
export const DOUG_CENTRAL_RISKS = ["high", "medium", "low"] as const;
export type DougCentralRisk = (typeof DOUG_CENTRAL_RISKS)[number];

/** Doug Central is offered from this many workspaces on (one workspace has nothing to gather). */
export const DOUG_CENTRAL_MIN_WORKSPACES = 2;

/** What the order reads of a decision. */
export interface DougCentralDecisionOrder {
  key: string;
  dueAt: string | null;
  risk: DougCentralRisk;
  createdAt: string;
}

const time = (iso: string | null) => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(t) ? t : null;
};

/**
 * The triage's order: what is due first (a decision with a date before one without), then the riskier, then the one
 * waiting longest; the key settles the rest, so every device shows the same order.
 */
export function compareDougCentralDecisions(a: DougCentralDecisionOrder, b: DougCentralDecisionOrder): number {
  const da = time(a.dueAt);
  const db = time(b.dueAt);
  if (da !== db) {
    if (da === null) return 1;
    if (db === null) return -1;
    return da - db;
  }
  const ra = DOUG_CENTRAL_RISKS.indexOf(a.risk);
  const rb = DOUG_CENTRAL_RISKS.indexOf(b.risk);
  if (ra !== rb) return ra - rb;
  const ca = time(a.createdAt) ?? 0;
  const cb = time(b.createdAt) ?? 0;
  if (ca !== cb) return ca - cb;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** How soon a decision is due, for its label: past due, within two hours, within the day, later, or no date. */
export type DougCentralUrgency = "overdue" | "soon" | "today" | "later" | "none";

export const DOUG_CENTRAL_SOON_MS = 2 * 3600_000;
const DAY_MS = 24 * 3600_000;

export function dougCentralUrgency(dueAt: string | null, now: Date = new Date()): DougCentralUrgency {
  const due = time(dueAt);
  if (due === null) return "none";
  const left = due - now.getTime();
  if (left < 0) return "overdue";
  if (left <= DOUG_CENTRAL_SOON_MS) return "soon";
  if (left <= DAY_MS) return "today";
  return "later";
}

/**
 * Whether the app offers Doug Central: the person has at least two workspaces they can work in, hasn't turned it on
 * and never said no to the offer.
 */
export function shouldOfferDougCentral(
  prefs: { enabled: boolean; offerDismissed: boolean },
  openWorkspaces: number,
): boolean {
  return openWorkspaces >= DOUG_CENTRAL_MIN_WORKSPACES && !prefs.enabled && !prefs.offerDismissed;
}
