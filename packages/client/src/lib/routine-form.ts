import { type RecurrenceRule, zonedInstant } from "@dougbot/ui/recurrence";
import { ROUTINE_EVENTS as events } from "@dougbot/ui/routine-events";
import type {
  MailFolder,
  Routine,
  RoutineConnectorTrigger,
  RoutineEmailFilter,
  RoutineEvent,
  RoutineInput,
  RoutinePatch,
  RoutineReport,
  RoutineTarget,
  RoutineTargetInput,
} from "../api/types";
import { defaultRule, fromApiRule, toApiRule } from "./recurrence";
import { isEventDriven } from "./routine-view";
import { zoneWall } from "./zone-clock";

// MCP subscriptions require an additional picker on the web.
export const ROUTINE_EVENTS: RoutineEvent[] = events.filter(
  (event) => event !== "mcp.event" && event !== "email.received" && event !== "webhook.received",
);

/** A one-off as the form displays it, to the minute in the selected zone. */
export function onceRule(at: string, timezone: string): RecurrenceRule {
  const wall = zoneWall(new Date(at), timezone);
  if (!wall) throw new RangeError("Invalid date or time zone");
  return { freq: "once", interval: 1, times: [wall.time], timezone, start: wall.day };
}

/** A one-off rule's instant, as the API takes it. */
export const onceAt = (rule: RecurrenceRule) =>
  zonedInstant(rule.start, rule.times[0] ?? "09:00", rule.timezone).toISOString();

export const TARGET_DM = "dm";
export const TARGET_ARTIFACT = "artifact";
/** Editing a routine made in the chat (a thread or DM): keep where it delivers. */
export const TARGET_KEEP = "keep";

/** Where a routine delivers, as the form's choice (a channel's id, or one of the words above). */
export function targetChoice(target: RoutineTarget | undefined): string {
  if (!target) return "";
  if (target.type === "channel") return target.channelId;
  if (target.type === "dm") return TARGET_DM;
  if (target.type === "artifact") return TARGET_ARTIFACT;
  return TARGET_KEEP;
}

// ── "Quando chegar um email" ────────────────────────────────────────────────

export const INBOX = "INBOX";

/** The inbox among a mailbox's folders (by role, then by name), or the IMAP name. */
export const inboxOf = (folders: readonly MailFolder[] | undefined) =>
  folders?.find((f) => f.role === "inbox")?.id ?? folders?.find((f) => f.id.toUpperCase() === INBOX)?.id ?? INBOX;

export const isInbox = (folder: string) => folder.toUpperCase() === INBOX;

/** Only the filters that say something (empty ones are left out of the trigger). */
export function cleanFilter(filter: RoutineEmailFilter): RoutineEmailFilter {
  return {
    ...(filter.from && filter.from.length > 0 ? { from: filter.from } : {}),
    ...(filter.subject?.trim() ? { subject: filter.subject.trim() } : {}),
    ...(filter.text?.trim() ? { text: filter.text.trim() } : {}),
  };
}

export interface EmailDraft {
  accountId: string;
  folder: string;
  filter: RoutineEmailFilter;
}

/** The email trigger a routine has (new, or another kind: none picked yet, the inbox). */
export const emailDraftOf = (r: Routine | undefined): EmailDraft =>
  r?.trigger.type === "email"
    ? { accountId: r.trigger.accountId, folder: r.trigger.folder, filter: r.trigger.filter ?? {} }
    : { accountId: "", folder: "", filter: {} };

// ── The form ────────────────────────────────────────────────────────────────

export type TriggerKind = "schedule" | "event" | "email" | "webhook" | "connector";

/** "Email no MillionSend" (ADR 0130): the connection and the inbox's address, sender and subject filters. */
export interface ConnectorDraft {
  connectionId: string;
  filter: RoutineConnectorTrigger["filter"];
}

/** Only the filters that say something. */
export const cleanConnectorFilter = (f: RoutineConnectorTrigger["filter"]): RoutineConnectorTrigger["filter"] => ({
  ...(f.to?.trim() ? { to: f.to.trim().toLowerCase() } : {}),
  ...(f.from?.length ? { from: f.from } : {}),
  ...(f.subject?.trim() ? { subject: f.subject.trim() } : {}),
});

