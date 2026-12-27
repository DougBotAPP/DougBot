import { planState } from "@dougbot/ui/plan-state";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useApi } from "../api/context";
import { useAiAccounts, useAiLimits, useSetupPreview } from "../api/feature-queries";
import { invalidate, keys } from "../api/keys";
import { useAgentStatuses, useCredentials, useModels, usePlatformKey } from "../api/queries";
import type { Agent, AgentSetup, AgentSetupResult, AgentStatus, AiAccounts, AiLimit, OrgSummary } from "../api/types";
import { setupResultLine } from "./agent-setup";
import { accountCardTitle, standingOf } from "./ai-panel";
import { managesAgent } from "./audience";
import { mayPickModel } from "./brain-picker";
import { can } from "./permissions";
import { usageWhen } from "./plan-usage";
import { AUTO, modelChoices, usableModels } from "./providers";
import { isRightHand } from "./right-hand";

/*
 * "Sem cota agora" at the top of the Painel de IA (ADR doug-0003, addendum 2026-11-28): every agent the viewer may
 * change that is stopped at a limit (its plan's, or its month's budget), and one AI with room to move them all to, in
 * one go, through "Usar em outros agentes" (`applySetup`), which decides each agent by its own rules. Shared by the
 * web and the phone, so both list the same agents and offer the same places.
 */

/** Why an agent is stopped: its plan's limit, or its monthly budget on a key. */
export type QuotaReason = "plan" | "budget";

/** An agent stopped at a limit, as the section lists it. */
export interface StuckAgent {
  agent: Agent;
  reason: QuotaReason;
  /** The account at its limit, by its card's title and maker's mark; null: on a key, or not known. */
  account: { mark: string; title: string } | null;
  /** When it comes back; null when nobody said. */
  until: string | null;
}

const PLAN_KINDS = new Set(["out_of_plan", "waiting_plan"]);
const BUDGET_KINDS = new Set(["out_of_budget", "waiting_budget"]);

/**
 * The agents the section lists, in the directory's order: out of office (§12) or waiting on their plan or budget, or
 * stopped on an account at its limit (`…/ai-limits`), that the viewer may change (`mayPickModel`). The right hand
 * thinks with each person's own AI and is never out for a plan: never listed.
 */
export function stuckAgents(
  agents: readonly Agent[],
  statuses: readonly AgentStatus[] | undefined,
  limits: readonly AiLimit[] | undefined,
  viewerId: string | null | undefined,
  now = Date.now(),
): StuckAgent[] {
  const status = new Map((statuses ?? []).map((s) => [s.agentId, s]));
  const alertByAgent = new Map<string, AiLimit>();
  for (const l of limits ?? []) {
    if (l.until && Date.parse(l.until) <= now) continue;
    for (const a of l.agents) {
      if (!alertByAgent.has(a.id)) alertByAgent.set(a.id, l);
    }
  }
  return agents.flatMap((agent): StuckAgent[] => {
    if (isRightHand(agent) || !mayPickModel(agent, viewerId, managesAgent(agent))) return [];
    const s = status.get(agent.id);
    const kind = s?.status?.kind ?? null;
    const alert = alertByAgent.get(agent.id);
    const budget = kind !== null && BUDGET_KINDS.has(kind);
    const plan = (kind !== null && PLAN_KINDS.has(kind)) || alert !== undefined;
    // Out with a line of its own words: its brain says which limit.
    const out = s?.presence === "out" && !budget && !plan;
    if (!budget && !plan && !out) return [];
    const reason: QuotaReason = budget || (out && agent.brain?.kind === "model") ? "budget" : "plan";
    const said = (kind !== null && s?.status?.until) || alert?.until || null;
    const until = said && Date.parse(said) > now ? said : null;
    if (reason === "budget") return [{ agent, reason, account: null, until }];
    const account = alert
      ? { mark: alert.provider ?? alert.kind, title: accountCardTitle(alert) }
      : agent.brain?.account
        ? { mark: agent.brain.provider ?? agent.brain.kind, title: agent.brain.account }
        : null;
    return [{ agent, reason, account, until }];
  });
}

/** A place with room the section can move the agents to. */
export interface QuotaTarget {
  key: string;
  /** An account on a computer, a computer's own sign-in, or the workspace's key (Automático). */
  kind: "account" | "own" | "key";
  /** A `ProviderLogo` id; null for the key, whose maker Automático picks. */
  mark: string | null;
  /** "Claude Max", "Conta deste computador"; empty for the key (the screens word it). */
  title: string;
  /** Whose it is, by first name; null: nobody's, or the viewer's own. */
  owner: string | null;
  /** The computer it is on; null for the key. */
  computer: string | null;
  /** How full its tightest window is (0 to 100); the key has no quota. */
  used: number;
  setup: AgentSetup;
}

