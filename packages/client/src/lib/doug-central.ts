import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import type {
  DougCentralActivity,
  DougCentralBriefing,
  DougCentralDecideInput,
  DougCentralDecision,
  DougCentralDecisionKind,
  DougCentralOverview,
  DougCentralPrefs,
  DougCentralRisk,
  DougCentralRoute,
  DougCentralSendResult,
  DougCentralWorkspace,
} from "@dougbot/ui/doug-central";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md): one person's command center over every workspace they are in,
 * through each workspace's Doug. These are the API's shapes (`/api/app/doug-central*`) and the rules every app applies
 * to them; the order, the urgency and the offer are `@dougbot/ui/doug-central`'s, the same the server applies.
 */

export type {
  DougCentralAction,
  DougCentralActivity,
  DougCentralBriefing,
  DougCentralChapter,
  DougCentralDecideInput,
  DougCentralDecision,
  DougCentralOverview,
  DougCentralPrefs,
  DougCentralPrefsView,
  DougCentralRoute,
  DougCentralSendResult,
  DougCentralStanding,
  DougCentralTask,
  DougCentralWorkspace,
} from "@dougbot/ui/doug-central";
export {
  compareDougCentralDecisions,
  DOUG_CENTRAL_DECISION_KINDS,
  DOUG_CENTRAL_MIN_WORKSPACES,
  DOUG_CENTRAL_RISKS,
  DOUG_CENTRAL_SOON_MS,
  type DougCentralDecisionKind,
  type DougCentralRisk,
  type DougCentralUrgency,
  dougCentralUrgency,
  shouldOfferDougCentral,
} from "@dougbot/ui/doug-central";

export interface DougCentralDelegateInput {
  items: { orgId: string; kind: DougCentralDecisionKind; targetId: string }[];
  instruction?: string;
  clientId?: string;
}

/**
 * `/api/app/doug-central*`. Every call reads or acts on the caller's own workspaces, each one checked on its own with
 * their permissions there. Errors: 400 `doug_central.adjust_needs_reason`, `doug_central.adjust_proposal`,
 * `doug_central.portal_not_decided`; 404 `doug_central.not_member`, `doug_central.decision_not_found`,
 * `doug_central.audio_unavailable`; 429 on the audio; a closed workspace's own refusal (`org.deleting`…).
 */
export interface DougCentralApi {
  overview(): Promise<DougCentralOverview>;
  activity(): Promise<DougCentralActivity>;
  briefing(): Promise<DougCentralBriefing>;
  /** The chapter's MP3, for an `<audio>` element (the session cookie goes with it). */
  audioUrl(orgId: string): string;
  /** Automático: rules in code over what the person already sees; nothing is sent. */
  route(text: string): Promise<DougCentralRoute>;
  /** One isolated message per chosen workspace's Doug; one result per workspace, in the order asked. */
  dispatch(input: { orgIds: string[]; body: string; clientId?: string }): Promise<DougCentralSendResult[]>;
  decide(
    input: DougCentralDecideInput,
  ): Promise<{ orgId: string; kind: DougCentralDecisionKind; targetId: string; status: string }>;
  /** One message per workspace naming only its own decisions. */
  delegate(input: DougCentralDelegateInput): Promise<DougCentralSendResult[]>;
  setPrefs(patch: Partial<DougCentralPrefs>): Promise<DougCentralPrefs>;
  /** `null` gives the workspace's Doug its default color back. */
  setColor(orgId: string, color: DougColor | null): Promise<{ color: DougColor | null }>;
}

/** Workspaces Doug Central can act on now: open, read, with a Doug the person may write to. */
export const talkableWorkspaces = (workspaces: readonly DougCentralWorkspace[]) =>
  workspaces.filter((w) => w.canTalk && w.state === "ok");

/**
 * The workspaces a send starts with, from Automático's suggestion: only those the person may still write to, so a
 * workspace closed since the suggestion is never preselected. The person confirms or changes it before anything goes.
 */
export function routeSelection(route: DougCentralRoute, workspaces: readonly DougCentralWorkspace[]): string[] {
  const open = new Set(talkableWorkspaces(workspaces).map((w) => w.orgId));
  return route.orgIds.filter((id) => open.has(id));
}

