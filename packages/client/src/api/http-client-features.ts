import type { ConversationContextStatus } from "../conversation/types";
import type { OnboardingStepId } from "../lib/onboarding";
import { type UnreadThreads, unreadThreadsOf } from "../lib/unread-threads";
import type { OpenedWorkspace } from "./client";
import type { createInfraFeatures } from "./features/infra";
import type { createMediaFeatures } from "./features/media";
import type { createOpsFeatures } from "./features/ops";
import type { createPortalFeatures } from "./features/portal";
import { type FeatureApiContract, type FeatureApiDeps, makeField, org } from "./features/shared";
import type { createWhatsappFeatures } from "./features/whatsapp";
import type { createWorkFeatures } from "./features/work";
import { enc } from "./http";
import type {
  AgentPicture,
  AgentSetupResult,
  BrandInput,
  ChannelOverride,
  ConsultationConversation,
  DougTeamTemplate,
  DougTeamUnavailable,
  PendingReturn,
  RunConsultation,
  SearchFilterInput,
  SidebarSection,
  TeamTemplate,
} from "./types";

/** Search filters as query parameters (lists comma-separated). */
const filterQuery = (f: SearchFilterInput | undefined) =>
  f
    ? Object.fromEntries(
        Object.entries(f).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") || undefined : v === true ? "true" : v]),
      )
    : {};

const SETUP_AGENTS_PER_CALL = 200;
const SETUP_MAX_CONCURRENCY = 4;

type MethodMap = Record<string, (...args: unknown[]) => unknown>;

/**
 * Splits heavy non-chat API domains into separately loaded chunks behind per-namespace lazy proxies.
 * Sync methods (such as URL builders) are provided directly on `sync` so they never return a Promise.
 */
function lazyDomain<T extends Record<string, object>>(load: () => Promise<T>) {
  let pending: Promise<T> | null = null;
  const get = () => {
    pending ??= load().catch((err) => {
      pending = null;
      throw err;
    });
    return pending;
  };
  return <K extends keyof T>(name: K, sync?: Partial<T[K]>): T[K] => {
    const cache = new Map<string | symbol, unknown>();
    return new Proxy((sync ?? {}) as object, {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
        let fn = cache.get(prop);
        if (!fn) {
          fn = (...args: unknown[]) =>
            get().then((all) => {
              const ns = all[name] as MethodMap;
              const impl = ns?.[prop];
              if (typeof impl !== "function") throw new TypeError(`Unknown API method ${String(name)}.${prop}`);
              return impl(...args);
            });
          cache.set(prop, fn);
        }
        return fn;
      },
    }) as unknown as T[K];
  };
}

