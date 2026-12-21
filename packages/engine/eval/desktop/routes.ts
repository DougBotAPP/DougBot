import { envPlatformCredentials } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  createOpenAIProvider,
  createOpenRouterProvider,
  enableOpenRouterModels,
  ensureOpenRouterModels,
  type ModelProvider,
  modelInfo,
  openRouterListed,
  PROVIDERS,
} from "@dougbot/providers";
import { createAgent } from "../../src/agents";
import { createLocalKeyWrapper } from "../../src/crypto";
import { openPersonAgentDm } from "../../src/dms";
import { createModelGateway } from "../../src/gateway";
import { jevViaOf } from "../../src/jev-key";
import { insertMessage } from "../../src/messages";
import { createOrganization } from "../../src/organizations";
import type { ToolContext } from "../../src/tools/types";
import { MERCURY_NAVIGATOR } from "../../src/web-task";

export const models = {
  astra: "gpt-6.3-astra",
  instant: MERCURY_NAVIGATOR,
  mercury: MERCURY_NAVIGATOR,
  receipt: MERCURY_NAVIGATOR,
  patient: MERCURY_NAVIGATOR,
  throughput: "inception/mercury-3",
} as const;
export type Route = keyof typeof models;

export function directTargets(route: Route) {
  return route === "astra" || route === "instant";
}

export interface Keys {
  openai?: string;
  inception?: string;
  jev?: string;
  openrouter?: string;
}

export function unavailable(route: Route, keys: Keys, astraVia: "openai" | "opencode" | "stdin" = "openai") {
  if (route === "astra") {
    if (keys.openai) return null;
    return astraVia === "opencode" ? "missing_opencode_key" : "missing_openai_key";
  }
  if (route === "instant" || route === "mercury" || route === "receipt" || route === "patient") {
    if (!keys.inception) return "missing_inception_key";
    if (route === "instant") return null;
    if (!keys.jev) return "missing_jev_key";
    return jevViaOf(keys.jev) === "relay" ? "unsupported_jev_relay" : null;
  }
  if (!keys.openrouter) return "missing_openrouter_key";
  if (jevViaOf(keys.openrouter) !== "openrouter") return "invalid_openrouter_key";
  if (!openRouterListed()) return "catalog_unavailable";
  return modelInfo(models.throughput)?.provider === "openrouter" ? null : "mercury_not_in_gateway_catalog";
}

export async function loadThroughputCatalog() {
  enableOpenRouterModels(fetch);
  try {
    await ensureOpenRouterModels(models.throughput);
  } finally {
    enableOpenRouterModels(null);
  }
}

export function providers(
  http: typeof fetch = fetch,
  astraVia: "openai" | "opencode" = "openai",
): Record<string, ModelProvider> {
  const astraBase = astraVia === "opencode" ? "https://opencode.ai/inference/v1" : "https://api.openai.com/v1";
  const pinned = (route: "mercury" | "throughput") =>
    (async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.model !== models[route]) throw new Error("wrong_model");
      if (route === "mercury") {
        if (body.reasoning_effort !== "instant") throw new Error("wrong_effort");
      } else {
        body.provider = { sort: "throughput", allow_fallbacks: false, require_parameters: true };
        body.reasoning = { enabled: false };
      }
      return http(url, { ...init, body: JSON.stringify(body), redirect: "error" });
    }) as typeof fetch;
  return {
    openai: createOpenAIProvider({
      baseURL: astraBase,
      maxRetries: 0,
      fetch: (async (url, init) => {
        if (String(url) !== `${astraBase}/responses` || JSON.parse(String(init?.body)).model !== models.astra) {
          throw new Error("wrong_astra_route");
        }
        return http(url, { ...init, redirect: "error" });
      }) as typeof fetch,
    }),
    inception: createOpenRouterProvider({
      compatible: { id: "inception", baseURL: PROVIDERS.inception.baseURL },
      maxRetries: 0,
      fetch: pinned("mercury"),
    }),
    openrouter: createOpenRouterProvider({ maxRetries: 0, fetch: pinned("throughput") }),
  };
}

export async function openLedger(keys: Keys, adapters: Record<string, ModelProvider>, budgetNanoUsd: number) {
  if (process.env.TEST_DATABASE_URL) throw new Error("pglite_required");
  const { db, close } = await createTestDatabase();
  try {
    const owner = crypto.randomUUID();
    await db.insert(schema.users).values({ id: owner, name: "Ana", email: "ana@benchmark.invalid" });
    const { organization } = await createOrganization(db, owner, { name: "Desktop benchmark" });
    const orgId = organization.id;
    const gateway = createModelGateway({
      db,
      providers: adapters,
      keyWrappers: [createLocalKeyWrapper(crypto.randomUUID().repeat(2))],
      platformCredentials: envPlatformCredentials({ openai: { apiKey: keys.openai } }),
      navigatorInceptionKey: keys.inception,
      navigatorKey: keys.openrouter,
    });
    const subjects = new Map<Route, { agentId: string; channelId: string }>();
    async function context(route: Route, prompt: string): Promise<ToolContext> {
      let subject = subjects.get(route);
      if (!subject) {
        const agent = await createAgent(
          db,
          owner,
          orgId,
          { name: `Benchmark ${route}`, handle: `bench-${route}`, monthlyBudgetNanoUsd: budgetNanoUsd },
          { model: models.astra },
        );
        const dm = await openPersonAgentDm(db, orgId, owner, agent.id);
        subject = { agentId: agent.id, channelId: dm.id };
        subjects.set(route, subject);
      }
      const trigger = await insertMessage(db, {
        orgId,
        channelId: subject.channelId,
        author: { type: "person", userId: owner },
        body: prompt,
      });
      const ids = { ...subject, orgId, threadRootId: trigger.id, triggerMessageId: trigger.id };
      const [run] = await db
        .insert(schema.agentRuns)
        .values({ ...ids, trigger: "dm", hop: 1, status: "running" })
        .returning();
      if (!run) throw new Error("missing_run");
      return { db, ...ids, runId: run.id };
    }
    async function finish(runId: string, success: boolean) {
      await db
        .update(schema.agentRuns)
        .set({ status: success ? "done" : "failed" })
        .where(eq(schema.agentRuns.id, runId));
      const records = schema.usageRecords;
      return db
        .select({
          kind: records.kind,
          costNanoUsd: records.costNanoUsd,
          inputTokens: records.inputTokens,
          outputTokens: records.outputTokens,
          cacheReadTokens: records.cacheReadTokens,
          cacheWriteTokens: records.cacheWriteTokens,
          partial: records.partial,
        })
        .from(records)
        .where(eq(records.runId, runId));
    }
    return { gateway, context, finish, close, owner };
  } catch (error) {
    await close();
    throw error;
  }
}
