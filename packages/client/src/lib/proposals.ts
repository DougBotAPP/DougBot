import { diffLines } from "@dougbot/ui/diff";
import type { TFunction } from "i18next";
import { useMemo, useState } from "react";
import type {
  Agent,
  Memory,
  MemoryUpdate,
  OrgRole,
  OrgSummary,
  Person,
  Proposal,
  ProposalAccessLine,
  ProposalSettingField,
  ProposalSettingLine,
} from "../api/types";
import { formatTime, formatUsd, joinNames } from "./format";
import { agentGrammar } from "./grammar";
import { holdersOf } from "./roles";
import { scopeText } from "./scopes";
import { modeKey } from "./workspace-mode";

/**
 * The workspace a proposal is in, for its context's words: its name, or the workspace itself, whose mode says them. A
 * personal workspace's context is what its person's agents know about them (ADR 0159), never "Personal context".
 */
export type ProposalWorkspace = string | Pick<OrgSummary, "name" | "mode">;

/** The key of the context's words and the name they carry, for `ws`. */
function contextWords<K extends string>(ws: ProposalWorkspace, key: K) {
  return typeof ws === "string" ? { key, org: ws } : { key: modeKey(ws, key), org: ws.name };
}

/*
 * A card of proposed changes in the chat (`memory.updated`, `proposed`, ADR 0092): an agent asked to change its own
 * or its teammates' instructions, roles or apps, or the org context. One proposal per agent and kind of change, each
 * decided by whoever may make that change on the agent's page; the apps lay these rules out.
 */

/** The proposals on a card: every row, or the one an older server named (`proposalId`). */
export const cardProposalIds = (u: Pick<MemoryUpdate, "proposalId" | "proposalIds">): string[] =>
  u.proposalIds?.length ? u.proposalIds : u.proposalId ? [u.proposalId] : [];

/** The proposal cards a message carries: one per proposal in `meta.memoryUpdates`, else its older `meta.proposalId`. */
export function messageProposalCards(meta: Record<string, unknown> | null | undefined): string[][] {
  const updates = Array.isArray(meta?.memoryUpdates) ? (meta.memoryUpdates as Partial<MemoryUpdate>[]) : [];
  const cards = updates.flatMap((u) => (u?.action === "proposed" ? [cardProposalIds(u)] : [])).filter((c) => c.length);
  return cards.length || typeof meta?.proposalId !== "string" ? cards : [[meta.proposalId]];
}

/** What waits on an agent's page: its instructions and the skills it asked to change, both decided from there. */
export const pendingOnAgent = <P extends Pick<Proposal, "agentId" | "status" | "target" | "stale">>(
  list: P[],
  agentId: string,
) =>
  list.filter(
    (p) => p.agentId === agentId && isOpen(p) && (p.target.type === "agent_instructions" || p.target.type === "skill"),
  );

/** The agent that proposed it (older servers: the agent it changes). */
export const proposerOf = (p: Pick<Proposal, "agentId" | "proposedByAgentId">) => p.proposedByAgentId || p.agentId;

/** Still waiting for a decision. */
export const isOpen = (p: Pick<Proposal, "status" | "stale">) => p.status === "pending" && !p.stale;

export const isText = (p: Proposal) => p.target.type === "agent_instructions" || p.target.type === "org_context";

const place = (p: Proposal) => (isOpen(p) ? (p.canDecide ? 0 : 1) : 2);

/** What waits on me first, then what waits on someone else, then what was decided: newest first inside each. */
export function sortProposals(list: Proposal[]) {
  return [...list].sort(
    (a, b) => place(a) - place(b) || (a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? 1 : -1),
  );
}

/**
 * The proposal that opens once `id` is decided: the next one waiting on me in the order shown, then the first above it;
 * null when none is left. `list` is the order from before the decision, which sends a decided one to the end.
 */
export function nextToDecide(list: Proposal[], id: string): string | null {
  const at = list.findIndex((p) => p.id === id);
  const rest = [...list.slice(at + 1), ...list.slice(0, Math.max(at, 0))];
  return rest.find((p) => isOpen(p) && p.canDecide)?.id ?? null;
}