export const MILLIONSEND_EMAIL: RoutineConnectorTrigger["event"] = "millionsend.email.received";
const connectorTrigger = (c: ConnectorDraft) => ({
  type: "connector" as const,
  connectionId: c.connectionId,
  event: MILLIONSEND_EMAIL,
  inboxId: null,
  filter: cleanConnectorFilter(c.filter),
});

/** The phrase the routine was written with, as the person wrote it (made with the web's picker, or new: none). */
export const phraseOf = (r: Routine | undefined) => (r?.trigger.type === "schedule" ? (r.trigger.phrase ?? "") : "");

/** The zone a routine runs in ("" for one started by an event, an email or a webhook call). */
export const zoneOf = (r: Routine | undefined) =>
  r && (r.trigger.type === "schedule" || r.trigger.type === "once") ? r.trigger.timezone || "UTC" : "";

export const isUtc = (z: string) => z === "UTC" || z === "Etc/UTC";

/** A routine read in UTC (made before time zones): the form starts in my zone, with a hint to keep UTC. */
export const wasUtc = (r: Routine | undefined) => Boolean(r && !isEventDriven(r) && isUtc(zoneOf(r)));

/** The rule a routine runs on, in `zone` (new, or an old cron-only routine: today's weekday at 09:00). */
export function ruleOf(r: Routine | undefined, zone: string, today = new Date()): RecurrenceRule {
  if (r?.trigger.type === "once") return onceRule(r.trigger.at, zone);
  const base = defaultRule(zone, today);
  if (r?.trigger.type === "schedule" && r.trigger.rule)
    return { ...fromApiRule(r.trigger.rule, base.start), timezone: zone };
  if (!r || r.trigger.type === "schedule") return base;
  return { freq: "weekly", interval: 1, byWeekday: ["MO"], times: ["09:00"], timezone: zone, start: base.start };
}

/** What the form holds. */
export interface RoutineDraft {
  agentId: string;
  /** `targetChoice`: a channel's id, `dm`, `artifact` or `keep`. */
  target: string;
  prompt: string;
  name: string;
  kind: TriggerKind;
  event: RoutineEvent;
  email: EmailDraft;
  connector: ConnectorDraft;
  rule: RecurrenceRule;
  active: boolean;
  report: RoutineReport;
  aiMode: "agent" | "own";
  aiModel: string;
}

/** The form for a new routine, or starting from one (`zone`: the zone the form shows). */
export function draftOf(r: Routine | undefined, zone: string, today = new Date()): RoutineDraft {
  return {
    agentId: r?.agentId ?? "",
    target: targetChoice(r?.target),
    prompt: r?.prompt ?? "",
    name: r?.name ?? "",
    kind: r && isEventDriven(r) ? (r.trigger.type as TriggerKind) : "schedule",
    event: r?.trigger.type === "event" ? r.trigger.event : "sentry.issue_created",
    email: emailDraftOf(r),
    connector:
      r?.trigger.type === "connector"
        ? { connectionId: r.trigger.connectionId, filter: r.trigger.filter }
        : { connectionId: "", filter: {} },
    rule: ruleOf(r, zone, today),
    active: r?.active ?? true,
    report: r?.report ?? "when_new",
    aiMode: r?.brain?.own ? "own" : "agent",
    aiModel: r?.brain?.model ?? "auto",
  };
}

export function draftTarget(d: Pick<RoutineDraft, "target">): RoutineTargetInput {
  if (d.target === TARGET_DM) return { type: "dm" };
  if (d.target === TARGET_ARTIFACT) return { type: "artifact" };
  return { type: "channel", channelId: d.target };
}

const emailTrigger = (e: EmailDraft) => ({
  type: "email" as const,
  accountId: e.accountId,
  folder: e.folder || INBOX,
  filter: cleanFilter(e.filter),
});

