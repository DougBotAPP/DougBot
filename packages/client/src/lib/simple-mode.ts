import type { TFunction } from "i18next";
import type { Agent, AiStatus, Model, OrgSummary } from "../api/types";
import { type EffortLevel, effortOf } from "./brain-advanced";
import type { ChatPrefs } from "./chat-look";
import { planLabel, planOfAccount } from "./no-ai";
import { apiProviderOf, autoMakerOf, isAuto, providerLabel } from "./providers";

/**
 * Whether this person's screens stay simple: no code, no tool names, no raw values a tool got or gave, only what an
 * agent did and wants to do, in words. One choice for how agents talk and what the screens show (`agentStyle`):
 * simple unless the person picked "technical".
 */
export const simpleScreens = (org: Pick<OrgSummary, "agentStyle">) => org.agentStyle !== "technical";

/*
 * Simple mode (docs/adr/doug-0039-simple-mode.md): what an agent's page and the settings show by default, and
 * "Avançado" for the rest. Each person's choice ("Mostrar opções avançadas", off by default), kept with their other
 * choices in a workspace (`chatPrefs.advanced`), so it holds on every device. Pure, for the web and the phone app. Nothing
 * here changes what exists or who may do what: it only picks what shows first. Every address still opens what it names.
 */

/**
 * Whether every option shows here: the person chose it (`advanced`); unset, simple mode. A server from before the
 * choice sends no `chatPrefs` and can't keep it, so there the screens stay as they were, with everything.
 */
export const showsAdvanced = (org: { chatPrefs?: Pick<ChatPrefs, "advanced"> } | null | undefined) =>
  !org || org.chatPrefs === undefined || org.chatPrefs.advanced === true;

/**
 * A team's settings in simple mode, in this order: Account, Team (people, invitations and roles), Connected apps,
 * Usage and plan. Every other section the person may open is under Advanced. Ids are the settings sections'.
 */
export const SIMPLE_SETTINGS = ["account", "members", "connectors", "usage"] as const;

/**
 * The sections each entry shows as tabs in simple mode: Team holds invitations and roles, Account what is the person's
 * own, Usage and plan the billing. Connected apps holds only the connectors (skills, the vault and the access table go
 * under Advanced), and Workspace keeps its two tabs there.
 */
export const SIMPLE_SETTINGS_PARTS: Readonly<Record<string, string>> = {
  invites: "members",
  roles: "members",
  notifications: "account",
  download: "account",
  approvals: "account",
  apps: "account",
  support: "account",
  billing: "usage",
  media: "general",
  voice: "general",
};

/** The four blocks of an agent's page in simple mode, in order: what it does, what it may use, its AI, its spend. */
export const AGENT_SIMPLE_BLOCKS = ["does", "uses", "ai", "spend"] as const;
export type AgentSimpleBlock = (typeof AGENT_SIMPLE_BLOCKS)[number];

/** An agent's AI said exactly: the AI, the model and the effort, each null where it isn't known or chosen. */
export interface ExactAi {
  ai: string;
  /** Null: nobody chose it and none answered yet (Automático). */
  model: string | null;
  /** Null: an automatic model picks it, or the viewer doesn't read it (only its owner and admins load it). */
  effort: EffortLevel | null;
}

/**
 * What thinks for an agent, exactly (the choice of AI stays exact in simple mode): on a plan, the plan's AI and the
 * model it runs (the chosen one, else the one that last answered); on a key, the key's maker and its model. `effort`
 * is the stored one (`AgentBrain.effort`), shown only beside a chosen model.
 */
export function exactAi(
  agent: Pick<Agent, "id" | "brain" | "model">,
  {
    t,
    models = [],
    status,
    effort,
  }: {
    t: TFunction;
    models?: readonly Model[];
    status?: Pick<AiStatus, "agents">;
    effort?: string | null;
  },
): ExactAi {
  const brain = agent.brain;
  if (brain && brain.kind !== "model") {
    const chosen = brain.model && !isAuto(brain.model) ? brain.model : null;
    return {
      ai: planLabel(t, planOfAccount({ kind: brain.kind, provider: brain.provider ?? null })),
      model: chosen ?? brain.answered ?? null,
      effort: chosen ? effortOf(brain.kind, effort) : null,
    };
  }
  const auto = isAuto(agent.model);
  const maker = brain?.maker ?? autoMakerOf(status, agent.id) ?? apiProviderOf(agent.model, models);
  const ai = maker ? providerLabel(maker) : t("brain.auto.label");
  // "Claude Opus 5.5" beside "IA Claude" reads as "Modelo Opus 5.5": the AI is said once.
  const full = models.find((m) => m.id === agent.model)?.label ?? agent.model;
  const label = full.startsWith(`${ai} `) ? full.slice(ai.length + 1) : full;
  return {
    ai,
    model: auto ? (brain?.answered ?? null) : label,
    effort: auto ? null : effortOf("model", effort),
  };
}

/** "IA Claude · Modelo Opus 5.5 · Esforço alto": the parts known, in that order. */
export function exactAiLine(t: TFunction, ai: ExactAi): string {
  return [
    t("simpleMode.ai.ai", { ai: ai.ai }),
    t("simpleMode.ai.model", { model: ai.model ?? t("brain.auto.label") }),
    ai.effort ? t("simpleMode.ai.effort", { effort: t(`agentPage.work.brain.effortsLower.${ai.effort}`) }) : null,
  ]
    .filter((p): p is string => p !== null)
    .join(" · ");
}
