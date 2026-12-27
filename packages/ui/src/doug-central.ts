import type { DougColor } from "./brand/doug-colors";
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

const RISK_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

const digit = (iso: string, i: number) => {
  const d = iso.charCodeAt(i) - 48;
  return d >= 0 && d <= 9 ? d : -1;
};

const time = (iso: string | null): number | null => {
  if (!iso) return null;
  if (
    iso.length === 24 &&
    iso.charCodeAt(4) === 45 &&
    iso.charCodeAt(7) === 45 &&
    iso.charCodeAt(10) === 84 &&
    iso.charCodeAt(13) === 58 &&
    iso.charCodeAt(16) === 58 &&
    iso.charCodeAt(19) === 46 &&
    iso.charCodeAt(23) === 90
  ) {
    const y0 = digit(iso, 0);
    const y1 = digit(iso, 1);
    const y2 = digit(iso, 2);
    const y3 = digit(iso, 3);
    const mo0 = digit(iso, 5);
    const mo1 = digit(iso, 6);
    const d0 = digit(iso, 8);
    const d1 = digit(iso, 9);
    const h0 = digit(iso, 11);
    const h1 = digit(iso, 12);
    const mi0 = digit(iso, 14);
    const mi1 = digit(iso, 15);
    const s0 = digit(iso, 17);
    const s1 = digit(iso, 18);
    const ms0 = digit(iso, 20);
    const ms1 = digit(iso, 21);
    const ms2 = digit(iso, 22);
    if ((y0 | y1 | y2 | y3 | mo0 | mo1 | d0 | d1 | h0 | h1 | mi0 | mi1 | s0 | s1 | ms0 | ms1 | ms2) >= 0) {
      const y = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
      const mo = mo0 * 10 + mo1;
      const d = d0 * 10 + d1;
      const h = h0 * 10 + h1;
      const mi = mi0 * 10 + mi1;
      const s = s0 * 10 + s1;
      const ms = ms0 * 100 + ms1 * 10 + ms2;
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 28 && h <= 23 && mi <= 59 && s <= 59) {
        return Date.UTC(y, mo - 1, d, h, mi, s, ms);
      }
      if (mo >= 1 && mo <= 12 && d >= 29 && d <= 31 && h <= 23 && mi <= 59 && s <= 59) {
        const utc = Date.UTC(y, mo - 1, d, h, mi, s, ms);
        // Verify calendar day did not roll over (matches Date.parse for valid dates; falls back otherwise).
        if (new Date(utc).getUTCMonth() === mo - 1) return utc;
      }
    }
  }
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

interface CachedOrderTimes {
  dueAt: string | null;
  due: number | null;
  createdAt: string;
  created: number;
}

const orderTimeCache = new WeakMap<DougCentralDecisionOrder, CachedOrderTimes>();

function orderTimes(order: DougCentralDecisionOrder): CachedOrderTimes {
  let cached = orderTimeCache.get(order);
  if (cached && cached.dueAt === order.dueAt && cached.createdAt === order.createdAt) return cached;
  cached = {
    dueAt: order.dueAt,
    due: time(order.dueAt),
    createdAt: order.createdAt,
    created: time(order.createdAt) ?? 0,
  };
  orderTimeCache.set(order, cached);
  return cached;
}

/**
 * The triage's order: what is due first (a decision with a date before one without), then the riskier, then the one
 * waiting longest; the key settles the rest, so every device shows the same order.
 */