export interface ChangedLine {
  kind: "add" | "del";
  text: string;
}

/** What a text proposal changes: the lines it takes out, then the ones it puts in (blank ones aside). */
export function changedLines(p: Pick<Proposal, "before" | "after">): ChangedLine[] {
  const removed: ChangedLine[] = [];
  const added: ChangedLine[] = [];
  for (const { kind, text } of diffLines(p.before.split("\n"), p.after.split("\n"))) {
    if (kind !== "same" && text.trim()) (kind === "del" ? removed : added).push({ kind, text });
  }
  return removed.concat(added);
}

/**
 * The line that says what a text proposal changes, for a card's short form: the first it adds, past any heading,
 * without its list mark.
 */
export function firstChange(lines: ChangedLine[] | undefined): ChangedLine | undefined {
  const added = (lines ?? []).filter((l) => l.kind === "add");
  const line = added.find((l) => !l.text.trim().startsWith("#")) ?? added[0] ?? lines?.[0];
  return line && { ...line, text: line.text.replace(/^\s*[-*+]\s+/, "") };
}

/** A replacement must show the exact wording, including reordered or repeated lines. */
export function memoryChange(p: Pick<Proposal, "before" | "after">): ChangedLine[] {
  return [
    { kind: "del", text: p.before },
    { kind: "add", text: p.after },
  ];
}

export type ProposalSection =
  | { kind: "text"; lines: ChangedLine[]; rows: Proposal[] }
  | { kind: "role" | "access" | "settings"; rows: Proposal[] };

/**
 * A card's rows by what they change, so each change shows once: text rows (instructions, the org context) that
 * change the same lines together under those lines, then the new roles, then the apps.
 */
export function proposalSections(rows: Proposal[]): ProposalSection[] {
  type Text = Extract<ProposalSection, { kind: "text" }>;
  const text = new Map<string, Text>();
  const same = new Map<string, Map<string, Text>>();
  const role: Proposal[] = [];
  const access: Proposal[] = [];
  const settings: Proposal[] = [];
  for (const p of rows) {
    if (p.target.type === "agent_role") role.push(p);
    else if (p.target.type === "agent_access") access.push(p);
    else if (p.target.type === "agent_settings") settings.push(p);
    else {
      // Identical instructions on teammates need one comparison. Different inputs can still
      // yield identical edits. Memory replacements always retain the complete before and after.
      const memory = p.target.type === "memory";
      const byAfter = memory ? undefined : same.get(p.before);
      let section = byAfter?.get(p.after);
      if (!section) {
        const lines = memory ? memoryChange(p) : changedLines(p);
        const key = JSON.stringify(lines);
        section = text.get(key) ?? { kind: "text", lines, rows: [] };
        text.set(key, section);
        if (byAfter) byAfter.set(p.after, section);
        else if (!memory) same.set(p.before, new Map([[p.after, section]]));
      }
      section.rows.push(p);
    }
  }
  return [
    ...text.values(),
    ...(role.length ? [{ kind: "role" as const, rows: role }] : []),
    ...(access.length ? [{ kind: "access" as const, rows: access }] : []),
    ...(settings.length ? [{ kind: "settings" as const, rows: settings }] : []),
  ];
}

/**
 * What the card's Aceitar and Recusar act on: the open rows the viewer may decide and left switched on. `all`
 * while that is every open row on the card ("Aceitar para todos"), else the button counts them ("Aceitar para 2").
 */
export function chosenRows(rows: Proposal[], off: ReadonlySet<string>) {
  const open = rows.filter(isOpen);
  const chosen = open.filter((p) => p.canDecide && !off.has(p.id));
  return { chosen, all: chosen.length === open.length };
}