/**
 * The places with room, best first: plans before the key (a plan is already paid for), then the ones on the computer
 * most of the stuck agents think on (an agent moves only between accounts of its own computer), then the emptiest.
 * Accounts at their limit or signed out are left out. `hasKey`: the workspace has a key the agents may think with.
 */
export function quotaTargets(
  ai: Pick<AiAccounts, "accounts" | "computers"> | null | undefined,
  hasKey: boolean,
  ownTitle: (kind: string, plan: string | null) => string,
  stuck: readonly StuckAgent[] = [],
  now = Date.now(),
): QuotaTarget[] {
  const used = (usage: Parameters<typeof planState>[0] | null | undefined) => (usage ? planState(usage, now).used : 0);
  const accounts = (ai?.accounts ?? []).flatMap((a): QuotaTarget[] => {
    const standing = standingOf(a, now);
    if (standing === "limited" || standing === "signed_out") return [];
    return [
      {
        key: a.id,
        kind: "account",
        mark: a.provider ?? a.kind,
        title: accountCardTitle(a),
        owner: a.mine ? null : (a.ownerName?.split(" ")[0] ?? null),
        computer: a.computer || null,
        used: Math.round(used(a.usage)),
        setup: { brain: a.kind, machineId: a.machineId, account: a.id, model: null },
      },
    ];
  });
  const own = (ai?.computers ?? []).flatMap((c) =>
    (["claude_code", "codex", "cursor"] as const).flatMap((kind): QuotaTarget[] => {
      const o = c.own?.[kind];
      if (!o || standingOf({ usage: o.usage ?? null }, now) === "limited") return [];
      return [
        {
          key: `${c.machineId}:${kind}`,
          kind: "own",
          mark: kind,
          title: ownTitle(kind, o.plan ?? null),
          owner: null,
          computer: c.name,
          used: Math.round(used(o.usage)),
          setup: { brain: kind, machineId: c.machineId, account: null, model: null },
        },
      ];
    }),
  );
  const key: QuotaTarget[] = hasKey
    ? [
        {
          key: "key",
          kind: "key",
          mark: null,
          title: "",
          owner: null,
          computer: null,
          used: 0,
          setup: { brain: "model", model: AUTO },
        },
      ]
    : [];
  const stuckByComputer = new Map<string, number>();
  for (const s of stuck) {
    const computer = s.agent.brain?.computer;
    if (computer) stuckByComputer.set(computer, (stuckByComputer.get(computer) ?? 0) + 1);
  }
  const here = (t: QuotaTarget) => (t.computer ? (stuckByComputer.get(t.computer) ?? 0) : 0);
  const plans = [...accounts, ...own].sort((a, b) => here(b) - here(a) || a.used - b.used);
  return [...plans, ...key];
}

/**
 * Whether a place can get an agent going at all, before the server's preview says so: a key doesn't lift a spent
 * budget, which is the agent's own on any key.
 */
export const targetHelps = (target: Pick<QuotaTarget, "kind">, s: Pick<StuckAgent, "reason">) =>
  !(target.kind === "key" && s.reason === "budget");

/**
 * The agents a switch moves, from the server's preview: those that take the place whole. One that would keep its own
 * account (another person's plan, still at its limit) or already thinks so doesn't get going: left out.
 */
export const movers = (results: readonly AgentSetupResult[]) =>
  results.filter((r) => r.status === "applied" && !r.keeps).map((r) => r.agentId);

export function useStuckAgents(orgId: string, agents: readonly Agent[], viewerId: string | null) {
  const statuses = useAgentStatuses(orgId);
  const limits = useAiLimits(orgId);
  return stuckAgents(agents, statuses.data, limits.data?.alerts, viewerId);
}

export function stuckLine(t: TFunction, locale: string, s: StuckAgent) {
  const why =
    s.reason === "budget"
      ? t("aiPanel.noQuota.budget")
      : s.account
        ? t("aiPanel.noQuota.plan", { account: s.account.title })
        : t("aiPanel.noQuota.planUnknown");
  const back = s.until ? t("presence.agent.backAt", { when: usageWhen(t, locale, s.until) }) : null;
  return [why, back].filter(Boolean).join(" · ");
}

/** The checkbox gives its new state. A tap toggles the latest state instead. */
export function toggleQuotaAgent(off: ReadonlySet<string>, id: string, on = off.has(id)) {
  const next = new Set(off);
  if (on) next.delete(id);
  else next.add(id);
  return next;
}