export function compareDougCentralDecisions(a: DougCentralDecisionOrder, b: DougCentralDecisionOrder): number {
  const ta = orderTimes(a);
  const tb = orderTimes(b);
  if (ta.due !== tb.due) {
    if (ta.due === null) return 1;
    if (tb.due === null) return -1;
    return ta.due - tb.due;
  }
  const ra = RISK_RANK[a.risk] ?? -1;
  const rb = RISK_RANK[b.risk] ?? -1;
  if (ra !== rb) return ra - rb;
  if (ta.created !== tb.created) return ta.created - tb.created;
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

/** Only `active` workspaces are acted on; `suspended` ones are not read. */
export type DougCentralStanding = "active" | "hold" | "suspended" | "deleting";

/** The person's Doug Central choices, across all their workspaces. */
export interface DougCentralPrefs {
  /** They turned Doug Central on. */
  enabled: boolean;
  /** They said no to the offer: the app never offers it again (they can still turn it on). */
  offerDismissed: boolean;
  /** The app opens in Doug Central (only while it is on). */
  startHere: boolean;
}

/** `GET /me`'s `dougCentral` and the overview's `prefs`. */
export interface DougCentralPrefsView extends DougCentralPrefs {
  /** Offer Doug Central now: two or more workspaces the person can work in, not on, never said no. */
  shouldOffer: boolean;
}

export interface DougCentralDoug {
  agentId: string;
  name: string;
  handle: string;
  /** The person's conversation with it; null until it is first opened (`dispatch` opens it). */
  dmChannelId: string | null;
}

export interface DougCentralLastMessage {
  id: string;
  /** Its words as a list shows them (`readableWords`), at most `LAST_MESSAGE_CHARS`. */
  text: string;
  at: string;
  /** Written by the Doug (else by the person, or the system). */
  fromDoug: boolean;
}

export interface DougCentralWorkspace {
  orgId: string;
  name: string;
  logo: string | null;
  color: DougColor;
  /** The person picked the color (`chatPrefs.dougColor`); else it is the default. */
  colorChosen: boolean;
  standing: DougCentralStanding;
  /** `unavailable`: its read failed or took too long; the rest of Doug Central is unaffected. */
  state: "ok" | "unavailable";
  /** The person may write to its Doug from Doug Central now (an active workspace, `post`, and they may talk to it). */
  canTalk: boolean;
  doug: DougCentralDoug | null;
  activity: {
    /** Runs at work now in the workspace, anyone's (a count, never what). */
    working: number;
    /** Runs not finished (at work, queued or waiting). */
    open: number;
    /** Its Doug is at work in the conversation with this person. */
    dougWorking: boolean;
  };
  /** Decisions waiting on this person there (as `decisions` lists them). */
  decisions: number;
  /** Absent on servers before personal follow-ups. */
  initiatives?: CentralInitiative[];
  unread: number;
  waiting: number;
  lastMessage: DougCentralLastMessage | null;
}

export interface DougCentralDecision {
  /** `${kind}:${targetId}`: unique across one server's answer. */
  key: string;
  kind: DougCentralDecisionKind;
  /** The approval's or proposal's id; for the Portal, the client and the post (`portalTargetId`). */
  targetId: string;
  orgId: string;
  title: string;
  /** Why it is asked or what the client said, at most `DETAIL_CHARS`. */
  detail: string | null;
  /** `detail` is outside text (a client's words on the Portal): the apps show it as such. */
  outside: boolean;
  agent: { id: string; name: string } | null;
  /** The Portal's client. */
  client: string | null;
  createdAt: string;
  /** When it stops waiting (an approval expires) or is due (a post's date); null: no date. */
  dueAt: string | null;
  risk: DougCentralRisk;
  /** What Doug Central can do with it (`decide` and `delegate`); the rest is done where it lives (`open`). */
  actions: DougCentralAction[];
  /** It carries a draft (an email, a post) the person should read before approving: open it first. */
  review: boolean;
  /** Where it lives in its workspace. */
  open: {
    place: "conversation" | "proposals" | "portal";
    channelId: string | null;
    threadId: string | null;
    messageId: string | null;
    link: string | null;
  };
}

export type DougCentralAction = "approve" | "adjust" | "refuse" | "delegate";

export interface DougCentralOverview {
  workspaces: DougCentralWorkspace[];
  /** Every workspace's decisions in one triage (`compareDougCentralDecisions`), at most `DECISIONS_MAX`. */
  decisions: DougCentralDecision[];
  prefs: DougCentralPrefsView;
  generatedAt: string;
}

export interface DougCentralTask<Status extends string = string> {
  runId: string;
  orgId: string;
  agent: { id: string; name: string } | null;
  /** What it works on (the long work's or the thread's title), never a message's words; null without one. */
  label: string | null;
  status: Status;
  /** The routine behind it, for a routine's run. */
  routine: string | null;
  background: boolean;
  /** A conversation only agents are in: nobody opens it. */
  betweenAgents: boolean;
  channelId: string;
  threadId: string | null;
  /** When it started (in progress) or ended (done). */
  at: string;
  /** The tool it uses now; null when idle or done. */
  tool: string | null;
}

export interface DougCentralWorkspaceActivity<Status extends string = string> {
  orgId: string;
  standing: DougCentralStanding;
  state: "ok" | "unavailable";
  inProgress: DougCentralTask<Status>[];
  /** Ended in the last 24 hours, the latest first: done, failed or stopped. */
  done: DougCentralTask<Status>[];
  /** Work there the person may not see: how much, never what. */
  hidden: number;
}

export interface DougCentralActivity<Status extends string = string> {
  workspaces: DougCentralWorkspaceActivity<Status>[];
  generatedAt: string;
}

export interface DougCentralChapter {
  orgId: string;
  name: string;
  color: DougColor;
  standing: DougCentralStanding;
  state: "ok" | "unavailable";
  facts: { decisions: number; inProgress: number; done: number; unread: number };
  /** What the chapter says, in the person's language: the transcript, and the words the audio speaks. */
  text: string;
  /** Its audio can be asked for (`GET …/doug-central/briefing/{orgId}/audio`). */
  audio: boolean;
}

export interface DougCentralBriefing {
  lang: "pt" | "en";
  chapters: DougCentralChapter[];
  /** The server speaks: with none, the apps show the chapters' text instead. */
  audioAvailable: boolean;
  generatedAt: string;
}

export type DougCentralSendResult =
  | { orgId: string; ok: true; channelId: string; messageId: string }
  | { orgId: string; ok: false; code: string; message: string };

export type DougCentralRouteReason = "name" | "agent" | "decision" | "all";

export interface DougCentralRouteCandidate {
  orgId: string;
  score: number;
  reasons: DougCentralRouteReason[];
}

export interface DougCentralRoute {
  /** `none`: nothing points anywhere (or two point alike): the person picks. */
  mode: "one" | "several" | "all" | "none";
  /** What it suggests, best first; empty with `none`. */
  orgIds: string[];
  /** Every workspace with any reason, best first. */
  candidates: DougCentralRouteCandidate[];
}

export type DougCentralDecisionChoice = "approve" | "adjust" | "refuse";

export interface DougCentralDecideInput {
  orgId: string;
  kind: DougCentralDecisionKind;
  targetId: string;
  decision: DougCentralDecisionChoice;
  /** Required for `adjust`: the words the agent gets. */
  reason?: string;
}