/** A switch changes the selection in card order. Only new rows change the comparisons or display order. */
export function useProposalGroup(rows: Proposal[]) {
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const view = useMemo(() => {
    const groups = proposalSections(rows);
    const texts = groups.flatMap((g) => (g.kind === "text" && g.lines.length > 0 ? [g] : []));
    return {
      texts,
      firstLine: firstChange(texts[0]?.lines),
      ordered: groups.flatMap((g) => g.rows),
      waiting: rows.some(isOpen),
      decides: rows.some((p) => isOpen(p) && p.canDecide),
    };
  }, [rows]);
  const toggle = (id: string, on?: boolean) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (on ?? prev.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return { ...view, ...chosenRows(rows, off), off, toggle };
}

/** A row's state in words: decided, stale, or whom it waits for; null while the viewer may decide it. */
export function rowStatus(t: TFunction, p: Proposal): string | null {
  if (p.stale) return t("proposals.stale");
  if (p.status === "accepted") return t("proposals.accepted");
  if (p.status === "refused") return t("proposals.refused");
  if (p.canDecide) return null;
  return p.decider.type === "user" ? t("proposals.waitingFor", { name: p.decider.name }) : t("proposals.waitingAdmin");
}

/** How a decided card ended, in a word: each row's status when they all agree, else how many were accepted. */
export function cardOutcome(t: TFunction, rows: Proposal[]): { accepted: boolean; label: string } {
  const done = rows.filter((p) => p.status === "accepted" && !p.stale).length;
  const states = [...new Set(rows.map((p) => rowStatus(t, p)))];
  const label =
    states.length === 1 && states[0] ? states[0] : t("proposals.acceptedSome", { done, total: rows.length });
  return { accepted: done > 0, label };
}

/**
 * How a decided card ended and who did it: "Aplicado por você", "Recusado por Ana" when one person decided every row
 * the same way, else how it ended (`cardOutcome`: a newer text took its place, or the rows ended apart).
 */
export function cardDecidedBy(t: TFunction, rows: Proposal[], meId: string): string {
  const [first] = rows;
  const by = first?.decidedBy;
  const alike = rows.every((p) => !p.stale && p.status === first?.status && p.decidedBy?.userId === by?.userId);
  if (!first || !by || !alike || first.status === "pending") return cardOutcome(t, rows).label;
  const mine = by.userId === meId;
  if (first.status === "accepted")
    return mine ? t("rightHand.card.appliedByYou") : t("rightHand.card.appliedBy", { name: by.name });
  return mine ? t("rightHand.card.declinedByYou") : t("rightHand.card.declinedBy", { name: by.name });
}

export function proposalReceipt(t: TFunction, rows: Proposal[], meId: string) {
  let at: string | undefined;
  for (const p of rows) if (p.decidedAt && (!at || p.decidedAt > at)) at = p.decidedAt;
  return { done: rows.some((p) => p.status === "accepted" && !p.stale), text: cardDecidedBy(t, rows, meId), at };
}

const conflict = (f: { error: unknown }) => (f.error as { status?: unknown } | null)?.status === 409;
export const staleCount = (failed: { error: unknown }[]) => failed.filter(conflict).length;

export type ProposalFailure = { id: string; error: unknown };

/** A separate failure must never determine what went stale or be hidden by an earlier conflict. */
export function proposalFailures(t: TFunction, rows: Proposal[], failed: ProposalFailure[], memoryIsText = false) {
  const stale = failed.filter(conflict);
  const ids = new Set(stale.map((f) => f.id));
  const agent =
    ids.size && rows.some((p) => ids.has(p.id) && !isText(p) && !(memoryIsText && p.target.type === "memory"));
  return {
    message: stale.length
      ? t(agent ? "proposals.staleSomeAgent" : "proposals.staleSome", { count: stale.length })
      : null,
    other: failed.find((f) => !conflict(f)),
  };
}

/** An app on an access row in the person's language: a built-in scope translated, a connection by its name. */
export const appLabel = (t: TFunction, line: ProposalAccessLine) =>
  line.id.startsWith("connector:")
    ? line.label
    : scopeText(t, { id: line.id, label: line.label, description: "", sensitive: false }).label;

/** What one proposal changes, after "propõe ·": "instruções da Ada", "função do Theo", "contexto da Acme". */
export function proposalTarget(
  t: TFunction,
  p: Proposal,
  agentName: (id: string) => string,
  orgName: ProposalWorkspace,
) {
  if (p.target.type === "org_context") {
    const { key, org } = contextWords(orgName, "proposals.targetContext");
    return t(key, { org });
  }
  if (p.target.type === "memory")
    return p.agentId ? t("origin.agentMemory", { name: agentName(p.agentId) }) : t("origin.teamMemory");
  const g = agentGrammar(agentName(p.target.agentId));
  if (p.target.type === "agent_role") return t("proposals.targetRole", g);
  if (p.target.type === "agent_access") return t("proposals.targetAccess", g);
  if (p.target.type === "agent_settings") return t("proposals.targetSettings", g);
  if (p.target.type === "skill") return t("proposals.targetSkill", { skill: p.target.name });
  return t("proposals.targetInstructions", g);
}

/**
 * The card's head as a key and its values (`<b>` marks the proposer): one row says what it changes; several say how
 * many agents ("instruções de 3 agentes", "mudanças em 2 agentes"), or "mudanças para a Ada" when they are one's.
 */
export function cardHead(
  t: TFunction,
  rows: Proposal[],
  proposer: string,
  agentName: (id: string) => string,
  orgName: ProposalWorkspace,
): {
  key: "proposals.proposes" | "proposals.proposesMany" | "proposals.proposesManyChanges";
  values: Record<string, string | number>;
} {
  const agents = [...new Set(rows.flatMap((p) => (p.target.type === "org_context" ? [] : [p.target.agentId])))];
  const [first] = rows;
  if (rows.length === 1 && first)
    return {
      key: "proposals.proposes",
      values: { agent: proposer, target: proposalTarget(t, first, agentName, orgName) },
    };
  if (agents.length > 1) {
    const key = rows.every((p) => p.target.type === "agent_instructions")
      ? "proposals.proposesMany"
      : "proposals.proposesManyChanges";
    return { key, values: { agent: proposer, count: agents.length } };
  }
  const target = t("proposals.targetChanges", agentGrammar(agentName(agents[0] ?? "")));
  return { key: "proposals.proposes", values: { agent: proposer, target } };
}

/** Why it is proposed, in the person's language: the server's own reasons are codes, an agent's are its words. */
export function proposalWhy(t: TFunction, p: Pick<Proposal, "why" | "whyCode">): string {
  // As text: a server newer than this build may send a code its type does not list yet.
  switch (p.whyCode as string | null | undefined) {
    case "refused":
      return t("proposals.whyCode.refused", { text: p.why });
    case "corrected":
      return t("proposals.whyCode.corrected", { text: p.why });
    case "seen":
      return t("proposals.whyCode.seen");
    case "skill":
      return t("proposals.whyCode.skill");
    case "asked":
      return t("proposals.whyCode.asked");
    case "budget":
      return t("proposals.whyCode.budget");
    case "no_channel":
      return t("proposals.whyCode.noChannel");
    case "idle":
      return t("teamWeek.why.idle");
    case "light_work":
      return t("teamWeek.why.lightWork");
    default:
      return p.why;
  }
}

/** A memory's line: a lesson from a refusal or a correction says so, in the person's language. */
export function memoryLine(t: TFunction, m: Pick<Memory, "text" | "how">): string {
  if (m.how === "refused") return t("memory.fromRefusal", { text: m.text });
  if (m.how === "corrected") return t("memory.fromCorrection", { text: m.text });
  return m.text;
}

const TITLE_KEY = {
  agent_instructions: "proposals.titleInstructions",
  agent_role: "proposals.titleRole",
  agent_access: "proposals.titleAccess",
  agent_settings: "proposals.titleSettings",
  skill: "proposals.titleSkill",
} as const;

/** Its title in the person's language (the server's is English). */
export function proposalTitle(
  t: TFunction,
  p: Proposal,
  orgName: ProposalWorkspace,
  agentName: (id: string) => string,
) {
  const tt = t as unknown as (key: string, options: Record<string, string | undefined>) => string;
  if (p.target.type === "org_context") {
    const { key, org } = contextWords(orgName, "proposals.titleContext");
    return tt(key, { org, defaultValue: p.title });
  }
  if (p.target.type === "memory")
    return p.agentId ? t("proposals.memoryTitle", { name: agentName(p.agentId) }) : t("proposals.memoryTeamTitle");
  return tt(TITLE_KEY[p.target.type], {
    ...agentGrammar(agentName(p.target.agentId)),
    skill: p.target.type === "skill" ? p.target.name : "",
    defaultValue: p.title,
  });
}

const NANO_PER_USD = 1_000_000_000;

/** What a settings card's names come from: the viewer's directory and model list. */
export interface SettingNames {
  model: (id: string) => string;
  person: (userId: string) => string | undefined;
  channel: (channelId: string) => string | undefined;
  role: (roleId: string) => string | undefined;
}

/** A look in words, in the person's language; a custom color reads as its code. */
function lookWords(t: TFunction, value: unknown) {
  const v = (value ?? {}) as { color?: string; eyes?: string; accessory?: string };
  if (!v.color) return t("rightHand.value.lookDefault");
  const tt = t as unknown as (key: string) => string;
  const color = v.color.startsWith("#") ? v.color : tt(`look.colors.${v.color}`);
  const accessory = v.accessory && v.accessory !== "none" ? tt(`look.accessories.${v.accessory}`) : null;
  return [color, tt(`look.eyesNames.${v.eyes}`), accessory].filter(Boolean).join(" · ");
}

/**
 * One line of the right hand's settings card (ADR 0137) in the person's language: what it changes ("Modelo",
 * "#suporte", "Skill excel") and the value then and proposed ("Haiku 4.5" → "Sonnet 4.5"). A seat in a channel reads
 * as how the agent answers there, or that it isn't in it.
 */
export function settingLineText(
  t: TFunction,
  locale: string,
  line: ProposalSettingLine,
  names: SettingNames,
): { field: string; from: string; to: string } {
  const value = (v: unknown, side: "from" | "to"): string => {
    const label = line.label?.[side];
    switch (line.field) {
      case "model":
        return typeof v === "string" && v ? names.model(v) : t("rightHand.value.none");
      case "budget":
        return typeof v === "number" ? formatUsd(locale, v / NANO_PER_USD) : t("rightHand.value.budgetDefault");
      case "owner":
        return (typeof v === "string" ? names.person(v) : undefined) ?? label ?? t("rightHand.value.none");
      case "ai_account":
        return label ?? (v ? t("rightHand.value.anAccount") : t("rightHand.value.none"));
      case "audience": {
        const a = (v ?? {}) as { mode?: string; userIds?: string[]; roleIds?: string[] };
        if (!a.mode || a.mode === "everyone") return t("rightHand.value.everyone");
        if (a.mode === "owner") return t("rightHand.value.ownerOnly");
        const roles = (a.roleIds ?? []).map((id) => names.role(id)).filter((r): r is string => Boolean(r));
        return roles.length ? roles.join(", ") : (label ?? t("rightHand.value.somePeople"));
      }
      case "name":
        return typeof v === "string" ? v : t("rightHand.value.none");
      case "look":
        return lookWords(t, v);
      case "reports_to":
        return typeof v === "string" ? (label ?? t("rightHand.value.anAgent")) : t("rightHand.value.none");
      // The server stores its department's name: the card shows it as it is.
      case "group":
        return typeof v === "string" ? v : t("rightHand.value.none");
      case "archive":
        return v === true ? t("rightHand.value.archived") : t("rightHand.value.active");
      case "delete":
        return v === true ? t("rightHand.value.deleted") : t("rightHand.value.active");
      case "skill":
        return v === true ? t("rightHand.value.skillOn") : t("rightHand.value.skillOff");
      default:
        return v === null || v === undefined
          ? t("rightHand.value.notIn")
          : t(v === true ? "rightHand.value.withoutMention" : "rightHand.value.mentionOnly");
    }
  };
  const channel = line.channelId ? names.channel(line.channelId) : undefined;
  const field =
    line.field === "channel_add" || line.field === "channel_remove" || line.field === "reply_mode"
      ? channel
        ? `#${channel}`
        : (line.label?.to ?? t("rightHand.field.channel"))
      : line.field === "skill"
        ? t("rightHand.field.skill", { name: line.label?.to ?? "" })
        : (t as unknown as (key: string) => string)(
            `rightHand.field.${line.field === "delete" ? "archive" : line.field}`,
          );
  return { field, from: value(line.from, "from"), to: value(line.to, "to") };
}

/**
 * A removal card (`propose_remove_agents`): every row archives, or every row deletes, one agent. Null for any other
 * settings card.
 */
export function removalOf(rows: Pick<Proposal, "settings">[]): "archive" | "delete" | null {
  const fields = new Set(rows.map((p) => (p.settings?.length === 1 ? p.settings[0]?.field : undefined)));
  const [field] = fields;
  return fields.size === 1 && (field === "archive" || field === "delete") ? field : null;
}

/** Which "Só admins …" line a row the viewer can't decide reads, by what it changes. */
export function onlyKey(p: Pick<Proposal, "settings">) {
  const kinds = new Set(
    (p.settings ?? []).map((l) =>
      l.field === "channel_add" || l.field === "channel_remove" || l.field === "reply_mode"
        ? "channels"
        : // Back to the API takes nobody's plan: who manages the agent decides it, as its model (the server's `lineGroup`).
          l.field === "ai_account" && !(l.to as { accountId?: string | null } | null)?.accountId
          ? "model"
          : l.field,
    ),
  );
  const [only] = kinds;
  return `rightHand.card.only.${kinds.size === 1 && only ? only : "many"}` as const;
}

/**
 * The settings whose rows the agent's owner decides too, besides who manages it (the server's `SETTING_GROUP`:
 * `admin_or_owner`, and `editor` for its skills, ADR 0085 addendum of 2026-11-17).
 */
const OWNER_DECIDES_TOO: ReadonlySet<ProposalSettingField> = new Set<ProposalSettingField>([
  "audience",
  "channel_add",
  "channel_remove",
  "reply_mode",
  "look",
  "skill",
]);

/**
 * The people a row sent with "Pedir a um admin" went to, as the server picks them (`settingsDeciders`): who manages its
 * agent (the "Edit agents" key), with its owner where its owner decides too and, for its skills, who its "Who can
 * edit" names; an AI account's row only its owner (who owns the agent). Nobody to name for an agent no longer here.
 */
export function decidersOf<P extends Pick<Person, "userId" | "name" | "role" | "roleIds">>(
  p: Pick<Proposal, "decider" | "settings">,
  people: readonly P[],
  roles: readonly OrgRole[],
  agent: Agent | null | undefined,
): string[] {
  if (!agent) return [];
  if (p.decider.type === "account_owner")
    return people.filter((m) => m.userId === agent.ownerUserId).map((m) => m.name);
  const ids = new Set(holdersOf(people, roles, "manage_agents").map((m) => m.userId));
  if (agent.ownerUserId && OWNER_DECIDES_TOO.has(p.settings?.[0]?.field ?? "model")) ids.add(agent.ownerUserId);
  // A skill row (the server's `editor` group, one row per group) goes to who edits the agent too: the people and roles
  // its "Who can edit" names (`agentEditorIds`, ADR 0085 addendum of 2026-11-17). `editors` comes empty to who
  // doesn't see its details, so there it names only the rest.
  if (p.settings?.[0]?.field === "skill" && agent.editors) {
    const e = agent.editors;
    for (const m of people)
      if (e.userIds.includes(m.userId) || (m.roleIds ?? []).some((r) => e.roleIds.includes(r))) ids.add(m.userId);
  }
  const names = people.filter((m) => ids.has(m.userId)).map((m) => m.name);
  return p.decider.type === "user" ? [...new Set([p.decider.name, ...names])] : names;
}

/** "Enviado para Ana e Bruno · 14:02" under a card someone sent on with "Pedir a um admin" (ADR 0137). */
export function sentToText(t: TFunction, locale: string, names: readonly string[], askedAt: string): string {
  const when = formatTime(locale, askedAt);
  return names.length
    ? t("rightHand.card.sentTo", { names: joinNames(names, t), when })
    : t("rightHand.card.sentToAny", { when });
}