/** What starts it, as the API takes it: a webhook call, an email, an event, a one-off (its instant) or the rule. */
export function draftTrigger(
  d: Pick<RoutineDraft, "kind" | "event" | "email" | "connector" | "rule">,
): RoutineInput["trigger"] {
  if (d.kind === "connector") return connectorTrigger(d.connector);
  if (d.kind === "webhook") return { type: "webhook" };
  if (d.kind === "email") return emailTrigger(d.email);
  if (d.kind === "event") return { type: "event", event: d.event };
  if (d.rule.freq === "once") return { type: "once", at: onceAt(d.rule), timezone: d.rule.timezone };
  return { type: "schedule", rule: toApiRule(d.rule) };
}

/** A new routine from the form (an empty name lets the server name it). */
export function draftInput(d: RoutineDraft): RoutineInput {
  return {
    ...(d.name.trim() ? { name: d.name.trim() } : {}),
    agentId: d.agentId,
    prompt: d.prompt.trim(),
    target: draftTarget(d),
    trigger: draftTrigger(d),
    report: d.report,
    ...(d.aiMode === "own" ? { brain: { model: d.aiModel || "auto" } } : {}),
  };
}

type DraftFields = Omit<RoutineDraft, "active" | "aiMode" | "aiModel">;

/** Compare the field as displayed: a one-off can have hidden seconds, or fall in the second copy
 * of a repeated hour. Keep the saved instant when its wall time is untouched. */
function changedTrigger(original: Routine["trigger"], d: DraftFields, savedRule: string, picked: boolean) {
  const type = d.kind === "schedule" && d.rule.freq === "once" ? "once" : d.kind;
  if (type !== original.type) return draftTrigger(d);
  switch (original.type) {
    case "once": {
      const wall = zoneWall(new Date(original.at), d.rule.timezone);
      if (wall?.day === d.rule.start && wall.time === d.rule.times[0]) return;
      break;
    }
    case "schedule": {
      // A cron has no editable rule. Its placeholder only replaces it after an explicit selection.
      if (!original.rule && !picked) return;
      const rule = toApiRule(d.rule);
      if (original.rule && JSON.stringify(rule) === savedRule) return;
      return { type: "schedule" as const, rule };
    }
    case "event":
      if (original.event === d.event) return;
      break;
    case "webhook":
      return;
    case "email":
    case "connector": {
      const before =
        original.type === "email"
          ? emailTrigger({ ...original, filter: original.filter ?? {} })
          : connectorTrigger(original);
      const trigger = draftTrigger(d);
      return JSON.stringify(before) === JSON.stringify(trigger) ? undefined : trigger;
    }
  }
  return draftTrigger(d);
}

export function changedFields(r: Routine, d: DraftFields, savedRule: string, picked = false): RoutinePatch {
  const patch: RoutinePatch = {};
  if (d.name.trim() && d.name.trim() !== r.name) patch.name = d.name.trim();
  if (r.prompt !== null && d.prompt.trim() !== r.prompt) patch.prompt = d.prompt.trim();
  if (d.agentId !== r.agentId) patch.agentId = d.agentId;
  if (d.target !== TARGET_KEEP && d.target !== targetChoice(r.target)) patch.target = draftTarget(d);
  const trigger = changedTrigger(r.trigger, d, savedRule, picked);
  if (trigger) patch.trigger = trigger;
  if (d.report !== r.report) patch.report = d.report;
  return patch;
}

export function draftChanges(r: Routine, d: RoutineDraft, savedRule: string, ruleTyped = false): RoutinePatch {
  const patch = changedFields(r, d, savedRule, ruleTyped);
  if (d.active !== r.active) patch.active = d.active;
  const hadOwn = Boolean(r.brain?.own);
  if (d.aiMode === "agent" && hadOwn) {
    patch.brain = null;
  } else if (
    d.aiMode === "own" &&
    (!hadOwn || (r.brain?.kind === "model" && (r.brain?.model ?? "auto") !== (d.aiModel || "auto")))
  ) {
    patch.brain = { model: d.aiModel || "auto" };
  }
  return patch;
}