export function quotaSelection(
  targets: readonly QuotaTarget[],
  chosenKey: string | null,
  stuck: readonly StuckAgent[],
  off: ReadonlySet<string>,
) {
  const target = targets.find((x) => x.key === chosenKey) ?? targets[0];
  const asked = target
    ? stuck.filter((s) => !off.has(s.agent.id) && targetHelps(target, s)).map((s) => s.agent.id)
    : [];
  return { target, asked };
}

/** Keep the preview's order, even when the selection has changed since it was requested. */
export function quotaPreview(asked: readonly string[], data: readonly AgentSetupResult[]) {
  const requested = new Set(asked);
  const results = new Map(data.map((r) => [r.agentId, r]));
  return { results, go: movers(data.filter((r) => requested.has(r.agentId))) };
}

interface QuotaOptions {
  t: TFunction;
  org: OrgSummary | null;
  memberById: ReadonlyMap<string, { name: string }>;
  ownTitle: Parameters<typeof quotaTargets>[2];
  onDone: (message: string) => void;
  onError: (message: string) => void;
}

/** Mounted only while the section is visible. New agents start picked and a choice survives a list refresh. */
export function useQuotaSwitch(orgId: string, stuck: readonly StuckAgent[], options: QuotaOptions) {
  const { t, org, memberById, ownTitle, onDone, onError } = options;
  const api = useApi();
  const qc = useQueryClient();
  const ai = useAiAccounts(orgId);
  const models = useModels().data?.models ?? [];
  const credentials = useCredentials(orgId, can(org, "manage_credentials"));
  const platform = usePlatformKey(orgId);
  const hasKey = usableModels(modelChoices(models, credentials.data ?? [], platform.data ?? false)).size > 0;
  const targets = quotaTargets(ai.data, hasKey, ownTitle, stuck);
  const [off, setOff] = useState<ReadonlySet<string>>(() => new Set());
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = (id: string, on?: boolean) => setOff((prev) => toggleQuotaAgent(prev, id, on));
  const { target, asked } = quotaSelection(targets, chosenKey, stuck, off);
  const preview = useSetupPreview(orgId, target && asked.length > 0 ? target.setup : null, asked);
  const { results, go } = quotaPreview(asked, preview.data ?? []);
  const goSet = new Set(go);
  const checking = asked.length > 0 && preview.isPending;

  const title = (p: QuotaTarget) => (p.kind === "key" ? t("aiPanel.noQuota.key") : p.title);
  const ownerLine = (p: QuotaTarget) => (p.owner ? t("aiPanel.noQuota.of", { name: p.owner }) : null);
  const placeName = (p: QuotaTarget) => [title(p), ownerLine(p)].filter(Boolean).join(" · ");
  const outcome = (s: StuckAgent) => {
    if (!target || off.has(s.agent.id)) return null;
    if (!targetHelps(target, s)) return { text: t("aiPanel.noQuota.keyBudget"), ok: false };
    const r = results.get(s.agent.id);
    if (!r) return null;
    const place = placeName(target);
    if (goSet.has(r.agentId)) return { text: t("aiPanel.noQuota.moves", { place }), ok: true };
    const owner = s.agent.ownerUserId ? memberById.get(s.agent.ownerUserId)?.name : null;
    return { text: setupResultLine(t, r, { now: place, owner }), ok: false };
  };

  const run = async () => {
    if (!target || go.length === 0) return;
    setBusy(true);
    try {
      const res = await api.agents.applySetup(orgId, { setup: target.setup, agentIds: go });
      const moved = movers(res).length;
      const missed = go.length - moved;
      if (moved > 0) onDone(t("aiAccounts.page.useAllDone", { count: moved, model: placeName(target) }));
      if (missed > 0) onError(t("aiAccounts.page.useAllMissed", { count: missed }));
    } catch {
      onError(t("agentPage.work.failed"));
    } finally {
      setBusy(false);
      invalidate(qc, keys.agents(orgId), keys.agentStatus(orgId), keys.aiStatus(orgId), keys.aiLimits(orgId));
    }
  };
  return {
    targets: targets.map((p) => ({
      key: p.key,
      mark: p.mark,
      title: title(p),
      description:
        p.kind === "key"
          ? t("aiPanel.noQuota.keyLine")
          : [ownerLine(p), p.computer].filter(Boolean).join(" · ") || undefined,
      usage: p.kind === "key" ? undefined : t("aiPanel.noQuota.used", { percent: p.used }),
    })),
    targetKey: target?.key,
    setChosenKey,
    off,
    toggle,
    busy,
    checking,
    outcome,
    run,
    disabled: checking || go.length === 0,
    action: go.length > 0 ? t("aiPanel.noQuota.go", { count: go.length }) : t("aiPanel.noQuota.pick"),
  };
}
