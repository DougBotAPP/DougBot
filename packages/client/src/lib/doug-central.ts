import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import {
  type CentralInitiative,
  compareDougCentralDecisions,
  type DougCentralDecisionKind,
  type DougCentralRisk,
} from "@dougbot/ui/doug-central";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md): one person's command center over every workspace they are in,
 * through each workspace's Doug. These are the API's shapes (`/api/app/doug-central*`) and the rules every app applies
 * to them; the order, the urgency and the offer are `@dougbot/ui/doug-central`'s, the same the server applies.
 */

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

/** Only `active` workspaces are acted on; `suspended` ones are not read. */
export type DougCentralStanding = "active" | "hold" | "suspended" | "deleting";

export interface DougCentralPrefs {
  enabled: boolean;
  /** The person said no to the offer: the apps don't offer it again. */
  offerDismissed: boolean;
  /** The apps open in Doug Central (only while it is on). */
  startHere: boolean;
}

/** `GET /me`'s `dougCentral` and the overview's `prefs`. */
export interface DougCentralPrefsView extends DougCentralPrefs {
  /** Offer Doug Central now: two or more workspaces the person can work in, not on, never said no. */
  shouldOffer: boolean;
}

export interface DougCentralWorkspace {
  orgId: string;
  name: string;
  logo: string | null;
  color: DougColor;
  colorChosen: boolean;
  standing: DougCentralStanding;
  /** `unavailable`: its read failed or was slow; the other workspaces are unaffected. */
  state: "ok" | "unavailable";
  /** The person may write to its Doug from Doug Central now. */
  canTalk: boolean;
  doug: { agentId: string; name: string; handle: string; dmChannelId: string | null } | null;
  activity: { working: number; open: number; dougWorking: boolean };
  decisions: number;
  /** Absent on servers before personal follow-ups. */
  initiatives?: CentralInitiative[];
  unread: number;
  waiting: number;
  lastMessage: { id: string; text: string; at: string; fromDoug: boolean } | null;
}

export type DougCentralAction = "approve" | "adjust" | "refuse" | "delegate";

export interface DougCentralDecision {
  /** `${kind}:${targetId}`: unique within one server's answer. */
  key: string;
  kind: DougCentralDecisionKind;
  targetId: string;
  orgId: string;
  title: string;
  detail: string | null;
  /** `detail` is outside text (a client's words): show it as such. */
  outside: boolean;
  agent: { id: string; name: string } | null;
  client: string | null;
  createdAt: string;
  dueAt: string | null;
  risk: DougCentralRisk;
  actions: DougCentralAction[];
  /** It carries a draft to read before approving: open it first. */
  review: boolean;
  open: {
    place: "conversation" | "proposals" | "portal";
    channelId: string | null;
    threadId: string | null;
    messageId: string | null;
    link: string | null;
  };
}

export interface DougCentralOverview {
  workspaces: DougCentralWorkspace[];
  decisions: DougCentralDecision[];
  prefs: DougCentralPrefsView;
  generatedAt: string;
}

export interface DougCentralTask {
  runId: string;
  orgId: string;
  agent: { id: string; name: string } | null;
  label: string | null;
  status: string;
  routine: string | null;
  background: boolean;
  betweenAgents: boolean;
  channelId: string;
  threadId: string | null;
  at: string;
  tool: string | null;
}

export interface DougCentralActivity {
  workspaces: {
    orgId: string;
    standing: DougCentralStanding;
    state: "ok" | "unavailable";
    inProgress: DougCentralTask[];
    done: DougCentralTask[];
    /** Work there the person may not see: how much, never what. */
    hidden: number;
  }[];
  generatedAt: string;
}

export interface DougCentralChapter {
  orgId: string;
  name: string;
  color: DougColor;
  standing: DougCentralStanding;
  state: "ok" | "unavailable";
  facts: { decisions: number; inProgress: number; done: number; unread: number };
  /** The transcript, and what its audio says. */
  text: string;
  /** Its audio can be asked for (`DougCentralApi.audioUrl`). */
  audio: boolean;
}

export interface DougCentralBriefing {
  lang: "pt" | "en";
  chapters: DougCentralChapter[];
  /** False: the server has no voice; show the chapters' text. */
  audioAvailable: boolean;
  generatedAt: string;
}

export type DougCentralSendResult =
  | { orgId: string; ok: true; channelId: string; messageId: string }
  | { orgId: string; ok: false; code: string; message: string };

export interface DougCentralRoute {
  /** `none`: nothing points anywhere; the person picks. */
  mode: "one" | "several" | "all" | "none";
  orgIds: string[];
  candidates: { orgId: string; score: number; reasons: ("name" | "agent" | "decision" | "all")[] }[];
}

export interface DougCentralDecideInput {
  orgId: string;
  kind: DougCentralDecisionKind;
  targetId: string;
  decision: "approve" | "adjust" | "refuse";
  /** Required for `adjust`: the words the agent gets. */
  reason?: string;
}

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

/**
 * Several accounts' or servers' answers in one view: workspaces in each answer's order, decisions in the one triage
 * order, every key prefixed by its source. Each decision still acts only through the account it came from.
 */
export function mergeDougCentralOverviews(sources: readonly DougCentralSource[]): MergedDougCentral {
  const workspaces = sources.flatMap(({ source, overview }) => overview.workspaces.map((w) => ({ ...w, source })));
  const decisions = sources
    .flatMap(({ source, overview }) => overview.decisions.map((d) => ({ ...d, source, key: `${source}|${d.key}` })))
    .sort(compareDougCentralDecisions);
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
