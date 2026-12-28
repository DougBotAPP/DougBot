import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import { DOUG_CENTRAL_MIN_WORKSPACES, inDougCentral } from "@dougbot/ui/doug-central";
import type { Me } from "../api/types";
import type {
  DougCentralActivity,
  DougCentralBriefing,
  DougCentralDecision,
  DougCentralOverview,
  DougCentralWorkspace,
  MergedDougCentral,
} from "./doug-central";
import { talkableWorkspaces } from "./doug-central";
import { settingUp } from "./guards";

/**
 * What Doug Central's screens show, as rules every app draws the same way (docs/adr/doug-0212-doug-central.md, its
 * addendum of 2026-12-18 on the screens): a Doug's pulse, the triage's counts, where a send goes, where a decision
 * opens and when the app opens in Doug Central. Pure, so the web, the desktop and the phone read one answer.
 */

/** Only this account's groups may link or act here. A remote server can have the same org and item ids. */
export function centralFollowUps(
  workspaces: MergedDougCentral["workspaces"],
  source: string,
  memberships: ReadonlySet<string>,
) {
  return workspaces.flatMap(({ orgId, name, color, standing, state, source: owner, initiatives }) => {
    if (owner !== source || !memberships.has(orgId) || standing !== "active" || state !== "ok") return [];
    const items = initiatives?.filter(inDougCentral);
    return items?.length ? [{ orgId, name, color, items }] : [];
  });
}

export type CentralFollowUpGroup = ReturnType<typeof centralFollowUps>[number];

/** What a Doug's card says under its name, the most pressing first. */
export type DougPulse =
  | { kind: "unavailable" | "suspended" | "deleting" | "hold" | "noDoug" | "dougWorking" | "idle" }
  | { kind: "decisions" | "working" | "unread" | "followUps"; count: number };

export function dougPulse(w: DougCentralWorkspace): DougPulse {
  if (w.state === "unavailable") return { kind: "unavailable" };
  if (w.standing === "suspended" || w.standing === "deleting" || w.standing === "hold") return { kind: w.standing };
  if (!w.doug) return { kind: "noDoug" };
  if (w.decisions > 0) return { kind: "decisions", count: w.decisions };
  if (w.activity.working > 0) return { kind: "working", count: w.activity.working };
  if (w.activity.dougWorking) return { kind: "dougWorking" };
  if (w.unread > 0) return { kind: "unread", count: w.unread };
  if (w.initiatives?.length) return { kind: "followUps", count: w.initiatives.length };
  return { kind: "idle" };
}

/** The Doug works now: its card's presence dot is lit. */
export const dougIsLive = (w: DougCentralWorkspace) =>
  w.state === "ok" && w.standing === "active" && (w.activity.dougWorking || w.activity.working > 0);

/** A card that can't be acted on now (closed, unreadable): shown apart, never hiding the others. */
export const dougIsDimmed = (w: DougCentralWorkspace) => w.state === "unavailable" || w.standing !== "active";

export interface DougCentralCounts {
  decisions: number;
  inProgress: number;
  done: number;
  /** Workspaces whose read failed or was slow. */
  unavailable: number;
}

/** The triage's tab counts: decisions from the overview, work from the activity (absent: not read yet). */
export function dougCentralCounts(
  overview: Pick<DougCentralOverview, "decisions" | "workspaces"> | undefined,
  activity?: DougCentralActivity,
): DougCentralCounts {
  const work = activity?.workspaces ?? [];
  return {
    decisions: overview?.decisions.length ?? 0,
    inProgress: work.reduce((n, w) => n + w.inProgress.length, 0),
    done: work.reduce((n, w) => n + w.done.length, 0),
    unavailable: overview?.workspaces.filter((w) => w.state === "unavailable").length ?? 0,
  };
}

/** Who the global command sends to: Automático asks first, then the person confirms. */
export type DougCentralTarget =
  | { mode: "auto" }
  | { mode: "one"; orgId: string }
  | { mode: "several"; orgIds: string[] }
  | { mode: "all" };

/** The send's workspaces for a chosen target (none for Automático, which asks `route` first). */
export function targetOrgIds(target: DougCentralTarget, workspaces: readonly DougCentralWorkspace[]): string[] {
  const open = talkableWorkspaces(workspaces).map((w) => w.orgId);
  if (target.mode === "auto") return [];
  if (target.mode === "all") return open;
  const wanted = new Set(target.mode === "one" ? [target.orgId] : target.orgIds);
  return open.filter((id) => wanted.has(id));
}

/** A send of more than one Doug, or Automático, is confirmed before it goes; one chosen Doug goes at once. */
export const targetNeedsConfirm = (target: DougCentralTarget) => target.mode !== "one";

