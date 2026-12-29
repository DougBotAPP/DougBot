import { dateFormat } from "@dougbot/i18n/format";
import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import {
  DOUG_CENTRAL_DELEGATE_MAX,
  DOUG_CENTRAL_INSTRUCTION_MAX,
  DOUG_CENTRAL_MIN_WORKSPACES,
  DOUG_CENTRAL_TARGETS_MAX,
  dougCentralUrgency,
  inDougCentral,
} from "@dougbot/ui/doug-central";
import type { TFunction } from "i18next";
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
  const byOrg = new Map<string, { orgId: string; name: string; color: DougColor | null; count: number }>();
  for (const d of decisions) {
    if (!d.actions.includes("delegate")) continue;
    const group = byOrg.get(d.orgId);
    if (group) group.count++;
    else byOrg.set(d.orgId, { orgId: d.orgId, name: "", color: null, count: 1 });
  }
  let missing = byOrg.size;
  if (missing)
    for (const w of workspaces) {
      const group = byOrg.get(w.orgId);
      if (group && group.color === null) {
        group.name = w.name;
        group.color = w.color;
        if (!--missing) break;
      }
    }
  return [...byOrg.values()];
}

/** Reject oversized batches before submitting. The server counts UTF-16 units after trimming. */
export function delegationError(t: TFunction, items: number, groups: number, words: string) {
  if (groups > DOUG_CENTRAL_TARGETS_MAX) return t("dougCentral.composer.tooMany", { count: DOUG_CENTRAL_TARGETS_MAX });
  if (items > DOUG_CENTRAL_DELEGATE_MAX) return t("errors.said.tooMany");
  const length = words.trim().length;
  return length > DOUG_CENTRAL_INSTRUCTION_MAX
    ? t("common.overLimit", { length, max: DOUG_CENTRAL_INSTRUCTION_MAX })
    : null;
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

/** About how long the round takes read aloud, in seconds (a calm voice reads about 2.5 words a second). */
export function briefingSeconds(briefing: Pick<DougCentralBriefing, "chapters"> | undefined): number {
  if (!briefing) return 0;
  const words = briefing.chapters.reduce((n, c) => n + c.text.split(/\s+/).filter(Boolean).length, 0);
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

/** The Doug's own name (what the workspace calls it), else "Doug". */
export const dougName = (w: Pick<DougCentralWorkspace, "doug"> | undefined, fallback: string) =>
  w?.doug?.name?.trim() || fallback;

export function pulseText(t: TFunction, pulse: DougPulse) {
  if (pulse.kind === "followUps") return `${t("proactivity.follow")} · ${pulse.count}`;
  return "count" in pulse
    ? t(`dougCentral.roster.pulse.${pulse.kind}`, { count: pulse.count })
    : t(`dougCentral.roster.pulse.${pulse.kind}`);
}

/** "Até 10h", "Até 22 dez", "Atrasada": how soon a decision is due, in the person's language. */
export function dueText(t: TFunction, locale: string, dueAt: string | null, now = new Date()) {
  const urgency = dougCentralUrgency(dueAt, now);
  if (urgency === "none" || !dueAt) return null;
  if (urgency === "overdue") return { urgency, text: t("dougCentral.triage.due.overdue") };
  const at = new Date(dueAt);
  if (urgency === "later") {
    const date = dateFormat(locale, { day: "numeric", month: "short" }).format(at);
    return { urgency, text: t("dougCentral.triage.due.byDate", { date }) };
  }
  const time = dateFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
  return { urgency, text: t("dougCentral.triage.due.byTime", { time }) };
}

/** What the conversation shows: main messages with words, never a run's quiet first line (`meta.ack`) or a thread's. */
export const shownInCentralChat = (m: { threadId: string | null; body: string; meta?: unknown }) =>
  m.threadId === null && m.body.trim().length > 0 && !(m.meta as { ack?: unknown } | undefined)?.ack;

/** The decision `step` away from the one at `index`, going round. */
export function stepDecision<T extends { key: string }>(
  decisions: readonly T[],
  index: number,
  step: number,
): T | null {
  if (decisions.length === 0) return null;
  const n = decisions.length;
  return decisions[(((index + step) % n) + n) % n] ?? null;
}

/** The decision in front: the one the person chose while it waits, else the first (the triage's order). */
export function heroIndex(decisions: readonly { key: string }[], key: string | null): number {
  if (!key) return 0;
  return Math.max(
    0,
    decisions.findIndex((d) => d.key === key),
  );
}

/** A batch's selection with `key` added or taken out. */
export function toggled(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** The selection with only what still waits (a decided or delegated decision leaves it). */
export function stillSelected(
  selected: ReadonlySet<string>,
  decisions: Set<string> | readonly Pick<DougCentralDecision, "key" | "actions">[],
): Set<string> {
  if (!selected.size) return new Set();
  const keys = decisions instanceof Set ? decisions : new Set(delegableKeys(decisions));
  return new Set([...selected].filter((k) => keys.has(k)));
}

/** Every decision of the batch that can be handed to its Doug. */
export const delegableKeys = (decisions: readonly Pick<DougCentralDecision, "key" | "actions">[]) =>
  decisions.filter((d) => d.actions.includes("delegate")).map((d) => d.key);
