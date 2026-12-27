import type { Database } from "@dougbot/db";
import {
  catalogModelOf,
  cheapModelOf,
  customModelOf,
  isAutoModel,
  isCustomModel,
  modelInfo,
  modelProvider,
} from "@dougbot/providers";
import type { Agent } from "../agents";
import { loadEndpointModels } from "../endpoints";
import type { ModelGateway } from "../gateway";
import { aiSourceBlockedReason, DEFAULT_GUARDRAILS, getGuardrailsConfig, isFreeApiModel } from "../guardrails";
import { HOUSE_AI_CREDENTIAL, HOUSE_AI_MODEL } from "../house-ai";
import { type ContextDeps, resolveSummaryModel } from "./summaries";

/**
 * Picks the model for one agent's background memory and skill review (docs/adr/doug-0096-memory-reviewer.md):
 * 1. Identify the agent's own provider and model (for `brain === "model"`, or mapped from its computer brain).
 * 2. Use the provider's default cheap model (`cheapModelOf`) ONLY when it is listed in the catalog, the workspace
 *    has a valid credential for it, AND its `prices.input` is strictly lower than the agent's own model's `prices.input`
 *    (both known, priced, and > 0). Otherwise keep the agent's own model.
 * 3. For computer-brain agents without an API key for their own provider (or `auto`), fall back to the workspace's
 *    summary model or house AI (ADR doug-0047), always through the Model Gateway; return null when no credential exists.
 */

export interface ResolvedReviewModel {
  model: string;
  /** `undefined` uses the agent's own / org default credential; `null` uses org default; `HOUSE_AI_CREDENTIAL` uses house AI. */
  credentialId?: string | null;
}

const COMPUTER_BRAIN_PROVIDERS: Readonly<Record<string, string>> = {
  claude_code: "anthropic",
  codex: "openai",
  antigravity: "gemini",
  gemini: "gemini",
};

export function reviewProviderOf(agent: Pick<Agent, "brain" | "model" | "brainModel">): string | null {
  if (agent.brain === "model") {
    if (isAutoModel(agent.model)) return null;
    return modelProvider(agent.model) ?? null;
  }
  const fromBrainModel = agent.brainModel ? catalogModelOf(agent.brainModel) : null;
  if (fromBrainModel) return modelProvider(fromBrainModel) ?? null;
  return COMPUTER_BRAIN_PROVIDERS[agent.brain] ?? null;
}

function inputPriceOf(orgId: string, model: string): number | null {
  const info = isCustomModel(model) ? customModelOf(orgId, model) : modelInfo(model);
  if (!info || info.unpriced) return null;
  const input = info.prices.input;
  return Number.isFinite(input) && input > 0 ? input : null;
}

export async function resolveReviewModel(
  deps: Pick<ContextDeps, "db" | "gateway" | "summaryModel" | "cheapModels"> & { db: Database; gateway: ModelGateway },
  agent: Pick<Agent, "orgId" | "brain" | "model" | "brainModel" | "credentialId">,
): Promise<ResolvedReviewModel | null> {
  const { db, gateway } = deps;
  const ownModel =
    agent.brain === "model"
      ? isAutoModel(agent.model)
        ? null
        : agent.model
      : agent.brainModel
        ? catalogModelOf(agent.brainModel)
        : null;

  const [{ aiSources }] = await Promise.all([
    getGuardrailsConfig(db, agent.orgId).catch(() => DEFAULT_GUARDRAILS),
    ownModel && isCustomModel(ownModel) ? loadEndpointModels(db, agent.orgId).catch(() => {}) : Promise.resolve(),
  ]);
  const modelAllowed = (model: string, isHouse = false) => {
    if (isHouse) return !aiSources.blockPaidApis;
    const free = isFreeApiModel(agent.orgId, model);
    return aiSourceBlockedReason(aiSources, free ? "free_model" : "paid_api") === null;
  };

  // Deduplicate `hasModelCredential` lookups within this resolution pass.
  const credMemo = new Map<string, Promise<boolean>>();
  const hasCred = (model: string, credentialId: string | null) => {
    const key = `${model}\0${credentialId ?? ""}`;
    let pending = credMemo.get(key);
    if (!pending) {
      pending = gateway.hasModelCredential({ orgId: agent.orgId, model, credentialId });
      credMemo.set(key, pending);
    }
    return pending;
  };

  const provider = reviewProviderOf(agent);

  // Check if the agent's own provider has a usable credential (agent's own key or org default).
  if (provider) {
    const candidate = cheapModelOf(provider);
    const ownCred = agent.brain === "model" ? agent.credentialId : null;
    const checks: ResolvedReviewModel[] = [];
    const seen = new Set<string>();
    const enqueue = (model: string, credentialId: string | null) => {
      if (!modelAllowed(model)) return;
      const key = `${model}\0${credentialId ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      checks.push({ model, credentialId });
    };

    if (ownModel) {
      const ownPrice = inputPriceOf(agent.orgId, ownModel);
      const candidatePrice = candidate && candidate !== ownModel ? inputPriceOf(agent.orgId, candidate) : null;

      // Only switch to the provider's default cheaper model when BOTH prices are known (> 0) and strictly cheaper.
      if (
        candidate &&
        candidate !== ownModel &&
        ownPrice !== null &&
        candidatePrice !== null &&
        candidatePrice < ownPrice
      ) {
        enqueue(candidate, ownCred);
        if (ownCred) enqueue(candidate, null);
      }

      enqueue(ownModel, ownCred);
      if (ownCred) enqueue(ownModel, null);
    } else if (candidate) {
      // Computer brain with no specific catalog brainModel: use provider's cheap model if org has a key for it.
      enqueue(candidate, null);
    }

    if (checks.length > 0) {
      const results = await Promise.all(checks.map((c) => hasCred(c.model, c.credentialId ?? null)));
      const idx = results.indexOf(true);
      const chosen = idx !== -1 ? checks[idx] : undefined;
      if (chosen) return chosen;
    }
  }

  // Fallback for computer-brain agents without an API key for their own provider, or `auto` agents:
  // workspace summary model through the Gateway, checked concurrently with house AI availability.
  const [summaryModel, hasHouse] = await Promise.all([
    resolveSummaryModel(deps, agent.orgId).catch(() => null),
    modelAllowed(HOUSE_AI_MODEL, true) ? hasCred(HOUSE_AI_MODEL, HOUSE_AI_CREDENTIAL) : Promise.resolve(false),
  ]);
  if (summaryModel && modelAllowed(summaryModel) && (await hasCred(summaryModel, null))) {
    return { model: summaryModel, credentialId: null };
  }

  // Last resort: house AI when enabled and ready in the workspace (ADR doug-0047).
  if (hasHouse) {
    return { model: HOUSE_AI_MODEL, credentialId: HOUSE_AI_CREDENTIAL };
  }

  return null;
}