/** Where a decision opens in its own workspace: its conversation, the proposals, or the Portal. */
export type DougCentralPlace =
  | { kind: "channel"; orgId: string; channelId: string; threadId: string | null; messageId: string | null }
  | { kind: "proposals"; orgId: string; proposalId?: string }
  | { kind: "portal"; orgId: string; link: string | null }
  | { kind: "workspace"; orgId: string };

export function decisionPlace(d: DougCentralDecision): DougCentralPlace {
  const { place, channelId, threadId, messageId, link } = d.open;
  if (place === "conversation" && channelId) return { kind: "channel", orgId: d.orgId, channelId, threadId, messageId };
  if (place === "proposals")
    return { kind: "proposals", orgId: d.orgId, ...(d.kind === "proposal" ? { proposalId: d.targetId } : {}) };
  if (place === "portal") return { kind: "portal", orgId: d.orgId, link };
  return { kind: "workspace", orgId: d.orgId };
}

/**
 * Approving this asks the person once more: an outbound message, an irreversible action or a draft to read. Doug
 * Central never approves on a single press what the workspace's own card would make them read.
 */
export const approveNeedsConfirm = (d: Pick<DougCentralDecision, "risk" | "review">) => d.risk === "high" || d.review;

/** Decisions that can be handed to their Doug, per workspace in the triage's order: the batch's confirmation. */
export function delegateGroups(
  decisions: readonly DougCentralDecision[],
  workspaces: readonly Pick<DougCentralWorkspace, "orgId" | "name" | "color">[],
): { orgId: string; name: string; color: DougColor | null; count: number }[] {
  const byOrg = new Map<string, number>();
  for (const d of decisions) if (d.actions.includes("delegate")) byOrg.set(d.orgId, (byOrg.get(d.orgId) ?? 0) + 1);
  if (byOrg.size === 0) return [];
  const wsById = new Map<string, Pick<DougCentralWorkspace, "orgId" | "name" | "color">>();
  for (const w of workspaces) if (!wsById.has(w.orgId)) wsById.set(w.orgId, w);
  const out: { orgId: string; name: string; color: DougColor | null; count: number }[] = [];
  for (const [orgId, count] of byOrg) {
    const w = wsById.get(orgId);
    out.push({ orgId, name: w?.name ?? "", color: w?.color ?? null, count });
  }
  return out;
}

/** The overview with one Doug's color as the person just picked it, before the server answers (null: its default). */
export function withDougColor<T extends DougCentralOverview | undefined>(
  overview: T,
  orgId: string,
  color: DougColor | null,
): T {
  if (!overview) return overview;
  return {
    ...overview,
    workspaces: overview.workspaces.map((w) =>
      w.orgId === orgId ? { ...w, color: color ?? w.color, colorChosen: color !== null } : w,
    ),
  };
}

function countWords(text: string): number {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const space =
      code === 32 ||
      (code >= 9 && code <= 13) ||
      (code >= 0xa0 &&
        (code === 0xa0 ||
          code === 0x1680 ||
          (code >= 0x2000 && code <= 0x200a) ||
          code === 0x2028 ||
          code === 0x2029 ||
          code === 0x202f ||
          code === 0x205f ||
          code === 0x3000 ||
          code === 0xfeff));
    if (space) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      count++;
    }
  }
  return count;
}

/** About how long the round takes read aloud, in seconds (a calm voice reads about 2.5 words a second). */
export function briefingSeconds(briefing: Pick<DougCentralBriefing, "chapters"> | undefined): number {
  if (!briefing) return 0;
  let words = 0;
  for (let i = 0; i < briefing.chapters.length; i++) {
    words += countWords((briefing.chapters[i] as DougCentralBriefing["chapters"][number]).text);
  }
  return Math.round(words / 2.5);
}

/** "0:24", "1:05". */
export const clockOf = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The person's workspaces Doug Central counts: those set up (one still in its onboarding waits). */
export const centralWorkspaces = (me: Pick<Me, "organizations">) => me.organizations.filter((o) => !settingUp(o));

/** The switcher's "Doug Central" entry: on a server that has it, once it's on or there are two workspaces to gather. */
export function showsDougCentralEntry(me: Pick<Me, "organizations" | "dougCentral">): boolean {
  if (!me.dougCentral) return false;
  return me.dougCentral.enabled || centralWorkspaces(me).length >= DOUG_CENTRAL_MIN_WORKSPACES;
}

/** The app opens in Doug Central: it's on, the person chose it, and there is more than one workspace to gather. */
export function startsInDougCentral(me: Pick<Me, "organizations" | "dougCentral">): boolean {
  const prefs = me.dougCentral;
  return Boolean(prefs?.enabled && prefs.startHere && centralWorkspaces(me).length >= DOUG_CENTRAL_MIN_WORKSPACES);
}

/** A send's idempotency key (`dispatch`'s `clientId`): one per press, kept by a retry of the same press. */
export function dougCentralClientId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `dc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