/** A send's outcome in two lists: where it went, and where it didn't and why (the server's code). */
export function sendOutcome(results: readonly DougCentralSendResult[]) {
  const sent: string[] = [];
  const failed: { orgId: string; code: string }[] = [];
  for (const r of results) {
    if (r.ok) sent.push(r.orgId);
    else failed.push({ orgId: r.orgId, code: r.code });
  }
  return { sent, failed };
}

/** What `delegate` takes for these decisions: only those Doug Central may hand over. */
export const delegateItems = (decisions: readonly DougCentralDecision[]) =>
  decisions
    .filter((d) => d.actions.includes("delegate"))
    .map(({ orgId, kind, targetId }) => ({ orgId, kind, targetId }));

/** An overview from one account (ADR 0183) or server, named by `source` so two answers never mix their keys. */
export interface DougCentralSource {
  source: string;
  overview: DougCentralOverview;
}

export interface MergedDougCentral {
  workspaces: (DougCentralWorkspace & { source: string })[];
  decisions: (DougCentralDecision & { source: string })[];
}

const RISK_RANK: Record<DougCentralRisk, number> = { high: 0, medium: 1, low: 2 };
const riskRank = (risk: DougCentralRisk): number => {
  const rank = RISK_RANK[risk];
  return typeof rank === "number" ? rank : -1;
};

const TIME_CACHE_MAX = 2048;
const timeCache = new Map<string, number | null>();

function parseDecisionTime(iso: string | null): number | null {
  if (!iso) return null;
  const cached = timeCache.get(iso);
  if (cached !== undefined) return cached;
  const parsed = Date.parse(iso);
  const value = Number.isFinite(parsed) ? parsed : null;
  if (timeCache.size >= TIME_CACHE_MAX) {
    const oldest = timeCache.keys().next().value;
    if (oldest !== undefined) timeCache.delete(oldest);
  }
  timeCache.set(iso, value);
  return value;
}

interface DecoratedDecision {
  due: number;
  risk: number;
  created: number | undefined;
  key: string;
  item: DougCentralDecision & { source: string };
}

function compareDecoratedDecisions(a: DecoratedDecision, b: DecoratedDecision): number {
  if (a.due !== b.due) return a.due < b.due ? -1 : 1;
  if (a.risk !== b.risk) return a.risk - b.risk;
  if (a.item.createdAt !== b.item.createdAt) {
    if (a.created === undefined) a.created = parseDecisionTime(a.item.createdAt) ?? 0;
    if (b.created === undefined) b.created = parseDecisionTime(b.item.createdAt) ?? 0;
    if (a.created !== b.created) return a.created - b.created;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * Several accounts' or servers' answers in one view: workspaces in each answer's order, decisions in the one triage
 * order, every key prefixed by its source. Each decision still acts only through the account it came from.
 */
export function mergeDougCentralOverviews(sources: readonly DougCentralSource[]): MergedDougCentral {
  const workspaces: (DougCentralWorkspace & { source: string })[] = [];
  const decorated: DecoratedDecision[] = [];
  for (const { source, overview } of sources) {
    for (const w of overview.workspaces) {
      workspaces.push({ ...w, source });
    }
    for (const d of overview.decisions) {
      const key = `${source}|${d.key}`;
      decorated.push({
        due: parseDecisionTime(d.dueAt) ?? Number.POSITIVE_INFINITY,
        risk: riskRank(d.risk),
        created: undefined,
        key,
        item: { ...d, source, key },
      });
    }
  }
  if (decorated.length > 1) {
    decorated.sort(compareDecoratedDecisions);
  }
  const decisions: (DougCentralDecision & { source: string })[] = [];
  for (const entry of decorated) {
    decisions.push(entry.item);
  }
  return { workspaces, decisions };
}

/** The overview without one decision, as it reads once decided (the hooks' optimistic step); unchanged if absent. */
export function withoutDougCentralDecision<T extends DougCentralOverview | undefined>(
  overview: T,
  target: { orgId: string; kind: DougCentralDecisionKind; targetId: string },
): T {
  if (!overview) return overview;
  const gone = overview.decisions.find(
    (d) => d.orgId === target.orgId && d.kind === target.kind && d.targetId === target.targetId,
  );
  if (!gone) return overview;
  return {
    ...overview,
    decisions: overview.decisions.filter((d) => d !== gone),
    workspaces: overview.workspaces.map((w) =>
      w.orgId === gone.orgId ? { ...w, decisions: Math.max(0, w.decisions - 1) } : w,
    ),
  };
}