/** Lazily loaded non-boot feature namespaces for `createHttpApi` (`http-client.ts`). */
export function createFeatureApis(deps: FeatureApiDeps) {
  const { request, files, base, nullOn } = deps;
  const field = makeField(request);

  const loadWhatsapp = lazyDomain<ReturnType<typeof createWhatsappFeatures>>(() =>
    import("./features/whatsapp").then((m) => m.createWhatsappFeatures(deps)),
  );
  const loadPortal = lazyDomain<ReturnType<typeof createPortalFeatures>>(() =>
    import("./features/portal").then((m) => m.createPortalFeatures(deps)),
  );
  const loadMedia = lazyDomain<ReturnType<typeof createMediaFeatures>>(() =>
    import("./features/media").then((m) => m.createMediaFeatures(deps)),
  );
  const loadWork = lazyDomain<ReturnType<typeof createWorkFeatures>>(() =>
    import("./features/work").then((m) => m.createWorkFeatures(deps)),
  );
  const loadInfra = lazyDomain<ReturnType<typeof createInfraFeatures>>(() =>
    import("./features/infra").then((m) => m.createInfraFeatures(deps)),
  );
  const loadOps = lazyDomain<ReturnType<typeof createOpsFeatures>>(() =>
    import("./features/ops").then((m) => m.createOpsFeatures(deps)),
  );

  return {
    system: loadOps("system"),
    account: loadOps("account"),
    push: loadOps("push"),
    orgs: {
      create: (input) =>
        request("/api/app/organizations", {
          json: input,
        }),
      saveOnboarding: (orgId, input) =>
        nullOn(404, () =>
          request<{ step: OnboardingStepId; finished: boolean } & OpenedWorkspace>(`${org(orgId)}/onboarding`, {
            method: "PATCH",
            json: input,
          }),
        ),
      brand: (orgId, locale) => request(`${org(orgId)}/brand`, { ...(locale ? { query: { locale } } : {}) }),
      saveBrand: (orgId, input: BrandInput) =>
        request(`${org(orgId)}/brand`, {
          method: "PUT",
          json: input,
        }),
      deletionCode: (orgId) => request(`${org(orgId)}/deletion/code`, { json: {} }),
      deleteWorkspace: (orgId, input = {}) => field("deletion", `${org(orgId)}/deletion`, { json: input }),
      restore: (orgId) => request(`${org(orgId)}/deletion`, { method: "DELETE" }),
      resetCode: (orgId) => request(`${org(orgId)}/reset/code`, { json: {} }),
      reset: (orgId, input = {}) => field("reset", `${org(orgId)}/reset`, { json: input }),
      setAvatar: (orgId, input) => request(`${org(orgId)}/me/avatar`, { method: "PUT", json: input }),
      removeAvatar: (orgId) => request(`${org(orgId)}/me/avatar`, { method: "DELETE" }),
      setLogo: (orgId, input) => request(`${org(orgId)}/logo`, { method: "PUT", json: input }),
      removeLogo: (orgId) => request(`${org(orgId)}/logo`, { method: "DELETE" }),
      sidebarItems: (orgId) => field("items", `${org(orgId)}/me/sidebar`),
      setSidebarItem: (orgId, item, place) =>
        field("items", `${org(orgId)}/me/sidebar`, { method: "PATCH", json: { item, place } }),
      setSidebarItems: (orgId, items) => field("items", `${org(orgId)}/me/sidebar`, { method: "PUT", json: { items } }),
      sidebarOrder: (orgId) => field("order", `${org(orgId)}/me/sidebar/order`),
      sidebarOrderState: async (orgId) => {
        const got = await request<{ order: SidebarSection[]; saved?: boolean }>(`${org(orgId)}/me/sidebar/order`);
        return { order: got.order, saved: got.saved ?? null };
      },
      setSidebarOrder: (orgId, order) =>
        field("order", `${org(orgId)}/me/sidebar/order`, {
          method: "PUT",
          json: { order },
        }),
      issuesView: (orgId) => field("view", `${org(orgId)}/me/issues-view`),
      setIssuesView: (orgId, view) => field("view", `${org(orgId)}/me/issues-view`, { method: "PUT", json: { view } }),
      sidebarToolOrder: (orgId) => field("order", `${org(orgId)}/me/sidebar/tools`),
      setSidebarToolOrder: (orgId, order) =>
        field("order", `${org(orgId)}/me/sidebar/tools`, { method: "PUT", json: { order } }),
      update: (orgId, input) => request(org(orgId), { method: "PATCH", json: input }),
      changeRole: (orgId, userId, role, via) =>
        request(`${org(orgId)}/members/${enc(userId)}`, {
          method: "PATCH",
          json: { role },
          query: via ? { via } : {},
        }),
      removal: (orgId, userId) => request(`${org(orgId)}/members/${enc(userId)}/removal`),
      removeMember: (orgId, userId, via) =>
        request(`${org(orgId)}/members/${enc(userId)}`, { method: "DELETE", query: via ? { via } : {} }),
      passwordLink: (orgId, userId) =>
        request(`${org(orgId)}/members/${enc(userId)}/password-link`, {
          method: "POST",
          json: {},
        }),
      invitations: (orgId) => field("invitations", `${org(orgId)}/invitations`),
      invite: (orgId, input) => request(`${org(orgId)}/invitations`, { json: input }),
      revokeInvitation: (orgId, id) => request(`${org(orgId)}/invitations/${enc(id)}`, { method: "DELETE" }),
      settings: (orgId) => request(`${org(orgId)}/settings`),
      updateSettings: (orgId, input) => request(`${org(orgId)}/settings`, { method: "PATCH", json: input }),
      setApprovalsLevel: (orgId, input) =>
        request(`${org(orgId)}/approvals-level`, {
          method: "PUT",
          json: input,
        }),
      setBusyMessageMode: (orgId, input) =>
        request(`${org(orgId)}/busy-message-mode`, {
          method: "PUT",
          json: input,
        }),
      instinct: (orgId) => request(`${org(orgId)}/instinct`),
      setInstinct: (orgId, input) => request(`${org(orgId)}/instinct`, { method: "PUT", json: input }),
      xReplies: (orgId) => request(`${org(orgId)}/x-replies`),
      setUpXReplies: (orgId) => request(`${org(orgId)}/x-replies`, { method: "POST" }),
      turnOffXReplies: (orgId) => request(`${org(orgId)}/x-replies`, { method: "DELETE" }),
      commonInstructions: (orgId) => request(`${org(orgId)}/common-instructions`),
      setCommonInstructions: (orgId, instructions) =>
        request(`${org(orgId)}/common-instructions`, { method: "PUT", json: { instructions } }),
      memoryReview: (orgId) => request(`${org(orgId)}/memory-review`),
      setMemoryReview: (orgId, input) => request(`${org(orgId)}/memory-review`, { method: "PUT", json: input }),
      channelLead: (orgId) => request(`${org(orgId)}/channel-lead`),
      setChannelLead: (orgId, mode) => request(`${org(orgId)}/channel-lead`, { method: "PUT", json: { mode } }),
      overview: (orgId) => request(`${org(orgId)}/overview`),
      allInvitations: (orgId) => field("invitations", `${org(orgId)}/invitations/all`),
      inviteMany: (orgId, input) => field("results", `${org(orgId)}/invitations/batch`, { json: input }),
      resendInvitation: (orgId, id) => request(`${org(orgId)}/invitations/${enc(id)}/resend`, { json: {} }),
      updateInvitation: (orgId, id, change) =>
        request(`${org(orgId)}/invitations/${enc(id)}`, {
          method: "PATCH",
          json: change,
        }),
      usageReport: (orgId, since) => request(`${org(orgId)}/usage/report`, { query: { since } }),
      planUsage: (orgId) => request(`${org(orgId)}/usage/plans`),
      workResults: (orgId) => request(`${org(orgId)}/usage/results`),
      setReturnRates: (orgId, rates) => request(`${org(orgId)}/usage/results`, { method: "PUT", json: rates }),
      usageCaps: (orgId) => request(`${org(orgId)}/usage/caps`),
      usageConversation: (orgId, channelId, threadId) =>
        request(`${org(orgId)}/usage/conversation`, {
          query: { channelId, threadId: threadId || undefined },
        }),
      usageBots: (orgId, channelId) => request(`${org(orgId)}/usage/bots`, { query: { channelId } }),
      usageSections: (orgId) => request(`${org(orgId)}/usage/sections`),
      usageSidebar: (orgId, sections) =>
        request(`${org(orgId)}/usage/sidebar`, {
          method: "POST",
          json: { sections },
        }),
      setUsageCaps: (orgId, input) => request(`${org(orgId)}/usage/caps`, { method: "PUT", json: input }),
      usageRuns: (orgId, query) => request(`${org(orgId)}/usage/runs`, { query: { ...query } }),
      usageRun: (orgId, runId) => request(`${org(orgId)}/usage/runs/${enc(runId)}`),
      peopleUsage: (orgId, period = {}) => request(`${org(orgId)}/usage/people`, { query: period }),
      personUsage: (orgId, userId, period = {}) =>
        request(`${org(orgId)}/usage/people/${enc(userId)}`, { query: period }),
      personLimits: (orgId) => request(`${org(orgId)}/usage/limits`),
      setPersonLimits: (orgId, limits) => request(`${org(orgId)}/usage/limits`, { method: "PUT", json: limits }),
      requestMoreUsage: (orgId) => request(`${org(orgId)}/usage/limits/request`, { json: {} }),
      raisePersonLimit: (orgId, userId, limitUsd) =>
        request(`${org(orgId)}/usage/people/${enc(userId)}/raise`, { json: { limitUsd } }),
      refuseMoreUsage: (orgId, userId) => request(`${org(orgId)}/usage/people/${enc(userId)}/refuse`, { json: {} }),
      teamWeek: async (orgId) => {
        const [{ lodiPrefsOf }, res] = await Promise.all([
          import("../lib/right-hand-prefs"),
          request(`${org(orgId)}/team-week`),
        ]);
        return lodiPrefsOf(res);
      },
      setTeamWeek: async (orgId, patch) => {
        const [{ lodiPrefsOf }, res] = await Promise.all([
          import("../lib/right-hand-prefs"),
          request(`${org(orgId)}/team-week`, { method: "PUT", json: patch }),
        ]);
        return lodiPrefsOf(res);
      },
      actOnTeamWeek: (orgId, messageId, act) => request(`${org(orgId)}/team-week/${enc(messageId)}`, { json: act }),
      audit: (orgId, query = {}) =>
        request(`${org(orgId)}/audit`, {
          query: {
            actorType: query.actorType,
            actorId: query.actorId,
            via: query.via,
            outcome: query.outcome?.length ? query.outcome.join(",") : undefined,
            waiting: query.waiting ? "true" : undefined,
            kind: query.kind,
            q: query.q?.trim() || undefined,
            from: query.from,
            to: query.to,
            guardrailsOnly: query.guardrailsOnly ? "true" : undefined,
            configOnly: query.configOnly ? "true" : undefined,
            operation: query.operation,
            before: query.before,
            limit: query.limit,
          },
        }),
      auditIntegrity: (orgId, options) =>
        request(`${org(orgId)}/audit/integrity`, {
          query: { full: options?.full ? "true" : undefined },
        }),
      auditEvidence: (orgId, locale) => request(`${org(orgId)}/audit/evidence`, { query: { locale } }),
      governance: (orgId) => request(`${org(orgId)}/governance`),
      updateGuardrailPolicies: (orgId, patch) =>
        request(`${org(orgId)}/governance/policies`, { method: "PUT", json: patch }),
      setWorkspacePause: (orgId, input) => request(`${org(orgId)}/governance/pause`, { method: "PUT", json: input }),
      setAgentPause: (orgId, agentId, input) =>
        request(`${org(orgId)}/governance/agents/${enc(agentId)}/pause`, { method: "PUT", json: input }),
      orgApprovalRules: (orgId) => request(`${org(orgId)}/governance/approval-rules`),
      removeOrgApprovalRule: (orgId, ruleId) =>
        request(`${org(orgId)}/governance/approval-rules/${enc(ruleId)}`, {
          method: "DELETE",
        }),
      testDlp: (orgId, input) => request(`${org(orgId)}/governance/dlp/test`, { json: input }),
      dataFoundation: (orgId) => request(`${org(orgId)}/governance/data-foundation`),
      dataCatalog: (orgId) => request(`${org(orgId)}/governance/data-catalog`),
      setDataCatalogEntry: (orgId, kind, sourceId, patch) =>
        request(`${org(orgId)}/governance/data-catalog/${enc(kind)}/${enc(sourceId)}`, {
          method: "PUT",
          json: patch,
        }),
    },
    agents: {
      planUsage: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/usage`),
      usageCaps: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/usage/caps`),
      setUsageCaps: (orgId, agentId, limits) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/usage/caps`, {
          method: "PUT",
          json: limits,
        }),
      team: (orgId) => request(`${org(orgId)}/team`),
      setLines: (orgId, changes) => request(`${org(orgId)}/agent-lines`, { method: "PUT", json: { changes } }),
      proposeChannelMove: (orgId, input) => request(`${org(orgId)}/team/channel-move`, { json: input }),
      create: (orgId, input) => request(`${org(orgId)}/agents`, { json: input }),
      setAgentPhoto: (orgId, agentId, body) =>
        files.upload<{ photo: string }>(
          `/api/app/organizations/${enc(orgId)}/agents/${enc(agentId)}/photo`,
          body,
          "PUT",
        ),
      removeAgentPhoto: (orgId, agentId) =>
        request(`/api/app/organizations/${enc(orgId)}/agents/${enc(agentId)}/photo`, { method: "DELETE" }),
      pictures: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/pictures`),
      drawPortrait: (orgId, agentId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/pictures/portrait`, { json: input }),
      choosePortrait: (orgId, agentId, pictureId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/pictures/${enc(pictureId)}/use`, {
          json: {},
        }),
      animatePhoto: (orgId, agentId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/pictures/moods`, { json: input }),
      clearPhotoMoods: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/pictures/moods`, { method: "DELETE" }),
      setMoodFile: (orgId, agentId, mood, body) =>
        files.upload<AgentPicture>(
          `/api/app/organizations/${enc(orgId)}/agents/${enc(agentId)}/pictures/moods/${enc(mood)}`,
          body,
          "PUT",
        ),
      proposal: (orgId, messageId) => request(`${org(orgId)}/agent-proposals/${enc(messageId)}`),
      denyProposal: (orgId, messageId) => request(`${org(orgId)}/agent-proposals/${enc(messageId)}/deny`, { json: {} }),
      createProposed: (orgId, messageId, options) =>
        request(`${org(orgId)}/agent-proposals/${enc(messageId)}/create`, {
          json: { ...(options?.test ? { test: true } : {}), ...(options?.edits ? { edits: options.edits } : {}) },
        }),
      askProposal: (orgId, messageId) => request(`${org(orgId)}/agent-proposals/${enc(messageId)}/ask`, { json: {} }),
      createTeam: (orgId, messageId) =>
        request(`${org(orgId)}/team-proposals/${enc(messageId)}/create`, {
          json: {},
        }),
      denyTeam: (orgId, messageId) => request(`${org(orgId)}/team-proposals/${enc(messageId)}/deny`, { json: {} }),
      undoTeam: (orgId, messageId) => request(`${org(orgId)}/team-proposals/${enc(messageId)}/undo`, { json: {} }),
      adjustTeamAgent: (orgId, messageId, handle, patch) =>
        request(`${org(orgId)}/team-proposals/${enc(messageId)}/agents/${enc(handle)}`, {
          method: "PATCH",
          json: patch,
        }),
      teamTemplates: async (orgId, locale, withDoug) =>
        (
          await request<{ templates: TeamTemplate[]; doug?: DougTeamTemplate }>(`${org(orgId)}/team-templates`, {
            ...(locale || withDoug
              ? { query: { ...(locale ? { locale } : {}), ...(withDoug ? { with: "doug" } : {}) } }
              : {}),
          })
        ).templates,
      dougTemplate: async (orgId, locale) => {
        const { doug, dougUnavailable } = await request<{
          templates: TeamTemplate[];
          doug?: DougTeamTemplate;
          dougUnavailable?: DougTeamUnavailable;
        }>(`${org(orgId)}/team-templates`, { query: { with: "doug", ...(locale ? { locale } : {}) } });
        return { ...(doug ? { doug } : {}), ...(dougUnavailable ? { unavailable: dougUnavailable } : {}) };
      },
      applyTeamTemplate: (orgId, templateId, locale, handles, basic, add) =>
        request(`${org(orgId)}/team-templates/${enc(templateId)}/use`, {
          json: {
            ...(locale ? { locale } : {}),
            ...(handles ? { handles } : {}),
            ...(basic ? { basic } : {}),
            ...(add ? { add } : {}),
          },
        }),
      decideCostly: (orgId, signalId, decision) =>
        request(`${org(orgId)}/autonomy-proposals/${enc(signalId)}`, {
          json: { decision },
        }),
      proposalRoutine: (orgId, messageId) =>
        request(`${org(orgId)}/agent-proposals/${enc(messageId)}/routine`, { json: {} }),
      update: (orgId, agentId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}`, { method: "PATCH", json: input }),
      confirmSetup: (orgId, agentId, step) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/setup/${enc(step)}`, { json: {} }),
      closeSetup: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/setup`, { method: "DELETE" }),
      archive: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}`, { method: "DELETE" }),
      unarchive: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/unarchive`, { json: {} }),
      purge: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}`, { method: "DELETE", query: { purge: "true" } }),
      addCredential: (orgId, input) => request(`${org(orgId)}/credentials`, { json: input }),
      endpointModels: (orgId, input) => request(`${org(orgId)}/credentials/endpoint-models`, { json: input }),
      setEndpointModels: (orgId, id, models) =>
        request(`${org(orgId)}/credentials/${enc(id)}/models`, {
          method: "PUT",
          json: { models },
        }),
      rotateCredential: (orgId, id, input) => request(`${org(orgId)}/credentials/${enc(id)}/rotate`, { json: input }),
      removeCredential: (orgId, id, purge, release) =>
        request(`${org(orgId)}/credentials/${enc(id)}`, {
          method: "DELETE",
          query: { purge: purge ? "true" : undefined, release: release ? "true" : undefined },
        }),
      makeDefaultCredential: (orgId, id) => request(`${org(orgId)}/credentials/${enc(id)}/make-default`, { json: {} }),
      removeCredentialCopies: (orgId, id) =>
        request(`${org(orgId)}/credentials/${enc(id)}/remove-copies`, { json: {} }),
      checkCredential: (orgId, id) => request(`${org(orgId)}/credentials/${enc(id)}/check`, { json: {} }),
      platformKeyAvailable: (orgId) => field("available", `${org(orgId)}/credentials/platform`),
      usageQueue: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/usage-queue`),
      cancelUsageQueue: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/usage-queue/cancel`, {
          method: "POST",
        }),
      ronda: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/ronda`),
      sectorPills: (orgId, agentId) => field("pills", `${org(orgId)}/agents/${enc(agentId)}/sector-pills`),
      showSectorCard: (orgId, agentId, sector) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/sector-cards/${enc(sector)}`, { method: "POST" }),
      setRonda: (orgId, agentId, schedule, timezone, model, options) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/ronda`, {
          method: "PUT",
          json: {
            schedule,
            ...(timezone ? { timezone } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(options?.scheduledAi !== undefined ? { scheduledAi: options.scheduledAi } : {}),
            ...(options?.level !== undefined ? { level: options.level } : {}),
            ...(options?.sources !== undefined ? { sources: options.sources } : {}),
          },
        }),
      importFromGithub: (orgId, url) =>
        request(`${org(orgId)}/agent-imports/github`, {
          json: { url },
        }),
      setChannels: (orgId, agentId, channels) =>
        field("channels", `${org(orgId)}/agents/${enc(agentId)}/channels`, {
          method: "PUT",
          json: { channels },
        }),
      setBrain: (orgId, agentId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/brain`, { method: "PUT", json: input }),
      aiCockpit: (orgId) => request(`${org(orgId)}/ai-cockpit`),
      batchAiCockpit: (orgId, input) => request(`${org(orgId)}/ai-cockpit/batch`, { json: input }),
      simulateAiCockpit: (orgId, input) => request(`${org(orgId)}/ai-cockpit/simulate`, { json: input }),
      brainMachines: (orgId) => field("machines", `${org(orgId)}/brain-machines`),
      applySetup: async (orgId, input) => {
        const batches: string[][] = [];
        for (let i = 0; i < input.agentIds.length; i += SETUP_AGENTS_PER_CALL) {
          batches.push(input.agentIds.slice(i, i + SETUP_AGENTS_PER_CALL));
        }
        if (batches.length === 0) return [];
        const pages = new Array<AgentSetupResult[]>(batches.length);
        let next = 0;
        const workers = Math.min(SETUP_MAX_CONCURRENCY, batches.length);
        await Promise.all(
          Array.from({ length: workers }, async () => {
            while (next < batches.length) {
              const index = next++;
              const page = await request<{ results: AgentSetupResult[] }>(`${org(orgId)}/agent-setup`, {
                json: { ...input, agentIds: batches[index] },
              });
              pages[index] = page.results;
            }
          }),
        );
        return pages.flat();
      },
      newAgentSetup: (orgId) => field("setup", `${org(orgId)}/agent-setup`),
      runs: (orgId, filter = {}) => field("runs", `${org(orgId)}/runs`, { query: filter }),
      run: (orgId, runId) => request(`${org(orgId)}/runs/${enc(runId)}`),
      cancelRun: (orgId, runId, reason, chain) =>
        request(`${org(orgId)}/runs/${enc(runId)}/cancel`, {
          json: { ...(reason ? { reason } : {}), ...(chain ? { chain } : {}) },
        }),
      stopReason: (orgId, runId, reason) =>
        request(`${org(orgId)}/runs/${enc(runId)}/stop-reason`, { json: { reason } }),
      continueRun: (orgId, runId) => request(`${org(orgId)}/runs/${enc(runId)}/continue`, { json: {} }),
      retryRun: (orgId, runId, choice) => request(`${org(orgId)}/runs/${enc(runId)}/retry`, { json: choice ?? {} }),
      consultations: async (orgId, channelId) =>
        (
          (await nullOn(404, () =>
            request<{ consultations: RunConsultation[] }>(`${org(orgId)}/channels/${enc(channelId)}/consultations`),
          )) ?? { consultations: [] }
        ).consultations,
      consultation: (orgId, channelId, consultationId) =>
        nullOn(404, () =>
          request<ConsultationConversation>(
            `${org(orgId)}/channels/${enc(channelId)}/consultations/${enc(consultationId)}`,
          ),
        ),
    },
    chat: {
      createChannel: (orgId, input) => request(`${org(orgId)}/channels`, { json: input }),
      createCategory: (orgId, input) => request(`${org(orgId)}/channel-categories`, { json: input }),
      renameCategory: (orgId, categoryId, name) =>
        request(`${org(orgId)}/channel-categories/${enc(categoryId)}`, {
          method: "PATCH",
          json: { name },
        }),
      deleteCategory: (orgId, categoryId) =>
        request(`${org(orgId)}/channel-categories/${enc(categoryId)}`, { method: "DELETE" }),
      placeCategory: (orgId, categoryId, beforeCategoryId) =>
        request(`${org(orgId)}/channel-categories/${enc(categoryId)}/place`, {
          method: "PUT",
          json: { beforeCategoryId },
        }),
      place: (orgId, channelId, input) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/place`, { method: "PUT", json: input }),
      join: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/join`, { json: {} }),
      leave: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/leave`, { json: {} }),
      card: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/card`),
      messageCard: (orgId, messageId) => request(`${org(orgId)}/messages/${enc(messageId)}/card`),
      idRef: (orgId, id) => request(`${org(orgId)}/refs/${enc(id)}`),
      update: (orgId, channelId, input) =>
        request(`${org(orgId)}/channels/${enc(channelId)}`, { method: "PATCH", json: input }),
      setIcon: (orgId, channelId, input) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/icon`, { method: "PUT", json: input }),
      removeIcon: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/icon`, { method: "DELETE" }),
      reactions: (orgId, messageId) => field("reactions", `${org(orgId)}/messages/${enc(messageId)}/reactions`),
      react: (orgId, messageId, reaction) =>
        field("reactions", `${org(orgId)}/messages/${enc(messageId)}/reactions`, {
          json: { reaction },
        }),
      unreact: (orgId, messageId, reaction) =>
        field("reactions", `${org(orgId)}/messages/${enc(messageId)}/reactions`, {
          method: "DELETE",
          query: { reaction },
        }),
      correct: async (orgId, messageId, body) => {
        await request<unknown>(`${org(orgId)}/messages/${enc(messageId)}/correction`, { json: { body } });
      },
      keepCorrection: (orgId, messageId, input) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/standing-correction`, { json: input }),
      answerNow: (orgId, messageId) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/answer-now`, {
          json: {},
        }),
      setComment: (orgId, messageId, state) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/comment`, { method: "PUT", json: { state } }),
      followUps: async (orgId, channelId) =>
        (
          (await nullOn(404, () =>
            request<{ followUps: PendingReturn[] }>(`${org(orgId)}/channels/${enc(channelId)}/follow-ups`),
          )) ?? { followUps: [] }
        ).followUps,
      cancelFollowUp: (orgId, messageId) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/cancel-follow-up`, { json: {} }),
      answerGitHub: (orgId, messageId) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/github-answer`, { json: {} }),
      archive: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}`, { method: "DELETE" }),
      unarchive: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/unarchive`, { json: {} }),
      archived: (orgId) => field("channels", `${org(orgId)}/archived-channels`),
      deleteChannel: (orgId, channelId, name) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/delete`, { json: { name } }),
      addMember: (orgId, channelId, member) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/members`, { json: member }),
      removeMember: (orgId, channelId, member) =>
        request(
          "agentId" in member
            ? `${org(orgId)}/channels/${enc(channelId)}/members/agents/${enc(member.agentId)}`
            : `${org(orgId)}/channels/${enc(channelId)}/members/people/${enc(member.userId)}`,
          { method: "DELETE" },
        ),
      setAutoReply: (orgId, channelId, agentId, autoReply) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/members/agents/${enc(agentId)}`, {
          method: "PATCH",
          json: { autoReply },
        }),
      permissions: (orgId, channelId) => field("overrides", `${org(orgId)}/channels/${enc(channelId)}/permissions`),
      setPermission: async (orgId, channelId, override) =>
        (await request<ChannelOverride | undefined>(`${org(orgId)}/channels/${enc(channelId)}/permissions`, {
          method: "PUT",
          json: override,
        })) ?? null,
    },
    threads: {
      create: (orgId, input) => request(`${org(orgId)}/threads`, { json: input }),
      update: (orgId, threadId, patch) =>
        request(`${org(orgId)}/threads/${enc(threadId)}`, { method: "PATCH", json: patch }),
      remove: (orgId, threadId) => request(`${org(orgId)}/threads/${enc(threadId)}`, { method: "DELETE" }),
      act: (orgId, threadId, action) => request(`${org(orgId)}/threads/${enc(threadId)}/${action}`, { json: {} }),
    },
    notifications: {
      readAll: (orgId, filter) => request(`${org(orgId)}/notifications/read-all`, { json: filter ? { filter } : {} }),
      doneAll: (orgId, filter) => request(`${org(orgId)}/notifications/done-all`, { json: filter ? { filter } : {} }),
      prefs: (orgId) => request(`${org(orgId)}/notification-prefs`),
      setPref: (orgId, category, on) =>
        request(`${org(orgId)}/notification-prefs`, { method: "PUT", json: { category, on } }),
      askAdmins: (orgId, ask) => request(`${org(orgId)}/admin-asks`, { json: ask }),
    },
    actions: {
      undo: (orgId, actionId) => request(`${org(orgId)}/actions/${enc(actionId)}/undo`, { json: {} }),
      redo: (orgId, actionId) => request(`${org(orgId)}/actions/${enc(actionId)}/redo`, { json: {} }),
      undoMessage: (orgId, messageId) => request(`${org(orgId)}/messages/${enc(messageId)}/actions/undo`, { json: {} }),
    },
    actionCards: {
      get: (orgId, messageId) => request(`${org(orgId)}/action-cards/${enc(messageId)}`),
      decide: (orgId, messageId, decision, knows) =>
        request(`${org(orgId)}/action-cards/${enc(messageId)}/${decision}`, {
          json: knows ? { knows } : {},
        }),
    },
    agentForYou: {
      get: (orgId, agentId, limit) => request(`${org(orgId)}/agents/${enc(agentId)}/for-you`, { query: { limit } }),
    },
    pins: {
      list: (orgId, channelId) => field("pins", `${org(orgId)}/channels/${enc(channelId)}/pins`),
      pin: (orgId, channelId, messageId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/pins/${enc(messageId)}`, { json: {} }),
      unpin: (orgId, channelId, messageId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/pins/${enc(messageId)}`, { method: "DELETE" }),
    },
    safety: {
      report: (orgId, { channelId, messageId, reason, note }) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/messages/${enc(messageId)}/report`, {
          json: { reason, ...(note ? { note } : {}) },
        }),
      blocks: (orgId) => field("blocks", `${org(orgId)}/blocks`),
      block: (orgId, userId) => request(`${org(orgId)}/blocks/${enc(userId)}`, { method: "PUT", json: {} }),
      unblock: (orgId, userId) => request(`${org(orgId)}/blocks/${enc(userId)}`, { method: "DELETE" }),
    },
    threadFollows: {
      follow: (orgId, threadId) =>
        request(`${org(orgId)}/threads/${enc(threadId)}/follow`, { method: "PUT", json: {} }),
      unfollow: (orgId, threadId) => request(`${org(orgId)}/threads/${enc(threadId)}/follow`, { method: "DELETE" }),
    },
    reads: {
      mute: (orgId, channelId, muted) =>
        request(
          `${org(orgId)}/channels/${enc(channelId)}/mute`,
          muted ? { method: "PUT", json: {} } : { method: "DELETE" },
        ),
      markThreadRead: (orgId, threadId) => request(`${org(orgId)}/threads/${enc(threadId)}/read`, { json: {} }),
      markChannelThreadsRead: (orgId, channelId, input) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/threads/read`, { json: input }),
      unreadThreads: async (orgId) => unreadThreadsOf(await request<UnreadThreads>(`${org(orgId)}/unread-threads`)),
      unreadTasks: (orgId) => field("tasks", `${org(orgId)}/unread-tasks`),
      unreadFiles: (orgId) => field("files", `${org(orgId)}/unread-files`),
    },
    working: {
      list: (orgId) => field("runs", `${org(orgId)}/active-runs`),
      taskManager: (orgId, since, doneToday) =>
        request(`${org(orgId)}/task-manager`, {
          query: { since: since || undefined, doneToday: doneToday ? "true" : undefined },
        }),
      taskSteps: (orgId, runId) => request(`${org(orgId)}/task-manager/${enc(runId)}/steps`),
      continueTasks: (orgId, runIds) => request(`${org(orgId)}/task-manager/continue`, { json: { runIds } }),
    },
    mail: loadOps("mail"),
    databases: loadOps("databases"),
    browser: loadInfra("browser"),
    browserProfiles: loadInfra("browserProfiles"),
    desktop: loadInfra("desktop"),
    vault: loadOps("vault"),
    sessions: {
      list: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/sessions`),
      start: (orgId, channelId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/sessions`, {
          json: {},
        }),
      messages: (orgId, channelId, sessionId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/sessions/${enc(sessionId)}/messages`),
      reopen: (orgId, channelId, sessionId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/sessions/${enc(sessionId)}/reopen`, { json: {} }),
      rename: (orgId, channelId, sessionId, title) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/sessions/${enc(sessionId)}/title`, {
          method: "PUT",
          json: { title },
        }),
      contextStatus: (orgId, channelId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.threadId) qs.set("threadId", opts.threadId);
        if (opts?.agentId) qs.set("agentId", opts.agentId);
        const tail = qs.toString();
        return request<ConversationContextStatus>(
          `${org(orgId)}/channels/${enc(channelId)}/context-status${tail ? `?${tail}` : ""}`,
        );
      },
      compact: (orgId, channelId, input) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/compact`, {
          json: input ?? {},
        }),
    },
    phoneCalls: loadOps("phoneCalls"),
    meetings: loadOps("meetings"),
    studio: loadMedia("studio"),
    videoReviews: loadMedia("videoReviews"),
    whatsapp: loadWhatsapp("whatsapp"),
    gifs: loadMedia("gifs"),
    reminders: {
      create: (orgId, input) => request(`${org(orgId)}/reminders`, { json: input }),
      list: (orgId) => field("reminders", `${org(orgId)}/reminders`),
      cancel: (orgId, reminderId) => request(`${org(orgId)}/reminders/${enc(reminderId)}`, { method: "DELETE" }),
    },
    roles: {
      list: (orgId) => request(`${org(orgId)}/roles`),
      create: (orgId, input) => request(`${org(orgId)}/roles`, { json: input }),
      update: (orgId, roleId, patch) => request(`${org(orgId)}/roles/${enc(roleId)}`, { method: "PATCH", json: patch }),
      remove: (orgId, roleId) => request(`${org(orgId)}/roles/${enc(roleId)}`, { method: "DELETE" }),
      reorder: (orgId, ids) => request(`${org(orgId)}/roles/order`, { method: "PUT", json: { ids } }),
      setFor: (orgId, userId, roleIds, via, mailLossSeen) =>
        request(`${org(orgId)}/members/${enc(userId)}/roles`, {
          method: "PUT",
          json: { roleIds, ...(mailLossSeen ? { mailLossSeen } : {}) },
          query: via ? { via } : {},
        }),
      setRow: (orgId, row, holders) =>
        request(`${org(orgId)}/permissions/${enc(row)}`, { method: "PUT", json: holders }),
      mailLoss: (orgId, roleId, userIds) =>
        field("mailboxes", `${org(orgId)}/roles/${enc(roleId)}/members/preview`, {
          json: { userIds },
        }),
    },
    agentGroups: loadOps("agentGroups"),
    imports: loadOps("imports"),
    fixedIp: loadInfra("fixedIp"),
    houseAi: loadInfra("houseAi"),
    liveVoice: loadOps("liveVoice"),
    voice: {
      allowed: (orgId) => request(`${org(orgId)}/voice/allowed`),
      send: (orgId, channelId, input) => {
        const form = new FormData();
        const name = input.blob.type.startsWith("audio/webm") ? "voice.webm" : "voice.m4a";
        form.set("file", input.blob, name);
        form.set("durationMs", String(Math.round(input.durationMs)));
        form.set("peaks", JSON.stringify(input.peaks));
        form.set("clientId", input.clientId);
        if (input.threadId) form.set("threadId", input.threadId);
        if (input.replyTo) form.set("replyTo", input.replyTo);
        if (input.language) form.set("language", input.language);
        if (input.text?.trim()) form.set("text", input.text);
        if (input.attachments?.length) form.set("attachments", JSON.stringify(input.attachments));
        if (input.review) form.set("review", JSON.stringify(input.review));
        return files.upload<{ clipId: string }>(`${org(orgId)}/channels/${enc(channelId)}/voice`, form);
      },
      dictate: (orgId, channelId, input) => {
        const form = new FormData();
        form.set("file", input.blob, input.blob.type.startsWith("audio/webm") ? "voice.webm" : "voice.m4a");
        form.set("durationMs", String(Math.max(1, Math.round(input.durationMs))));
        if (input.language) form.set("language", input.language);
        return files.upload<{ text: string }>(`${org(orgId)}/channels/${enc(channelId)}/voice/dictate`, form);
      },
    },
    approvals: {
      list: (orgId, filter = {}) => field("approvals", `${org(orgId)}/approvals`, { query: filter }),
      get: (orgId, id) => request(`${org(orgId)}/approvals/${enc(id)}`),
      approve: (orgId, id, reason, always, via, edits) =>
        request(`${org(orgId)}/approvals/${enc(id)}/approve`, {
          json: {
            ...(reason ? { reason } : {}),
            ...(always ? { always: true } : {}),
            ...(via ? { via } : {}),
            ...(edits ? { edits } : {}),
          },
        }),
      refuse: (orgId, id, reason, via) =>
        request(`${org(orgId)}/approvals/${enc(id)}/refuse`, {
          json: { ...(reason ? { reason } : {}), ...(via ? { via } : {}) },
        }),
      cancel: (orgId, id) => request(`${org(orgId)}/approvals/${enc(id)}/cancel`, { json: {} }),
      googleDoc: (orgId, id) => request(`${org(orgId)}/approvals/${enc(id)}/google-doc`),
      googleDocPictureUrl: (orgId, id, artifactId) =>
        `${base}${org(orgId)}/approvals/${enc(id)}/google-doc/pictures/${enc(artifactId)}`,
      googleDocsAvailable: (orgId) => request<{ available: boolean }>(`${org(orgId)}/google-docs`),
      googleDocByLink: (orgId, documentId, tabId, channelId) =>
        request(
          `${org(orgId)}/google-docs/${enc(documentId)}?channel=${enc(channelId)}${tabId ? `&tab=${enc(tabId)}` : ""}`,
        ),
      googleDocUndoPreview: (orgId, id) => request(`${org(orgId)}/approvals/${enc(id)}/google-doc/undo`),
      undoGoogleDoc: (orgId, id) => request(`${org(orgId)}/approvals/${enc(id)}/google-doc/undo`, { json: {} }),
      googleFileEditRule: (orgId, fileId, channel, kind, enabled, connectionId) =>
        request<{ enabled: boolean; canChange: boolean; accounts?: { id: string; label: string }[] }>(
          `${org(orgId)}/google-docs/${enc(fileId)}/edit-rule?channel=${enc(channel)}&kind=${kind}${connectionId ? `&connectionId=${enc(connectionId)}` : ""}`,
          enabled === undefined ? undefined : { method: "PUT", json: { enabled } },
        ),
      googleDocRequests: (orgId, documentId, channelId, kind = "document") =>
        request(`${org(orgId)}/google-docs/${enc(documentId)}/requests?channel=${enc(channelId)}&kind=${kind}`),
      googleDocPassages: (orgId, documentId, channel) =>
        request(`${org(orgId)}/google-docs/${enc(documentId)}/passages?channel=${enc(channel)}`),
      askGoogleDocPassage: (orgId, documentId, channel, input) =>
        request<{ messageId: string }>(`${org(orgId)}/google-docs/${enc(documentId)}/passages`, {
          json: { channel, ...input },
        }),
      redoGoogleDocAction: (orgId, documentId, channel, input) =>
        request<{ messageId: string }>(`${org(orgId)}/google-docs/${enc(documentId)}/requests/redo`, {
          json: { channel, ...input },
        }),
      withdrawGoogleDocActions: (orgId, documentId, channel, withdrawn) =>
        request(`${org(orgId)}/google-docs/${enc(documentId)}/requests/withdraw`, {
          json: { channel, ...withdrawn },
        }),
      decideMany: (orgId, input) => request(`${org(orgId)}/approvals/decide`, { json: input }),
      rules: (orgId, agentId) => field("rules", `${org(orgId)}/agents/${enc(agentId)}/approval-rules`),
      removeRule: (orgId, agentId, ruleId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/approval-rules/${enc(ruleId)}`, { method: "DELETE" }),
      covers: (orgId) => request(`${org(orgId)}/me/approval-cover`),
      setCover: (orgId, input) => request(`${org(orgId)}/me/approval-cover`, { method: "PUT", json: input }),
      endCover: (orgId, userId) => request(`${org(orgId)}/approval-covers/${enc(userId)}`, { method: "DELETE" }),
      rightHand: (orgId) => request(`${org(orgId)}/me/right-hand-approvals`),
      setRightHand: (orgId, input) => request(`${org(orgId)}/me/right-hand-approvals`, { method: "PUT", json: input }),
      undoRightHand: (orgId, decisionId) =>
        request(`${org(orgId)}/right-hand-decisions/${enc(decisionId)}/undo`, { method: "POST", json: {} }),
    },
    connectors: loadOps("connectors"),
    carry: loadOps("carry"),
    githubApp: loadOps("githubApp"),
    search: {
      query: (orgId, input, signal) =>
        field("hits", `${org(orgId)}/search`, {
          signal,
          query: { q: input.q, kinds: input.kinds?.join(","), limit: input.limit, ...filterQuery(input.filters) },
        }),
    },
    memory: loadOps("memory"),
    sandbox: loadInfra("sandbox"),
    devices: loadInfra("devices"),
    machines: loadInfra("machines"),
    apps: loadOps("apps"),
    integrationApps: loadOps("integrationApps"),
    skills: loadOps("skills"),
    access: loadOps("access"),
    invites: loadOps("invites"),
    joinRequests: loadOps("joinRequests"),
    storage: loadInfra("storage"),
    artifacts: loadMedia("artifacts"),
    issues: loadWork("issues"),
    dashboards: loadWork("dashboards"),
    kanban: loadWork("kanban"),
    marketplace: loadWork("marketplace"),
    localApps: loadWork("localApps"),
    crm: loadWork("crm"),
    calibration: loadInfra("calibration"),
    sendChecks: loadOps("sendChecks"),
    scrollTests: loadMedia("scrollTests"),
    cliMcps: loadInfra("cliMcps"),
    media: loadMedia("media"),
    proactivity: loadOps("proactivity"),
    dougCentral: loadOps("dougCentral"),
    wallet: loadOps("wallet"),
    dev: loadInfra("dev"),
    aiGovernance: loadOps("aiGovernance"),
    portal: loadPortal("portal"),
    live: loadMedia("live", {
      assetUrl: (orgId, fileId, assetId) => `${base}${org(orgId)}/artifacts/${enc(fileId)}/assets/${enc(assetId)}`,
      previewMediaUrl: (orgId, fileId, name, version) =>
        `${base}${org(orgId)}/artifacts/${enc(fileId)}/preview/media/${enc(name)}${version ? `?version=${version}` : ""}`,
    }),
    missions: loadWork("missions"),
    routines: {
      list: (orgId) => field("routines", `${org(orgId)}/routines`),
      parseSchedule: (orgId, phrase, timezone, options) =>
        request(`${org(orgId)}/routines/parse-schedule`, {
          json: { phrase, timezone, ...(options?.allowOnce ? { allowOnce: true } : {}) },
        }),
      create: (orgId, input) => request(`${org(orgId)}/routines`, { json: input }),
      setActive: (orgId, id, active) =>
        request(`${org(orgId)}/routines/${enc(id)}`, { method: "PATCH", json: { active } }),
      runNow: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/run`, { json: {} }),
      stop: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/stop`, { json: {} }),
      takeOver: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/take-over`, { json: {} }),
      continueUsage: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/continue`, { json: {} }),
      runs: (orgId, id) => field("runs", `${org(orgId)}/routines/${enc(id)}/runs`),
      parseRule: (orgId, phrase, timezone) =>
        request(`${org(orgId)}/routines/parse-rule`, { json: { phrase, ...(timezone ? { timezone } : {}) } }),
      describeRule: (orgId, rule) => request(`${org(orgId)}/routines/describe-rule`, { json: { rule } }),
      update: (orgId, id, patch) => request(`${org(orgId)}/routines/${enc(id)}`, { method: "PATCH", json: patch }),
      remove: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}`, { method: "DELETE" }),
      duplicate: (orgId, id, name) =>
        request(`${org(orgId)}/routines/${enc(id)}/duplicate`, { json: name ? { name } : {} }),
      hook: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/hook`),
      newHookAddress: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/hook/address`, { json: {} }),
      newHookSecret: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/hook/secret`, { json: {} }),
      removeHookSecret: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/hook/secret`, { method: "DELETE" }),
      mcpEvents: (orgId, id) => field("subscriptions", `${org(orgId)}/routines/${enc(id)}/mcp-events`),
      addMcpEvent: (orgId, id, input) => request(`${org(orgId)}/routines/${enc(id)}/mcp-events`, { json: input }),
      updateMcpEvent: (orgId, id, subscriptionId, patch) =>
        request(`${org(orgId)}/routines/${enc(id)}/mcp-events/${enc(subscriptionId)}`, {
          method: "PATCH",
          json: patch,
        }),
      removeMcpEvent: (orgId, id, subscriptionId) =>
        request(`${org(orgId)}/routines/${enc(id)}/mcp-events/${enc(subscriptionId)}`, { method: "DELETE" }),
      reconnectMcpEvent: (orgId, id, subscriptionId) =>
        request(`${org(orgId)}/routines/${enc(id)}/mcp-events/${enc(subscriptionId)}/reconnect`, {
          json: {},
        }),
      testHook: (orgId, id) =>
        request(`${org(orgId)}/routines/${enc(id)}/hook/test`, {
          json: {},
        }),
      webhookSetup: (orgId, provider) => request(`${org(orgId)}/webhooks/${enc(provider)}`),
      ensureWebhook: (orgId, provider) =>
        request(`${org(orgId)}/webhooks/${enc(provider)}`, { method: "PUT", json: {} }),
      setWebhookSecret: (orgId, provider, secret) =>
        request(`${org(orgId)}/webhooks/${enc(provider)}/secret`, { method: "PUT", json: { secret } }),
      addWebhookToRepo: (orgId, repo) => request(`${org(orgId)}/webhooks/github/repository`, { json: { repo } }),
      brain: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/brain`),
      setBrain: (orgId, id, input) =>
        request(`${org(orgId)}/routines/${enc(id)}/brain`, { method: "PUT", json: input }),
      clearBrain: (orgId, id) => request(`${org(orgId)}/routines/${enc(id)}/brain`, { method: "DELETE" }),
    },
    wiki: loadWork("wiki"),
    agenda: loadWork("agenda"),
    calendar: loadWork("calendar"),
    customConnectors: loadOps("customConnectors"),
    questions: {
      answer: (orgId, questionId, input) =>
        request(`${org(orgId)}/questions/${enc(questionId)}/answer`, { json: input }),
      dismiss: (orgId, questionId) => request(`${org(orgId)}/questions/${enc(questionId)}/dismiss`, { json: {} }),
    },
    signatures: {
      sign: (orgId, requestId, input) =>
        request(`${org(orgId)}/signature-requests/${enc(requestId)}/sign`, { json: input }),
      decline: (orgId, requestId) =>
        request(`${org(orgId)}/signature-requests/${enc(requestId)}/decline`, { json: {} }),
    },
    secrets: {
      get: (orgId, requestId) => request(`${org(orgId)}/secret-requests/${enc(requestId)}`),
      deliver: (orgId, requestId, box, vault) =>
        request(`${org(orgId)}/secret-requests/${enc(requestId)}/deliver`, {
          json: { box, ...(vault ? { vault } : {}) },
        }),
      decline: (orgId, requestId) => request(`${org(orgId)}/secret-requests/${enc(requestId)}/decline`, { json: {} }),
      list: (orgId, agentId) => field("secrets", `${org(orgId)}/agents/${enc(agentId)}/secrets`),
      remove: (orgId, agentId, name, machineId) =>
        request(
          `${org(orgId)}/agents/${enc(agentId)}/secrets/${enc(name)}${machineId ? `?machineId=${enc(machineId)}` : ""}`,
          { method: "DELETE" },
        ),
      saveToVault: (orgId, requestId, input) =>
        request(`${org(orgId)}/secret-requests/${enc(requestId)}/vault`, { json: input }),
    },
    proposals: {
      list: (orgId, filter) => {
        const params = new URLSearchParams();
        if (filter?.ids) params.set("ids", filter.ids.join(","));
        if (filter?.status) params.set("status", filter.status);
        const qs = params.toString();
        return field("proposals", `${org(orgId)}/proposals${qs ? `?${qs}` : ""}`);
      },
      accept: (orgId, id, text) =>
        request(`${org(orgId)}/proposals/${enc(id)}/accept`, { json: text === undefined ? {} : { text } }),
      refuse: (orgId, id) => request(`${org(orgId)}/proposals/${enc(id)}/refuse`, { json: {} }),
      ask: (orgId, id) => request(`${org(orgId)}/proposals/${enc(id)}/ask`, { json: {} }),
    },
    repositories: loadOps("repositories"),
    scopes: loadOps("scopes"),
  } satisfies FeatureApiContract;
}
