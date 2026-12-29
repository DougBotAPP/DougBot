import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import type { ProactivityView } from "@dougbot/ui/proactivity";
import { createCalibrationApi } from "../calibration/api";
import { createCliMcpsApi } from "../cli-mcps/api";
import type { ConversationContextStatus } from "../conversation/types";
import { createCrmApi } from "../crm/api";
import { createDashboardsApi } from "../dashboards/api";
import { createKanbanApi } from "../kanban/api";
import { humanCheckHeaders } from "../lib/human-check";
import type { OnboardingStepId } from "../lib/onboarding";
import { lodiPrefsOf } from "../lib/right-hand-prefs";
import { CLOUD_SERVER } from "../lib/server";
import { type UnreadThreads, unreadThreadsOf } from "../lib/unread-threads";
import { voiceFields } from "../lib/voice";
import { createLiveApi } from "../live/api";
import { createLocalAppsApi } from "../local-apps/api";
import { createMarketplaceApi } from "../marketplace/api";
import type { MediaRef } from "../media/types";
import { createScrollTestsApi } from "../scroll-tests/api";
import { createSendChecksApi } from "../send-checks/api";
import type { VideoReviewNote } from "../video-reviews/types";
import type { WhatsAppFileSent, WhatsAppInstructionsDraft } from "../whatsapp/types";
import { auditFilters } from "./audit-query";
import type { HttpApi, OpenedWorkspace } from "./client";
import { createRequester, enc, type RequestOptions } from "./http";
import type { FeatureApiDeps } from "./http-client";
import type * as Api from "./types";

/** Search filters as query parameters (lists comma-separated). */
const filterQuery = (f: Api.SearchFilterInput | undefined) =>
  f
    ? Object.fromEntries(
        Object.entries(f).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") || undefined : v === true ? "true" : v]),
      )
    : {};

const pageBody = (to: Api.PageTarget) => (typeof to === "string" ? { url: to } : to);
const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
const SETUP_AGENTS_PER_CALL = 200;
const othersQuery = (options?: { others?: boolean }) => (options?.others ? "?others=1" : "");
const csv = (list: readonly string[] | undefined) => (list?.length ? list.join(",") : undefined);

const artifactQuery = (f: Api.ArtifactFilters) => ({
  q: f.q,
  kind: f.kind,
  kinds: csv(f.kinds),
  channelId: f.channelId,
  channelIds: csv(f.channelIds),
  authorType: f.author?.type,
  authorId: f.author?.id,
  changed: f.changed && f.author ? "1" : undefined,
  authors: csv(f.authors?.map((a) => `${a.type}:${a.id}`)),
  who: f.who,
  folderId: f.folder === undefined ? undefined : (f.folder.id ?? "root"),
  deep: f.folder?.deep ? "1" : undefined,
  drafts: f.drafts ? "1" : undefined,
  sort: f.sort && f.sort !== "recent" ? f.sort : undefined,
});

/** Factories for individual non-boot feature namespaces for `createHttpApi` (`http-client.ts`). */
export function featureFactories({ request, files, base, nullOn, fetch: fetchImpl }: FeatureApiDeps) {
  const field = async <K extends string, T>(key: K, path: string, options?: RequestOptions): Promise<T> =>
    (await request<Record<K, T>>(path, options))[key];
  // Simple workspace requests. Item routes insert one encoded identifier between two static path segments.
  const item = (orgId: string, collection: string, id: string, suffix: string) =>
    org(orgId) + collection + enc(id) + suffix;
  const get =
    <T>(path: string) =>
    (orgId: string) =>
      request<T>(org(orgId) + path);
  const getField =
    <T>(key: string, path: string) =>
    (orgId: string) =>
      field<string, T>(key, org(orgId) + path);
  const getItem =
    <T>(collection: string, suffix = "") =>
    (orgId: string, id: string) =>
      request<T>(item(orgId, collection, id, suffix));
  const getItemField =
    <T>(key: string, collection: string, suffix = "") =>
    (orgId: string, id: string) =>
      field<string, T>(key, item(orgId, collection, id, suffix));
  const remove =
    <T>(path: string) =>
    (orgId: string) =>
      request<T>(org(orgId) + path, { method: "DELETE" });
  const deleteItem =
    <T>(collection: string, suffix = "") =>
    (orgId: string, id: string) =>
      request<T>(item(orgId, collection, id, suffix), { method: "DELETE" });
  const post =
    <T>(path: string) =>
    (orgId: string) =>
      request<T>(org(orgId) + path, { json: {} });
  const postItem =
    <T>(collection: string, suffix = "") =>
    (orgId: string, id: string) =>
      request<T>(item(orgId, collection, id, suffix), { json: {} });
  const send =
    <I, T>(path: string, method?: "PUT" | "PATCH") =>
    (orgId: string, json: I) =>
      request<T>(org(orgId) + path, method ? { method, json } : { json });
  const sendItem =
    <I, T>(collection: string, suffix = "", method?: "PUT" | "PATCH") =>
    (orgId: string, id: string, json: I) =>
      request<T>(item(orgId, collection, id, suffix), method ? { method, json } : { json });
  const cloud = createRequester({ baseUrl: CLOUD_SERVER, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  return {
    system: () => ({
      setTelemetry: (enabled) => request("/api/app/telemetry", { method: "PUT", json: { enabled } }),
      requestServerUpdate: () => request("/api/app/server-update", { method: "POST", json: {} }),
      sendFeedback: (input) => request("/api/app/feedback", { json: input }),
      bugReportDesk: () => nullOn(404, () => request<Api.BugReportDesk>("/api/app/bug-reports")),
      openBugReport: () => request("/api/app/bug-reports", { json: {} }),
      bugReportPulls: () => request("/api/app/bug-reports/pulls"),
      enterBugDesk: () => request("/api/app/bug-reports/enter", { method: "POST", json: {} }),
      bugDeskNow: () => field("peers", "/api/app/bug-reports/now"),
      claimBugInvite: (token) => request("/api/app/bug-reports/invites/claim", { json: { token } }),
      uploadFeedbackFile: (file) => {
        const form = new FormData();
        form.append("file", file, file.name);
        return files.upload<Api.FeedbackFile>("/api/app/feedback/files", form);
      },
      dropFeedbackFile: (id) => request(`/api/app/feedback/files/${enc(id)}`, { method: "DELETE" }),
      decideFeedbackOffer: (orgId, messageId, decision) =>
        field("offer", `/api/app/feedback/offers/${enc(messageId)}`, {
          json: { orgId, decision },
        }),
      jev: () => nullOn(404, () => request<Api.JevKey>("/api/app/jev")),
      saveJev: (input) =>
        request("/api/app/jev", { method: "PUT", json: typeof input === "string" ? { apiKey: input } : input }),
      checkJev: () => request("/api/app/jev/check", { method: "POST" }),
      removeJev: () => request("/api/app/jev", { method: "DELETE" }),
      startJevTrial: (redirect) => request("/api/app/jev/trial/start", { json: { redirect } }),
      stopJevTrial: () => request("/api/app/jev/trial", { method: "DELETE" }),
      jevCourtesy: () => nullOn(404, () => request<Api.JevCourtesy>("/api/app/jev-relay/trial")),
      grantJevCourtesy: (input) => request("/api/app/jev-relay/grant", { json: input }),
      gifKey: () => nullOn(404, () => request<Api.GifKey>("/api/app/gif-key")),
      saveGifKey: (apiKey) => request("/api/app/gif-key", { method: "PUT", json: { apiKey } }),
      removeGifKey: () => request("/api/app/gif-key", { method: "DELETE" }),
      speechKey: () => nullOn(404, () => request<Api.SpeechKey>("/api/app/speech-key")),
      saveSpeechKey: (input) => request("/api/app/speech-key", { method: "PUT", json: input }),
      removeSpeechKey: () => request("/api/app/speech-key", { method: "DELETE" }),
      companyRequests: (query = {}) => {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") params.set(k, String(v));
        const qs = params.toString();
        return nullOn(404, () => request<Api.CompanyRequestPage>(`/api/app/companies${qs ? `?${qs}` : ""}`));
      },
      companyRequest: (id) => request(`/api/app/companies/${id}`),
      setCompanyStatus: (id, status) => request(`/api/app/companies/${id}/status`, { method: "PUT", json: { status } }),
      saveCompanyNotes: (id, notes) => request(`/api/app/companies/${id}/notes`, { method: "PUT", json: { notes } }),
      saveCompanyClientCode: (id, clientCode) =>
        request(`/api/app/companies/${id}/client-code`, { method: "PUT", json: { clientCode } }),
      deleteCompanyRequest: (id) => request(`/api/app/companies/${id}`, { method: "DELETE" }),
      inviteCompany: (id) => request(`/api/app/companies/${id}/invite`, { method: "POST", json: {} }),
    }),
    account: () => ({
      reserveTunnelAlias: (label) => request("/api/app/account/tunnel-alias", { json: { label } }),
      phoneSignIn: () => request("/api/app/phone-sign-in", { json: {} }),
      addPassword: (password) => request("/api/app/me/password", { json: { password } }),
      deletionPlan: () => request("/api/app/account/deletion"),
      deletionCode: () => request("/api/app/account/deletion/code", { json: {} }),
      delete: (input = {}) => request("/api/app/account", { method: "DELETE", json: input }),
      restore: () => request("/api/app/account/deletion", { method: "DELETE" }),
      changeEmail: (input) => request("/api/app/account/email", { json: input }),
      undoEmailChange: (token) => request("/api/app/email-undo", { json: { token } }),
    }),
    push: () => ({
      liveActivityStart: (orgId, messageId, locale) =>
        request(`${org(orgId)}/live-activities/start`, { query: { messageId, locale } }),
      liveActivityState: (orgId, since, locale) =>
        request(`${org(orgId)}/live-activities/state`, { query: { since: String(since), locale } }),
      registerLiveActivity: send("/live-activities", "PUT"),
      liveActivityPresence: (token, present) =>
        request("/api/app/push/live-activities/presence", { json: { token, present } }),
      endLiveActivity: (token) => request("/api/app/push/live-activities/end", { json: { token } }),
    }),
    orgs: () => ({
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
      saveBrand: (orgId, input: Api.BrandInput) =>
        request(`${org(orgId)}/brand`, {
          method: "PUT",
          json: input,
        }),
      deletionCode: post("/deletion/code"),
      deleteWorkspace: (orgId, input = {}) => field("deletion", `${org(orgId)}/deletion`, { json: input }),
      restore: remove("/deletion"),
      resetCode: post("/reset/code"),
      reset: (orgId, input = {}) => field("reset", `${org(orgId)}/reset`, { json: input }),
      setAvatar: send("/me/avatar", "PUT"),
      removeAvatar: remove("/me/avatar"),
      setLogo: send("/logo", "PUT"),
      removeLogo: remove("/logo"),
      sidebarItems: getField("items", "/me/sidebar"),
      setSidebarItem: (orgId, item, place) =>
        field("items", `${org(orgId)}/me/sidebar`, { method: "PATCH", json: { item, place } }),
      setSidebarItems: (orgId, items) => field("items", `${org(orgId)}/me/sidebar`, { method: "PUT", json: { items } }),
      sidebarOrder: getField("order", "/me/sidebar/order"),
      sidebarOrderState: async (orgId) => {
        const got = await request<{ order: Api.SidebarSection[]; saved?: boolean }>(`${org(orgId)}/me/sidebar/order`);
        return { order: got.order, saved: got.saved ?? null };
      },
      setSidebarOrder: (orgId, order) =>
        field("order", `${org(orgId)}/me/sidebar/order`, {
          method: "PUT",
          json: { order },
        }),
      issuesView: getField("view", "/me/issues-view"),
      setIssuesView: (orgId, view) => field("view", `${org(orgId)}/me/issues-view`, { method: "PUT", json: { view } }),
      sidebarToolOrder: getField("order", "/me/sidebar/tools"),
      setSidebarToolOrder: (orgId, order) =>
        field("order", `${org(orgId)}/me/sidebar/tools`, { method: "PUT", json: { order } }),
      update: (orgId, input) => request(org(orgId), { method: "PATCH", json: input }),
      changeRole: (orgId, userId, role, via) =>
        request(`${org(orgId)}/members/${enc(userId)}`, {
          method: "PATCH",
          json: { role },
          query: via ? { via } : {},
        }),
      removal: getItem("/members/", "/removal"),
      removeMember: (orgId, userId, via) =>
        request(`${org(orgId)}/members/${enc(userId)}`, { method: "DELETE", query: via ? { via } : {} }),
      passwordLink: (orgId, userId) =>
        request(`${org(orgId)}/members/${enc(userId)}/password-link`, {
          method: "POST",
          json: {},
        }),
      invitations: getField("invitations", "/invitations"),
      invite: send("/invitations"),
      revokeInvitation: deleteItem("/invitations/"),
      settings: get("/settings"),
      updateSettings: send("/settings", "PATCH"),
      setApprovalsLevel: send("/approvals-level", "PUT"),
      setBusyMessageMode: send("/busy-message-mode", "PUT"),
      instinct: get("/instinct"),
      setInstinct: send("/instinct", "PUT"),
      xReplies: get("/x-replies"),
      setUpXReplies: (orgId) => request(`${org(orgId)}/x-replies`, { method: "POST" }),
      turnOffXReplies: remove("/x-replies"),
      commonInstructions: get("/common-instructions"),
      setCommonInstructions: (orgId, instructions) =>
        request(`${org(orgId)}/common-instructions`, { method: "PUT", json: { instructions } }),
      memoryReview: get("/memory-review"),
      setMemoryReview: send("/memory-review", "PUT"),
      channelLead: get("/channel-lead"),
      setChannelLead: (orgId, mode) => request(`${org(orgId)}/channel-lead`, { method: "PUT", json: { mode } }),
      overview: get("/overview"),
      allInvitations: getField("invitations", "/invitations/all"),
      inviteMany: (orgId, input) => field("results", `${org(orgId)}/invitations/batch`, { json: input }),
      resendInvitation: postItem("/invitations/", "/resend"),
      updateInvitation: sendItem("/invitations/", "", "PATCH"),
      usageReport: (orgId, since) => request(`${org(orgId)}/usage/report`, { query: { since } }),
      planUsage: get("/usage/plans"),
      workResults: get("/usage/results"),
      setReturnRates: send("/usage/results", "PUT"),
      usageCaps: get("/usage/caps"),
      usageConversation: (orgId, channelId, threadId) =>
        request(`${org(orgId)}/usage/conversation`, {
          query: { channelId, threadId: threadId || undefined },
        }),
      usageBots: (orgId, channelId) => request(`${org(orgId)}/usage/bots`, { query: { channelId } }),
      usageSections: get("/usage/sections"),
      usageSidebar: (orgId, sections) =>
        request(`${org(orgId)}/usage/sidebar`, {
          method: "POST",
          json: { sections },
        }),
      setUsageCaps: send("/usage/caps", "PUT"),
      usageRuns: (orgId, query) => request(`${org(orgId)}/usage/runs`, { query: { ...query } }),
      usageRun: getItem("/usage/runs/"),
      peopleUsage: (orgId, period = {}) => request(`${org(orgId)}/usage/people`, { query: period }),
      personUsage: (orgId, userId, period = {}) =>
        request(`${org(orgId)}/usage/people/${enc(userId)}`, { query: period }),
      personLimits: get("/usage/limits"),
      setPersonLimits: send("/usage/limits", "PUT"),
      requestMoreUsage: post("/usage/limits/request"),
      raisePersonLimit: (orgId, userId, limitUsd) =>
        request(`${org(orgId)}/usage/people/${enc(userId)}/raise`, { json: { limitUsd } }),
      refuseMoreUsage: postItem("/usage/people/", "/refuse"),
      teamWeek: (orgId) => request(`${org(orgId)}/team-week`).then(lodiPrefsOf),
      setTeamWeek: (orgId, patch) =>
        request(`${org(orgId)}/team-week`, { method: "PUT", json: patch }).then(lodiPrefsOf),
      actOnTeamWeek: sendItem("/team-week/"),
      audit: (orgId, query = {}) =>
        request(`${org(orgId)}/audit`, {
          query: {
            ...auditFilters(query),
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
      governance: get("/governance"),
      updateGuardrailPolicies: send("/governance/policies", "PUT"),
      setWorkspacePause: send("/governance/pause", "PUT"),
      setAgentPause: sendItem("/governance/agents/", "/pause", "PUT"),
      orgApprovalRules: get("/governance/approval-rules"),
      removeOrgApprovalRule: deleteItem("/governance/approval-rules/"),
      testDlp: send("/governance/dlp/test"),
      dataFoundation: get("/governance/data-foundation"),
      dataCatalog: get("/governance/data-catalog"),
      setDataCatalogEntry: (orgId, kind, sourceId, patch) =>
        request(`${org(orgId)}/governance/data-catalog/${enc(kind)}/${enc(sourceId)}`, {
          method: "PUT",
          json: patch,
        }),
    }),
    agents: () => ({
      planUsage: getItem("/agents/", "/usage"),
      usageCaps: getItem("/agents/", "/usage/caps"),
      setUsageCaps: sendItem("/agents/", "/usage/caps", "PUT"),
      team: get("/team"),
      setLines: (orgId, changes) => request(`${org(orgId)}/agent-lines`, { method: "PUT", json: { changes } }),
      proposeChannelMove: send("/team/channel-move"),
      create: send("/agents"),
      setAgentPhoto: (orgId, agentId, body) =>
        files.upload<{ photo: string }>(
          `/api/app/organizations/${enc(orgId)}/agents/${enc(agentId)}/photo`,
          body,
          "PUT",
        ),
      removeAgentPhoto: (orgId, agentId) =>
        request(`/api/app/organizations/${enc(orgId)}/agents/${enc(agentId)}/photo`, { method: "DELETE" }),
      pictures: getItem("/agents/", "/pictures"),
      drawPortrait: sendItem("/agents/", "/pictures/portrait"),
      choosePortrait: (orgId, agentId, pictureId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/pictures/${enc(pictureId)}/use`, {
          json: {},
        }),
      animatePhoto: sendItem("/agents/", "/pictures/moods"),
      clearPhotoMoods: deleteItem("/agents/", "/pictures/moods"),
      setMoodFile: (orgId, agentId, mood, body) =>
        files.upload<Api.AgentPicture>(
          `/api/app/organizations/${enc(orgId)}/agents/${enc(agentId)}/pictures/moods/${enc(mood)}`,
          body,
          "PUT",
        ),
      proposal: getItem("/agent-proposals/"),
      denyProposal: postItem("/agent-proposals/", "/deny"),
      createProposed: (orgId, messageId, options) =>
        request(`${org(orgId)}/agent-proposals/${enc(messageId)}/create`, {
          json: { ...(options?.test ? { test: true } : {}), ...(options?.edits ? { edits: options.edits } : {}) },
        }),
      askProposal: postItem("/agent-proposals/", "/ask"),
      createTeam: postItem("/team-proposals/", "/create"),
      denyTeam: postItem("/team-proposals/", "/deny"),
      undoTeam: postItem("/team-proposals/", "/undo"),
      adjustTeamAgent: (orgId, messageId, handle, patch) =>
        request(`${org(orgId)}/team-proposals/${enc(messageId)}/agents/${enc(handle)}`, {
          method: "PATCH",
          json: patch,
        }),
      teamTemplates: async (orgId, locale, withDoug) =>
        (
          await request<{ templates: Api.TeamTemplate[]; doug?: Api.DougTeamTemplate }>(
            `${org(orgId)}/team-templates`,
            {
              ...(locale || withDoug
                ? { query: { ...(locale ? { locale } : {}), ...(withDoug ? { with: "doug" } : {}) } }
                : {}),
            },
          )
        ).templates,
      dougTemplate: async (orgId, locale) => {
        const { doug, dougUnavailable } = await request<{
          templates: Api.TeamTemplate[];
          doug?: Api.DougTeamTemplate;
          dougUnavailable?: Api.DougTeamUnavailable;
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
      proposalRoutine: postItem("/agent-proposals/", "/routine"),
      update: sendItem("/agents/", "", "PATCH"),
      confirmSetup: (orgId, agentId, step) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/setup/${enc(step)}`, { json: {} }),
      closeSetup: deleteItem("/agents/", "/setup"),
      archive: deleteItem("/agents/"),
      unarchive: postItem("/agents/", "/unarchive"),
      purge: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}`, { method: "DELETE", query: { purge: "true" } }),
      addCredential: send("/credentials"),
      endpointModels: send("/credentials/endpoint-models"),
      setEndpointModels: (orgId, id, models) =>
        request(`${org(orgId)}/credentials/${enc(id)}/models`, {
          method: "PUT",
          json: { models },
        }),
      rotateCredential: sendItem("/credentials/", "/rotate"),
      removeCredential: (orgId, id, purge, release) =>
        request(`${org(orgId)}/credentials/${enc(id)}`, {
          method: "DELETE",
          query: { purge: purge ? "true" : undefined, release: release ? "true" : undefined },
        }),
      makeDefaultCredential: postItem("/credentials/", "/make-default"),
      removeCredentialCopies: postItem("/credentials/", "/remove-copies"),
      checkCredential: postItem("/credentials/", "/check"),
      platformKeyAvailable: getField("available", "/credentials/platform"),
      usageQueue: getItem("/agents/", "/usage-queue"),
      cancelUsageQueue: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/usage-queue/cancel`, {
          method: "POST",
        }),
      ronda: getItem("/agents/", "/ronda"),
      sectorPills: getItemField("pills", "/agents/", "/sector-pills"),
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
      setBrain: sendItem("/agents/", "/brain", "PUT"),
      aiCockpit: get("/ai-cockpit"),
      batchAiCockpit: send("/ai-cockpit/batch"),
      simulateAiCockpit: send("/ai-cockpit/simulate"),
      brainMachines: getField("machines", "/brain-machines"),
      applySetup: async (orgId, input) => {
        const results: Api.AgentSetupResult[] = [];
        for (let i = 0; i < input.agentIds.length; i += SETUP_AGENTS_PER_CALL) {
          const agentIds = input.agentIds.slice(i, i + SETUP_AGENTS_PER_CALL);
          const page = await request<{ results: Api.AgentSetupResult[] }>(`${org(orgId)}/agent-setup`, {
            json: { ...input, agentIds },
          });
          results.push(...page.results);
        }
        return results;
      },
      newAgentSetup: getField("setup", "/agent-setup"),
      runs: (orgId, filter = {}) => field("runs", `${org(orgId)}/runs`, { query: filter }),
      run: getItem("/runs/"),
      cancelRun: (orgId, runId, reason, chain) =>
        request(`${org(orgId)}/runs/${enc(runId)}/cancel`, {
          json: { ...(reason ? { reason } : {}), ...(chain ? { chain } : {}) },
        }),
      stopReason: (orgId, runId, reason) =>
        request(`${org(orgId)}/runs/${enc(runId)}/stop-reason`, { json: { reason } }),
      continueRun: postItem("/runs/", "/continue"),
      retryRun: (orgId, runId, choice) => request(`${org(orgId)}/runs/${enc(runId)}/retry`, { json: choice ?? {} }),
      consultations: async (orgId, channelId) =>
        (
          (await nullOn(404, () =>
            request<{ consultations: Api.RunConsultation[] }>(`${org(orgId)}/channels/${enc(channelId)}/consultations`),
          )) ?? { consultations: [] }
        ).consultations,
      consultation: (orgId, channelId, consultationId) =>
        nullOn(404, () =>
          request<Api.ConsultationConversation>(
            `${org(orgId)}/channels/${enc(channelId)}/consultations/${enc(consultationId)}`,
          ),
        ),
    }),
    chat: () => ({
      createChannel: send("/channels"),
      createCategory: send("/channel-categories"),
      renameCategory: (orgId, categoryId, name) =>
        request(`${org(orgId)}/channel-categories/${enc(categoryId)}`, {
          method: "PATCH",
          json: { name },
        }),
      deleteCategory: deleteItem("/channel-categories/"),
      placeCategory: (orgId, categoryId, beforeCategoryId) =>
        request(`${org(orgId)}/channel-categories/${enc(categoryId)}/place`, {
          method: "PUT",
          json: { beforeCategoryId },
        }),
      place: sendItem("/channels/", "/place", "PUT"),
      join: postItem("/channels/", "/join"),
      leave: postItem("/channels/", "/leave"),
      card: getItem("/channels/", "/card"),
      messageCard: getItem("/messages/", "/card"),
      idRef: getItem("/refs/"),
      update: sendItem("/channels/", "", "PATCH"),
      setIcon: sendItem("/channels/", "/icon", "PUT"),
      removeIcon: deleteItem("/channels/", "/icon"),
      reactions: getItemField("reactions", "/messages/", "/reactions"),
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
      keepCorrection: sendItem("/messages/", "/standing-correction"),
      answerNow: postItem("/messages/", "/answer-now"),
      setComment: (orgId, messageId, state) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/comment`, { method: "PUT", json: { state } }),
      followUps: async (orgId, channelId) =>
        (
          (await nullOn(404, () =>
            request<{ followUps: Api.PendingReturn[] }>(`${org(orgId)}/channels/${enc(channelId)}/follow-ups`),
          )) ?? { followUps: [] }
        ).followUps,
      cancelFollowUp: postItem("/messages/", "/cancel-follow-up"),
      answerGitHub: postItem("/messages/", "/github-answer"),
      archive: deleteItem("/channels/"),
      unarchive: postItem("/channels/", "/unarchive"),
      archived: getField("channels", "/archived-channels"),
      deleteChannel: (orgId, channelId, name) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/delete`, { json: { name } }),
      addMember: sendItem("/channels/", "/members"),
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
      permissions: getItemField("overrides", "/channels/", "/permissions"),
      setPermission: async (orgId, channelId, override) =>
        (await request<Api.ChannelOverride | undefined>(`${org(orgId)}/channels/${enc(channelId)}/permissions`, {
          method: "PUT",
          json: override,
        })) ?? null,
    }),
    threads: () => ({
      context: getItemField<Api.Message[]>("messages", "/threads/", "/context"),
      create: send("/threads"),
      update: sendItem("/threads/", "", "PATCH"),
      remove: deleteItem("/threads/"),
      act: (orgId, threadId, action) => request(`${org(orgId)}/threads/${enc(threadId)}/${action}`, { json: {} }),
    }),
    notifications: () => ({
      readAll: (orgId, filter) => request(`${org(orgId)}/notifications/read-all`, { json: filter ? { filter } : {} }),
      doneAll: (orgId, filter) => request(`${org(orgId)}/notifications/done-all`, { json: filter ? { filter } : {} }),
      prefs: get("/notification-prefs"),
      setPref: (orgId, category, on) =>
        request(`${org(orgId)}/notification-prefs`, { method: "PUT", json: { category, on } }),
      askAdmins: send("/admin-asks"),
    }),
    actions: () => ({
      undo: postItem("/actions/", "/undo"),
      redo: postItem("/actions/", "/redo"),
      undoMessage: postItem("/messages/", "/actions/undo"),
    }),
    actionCards: () => ({
      get: getItem("/action-cards/"),
      decide: (orgId, messageId, decision, knows) =>
        request(`${org(orgId)}/action-cards/${enc(messageId)}/${decision}`, {
          json: knows ? { knows } : {},
        }),
    }),
    agentForYou: () => ({
      get: (orgId, agentId, limit) => request(`${org(orgId)}/agents/${enc(agentId)}/for-you`, { query: { limit } }),
    }),
    pins: () => ({
      list: getItemField("pins", "/channels/", "/pins"),
      pin: (orgId, channelId, messageId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/pins/${enc(messageId)}`, { json: {} }),
      unpin: (orgId, channelId, messageId) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/pins/${enc(messageId)}`, { method: "DELETE" }),
    }),
    safety: () => ({
      report: (orgId, { channelId, messageId, reason, note }) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/messages/${enc(messageId)}/report`, {
          json: { reason, ...(note ? { note } : {}) },
        }),
      blocks: getField("blocks", "/blocks"),
      block: (orgId, userId) => request(`${org(orgId)}/blocks/${enc(userId)}`, { method: "PUT", json: {} }),
      unblock: deleteItem("/blocks/"),
    }),
    threadFollows: () => ({
      follow: (orgId, threadId) =>
        request(`${org(orgId)}/threads/${enc(threadId)}/follow`, { method: "PUT", json: {} }),
      unfollow: deleteItem("/threads/", "/follow"),
    }),
    reads: () => ({
      mute: (orgId, channelId, muted) =>
        request(
          `${org(orgId)}/channels/${enc(channelId)}/mute`,
          muted ? { method: "PUT", json: {} } : { method: "DELETE" },
        ),
      markThreadRead: postItem("/threads/", "/read"),
      markChannelThreadsRead: sendItem("/channels/", "/threads/read"),
      unreadThreads: async (orgId) => unreadThreadsOf(await request<UnreadThreads>(`${org(orgId)}/unread-threads`)),
      unreadTasks: getField("tasks", "/unread-tasks"),
      unreadFiles: getField("files", "/unread-files"),
    }),
    working: () => ({
      list: getField("runs", "/active-runs"),
      taskManager: (orgId, since, doneToday) =>
        request(`${org(orgId)}/task-manager`, {
          query: { since: since || undefined, doneToday: doneToday ? "true" : undefined },
        }),
      taskSteps: getItem("/task-manager/", "/steps"),
      continueTasks: (orgId, runIds) => request(`${org(orgId)}/task-manager/continue`, { json: { runIds } }),
    }),
    mail: () => ({
      providers: get("/mail/providers"),
      accounts: (orgId, options) => field("accounts", `${org(orgId)}/mail/accounts${othersQuery(options)}`),
      connectImap: (orgId, input) => field("account", `${org(orgId)}/mail/accounts/imap`, { json: input }),
      connectComposio: send("/mail/accounts/composio"),
      startGoogle: (orgId, input = {}) => request(`${org(orgId)}/mail/accounts/google`, { json: input }),
      migrateGoogle: (orgId, accountId, connectionId) =>
        field("account", `${org(orgId)}/mail/accounts/${enc(accountId)}/migrate-google`, {
          json: { connectionId },
        }),
      update: (orgId, accountId, input) =>
        field("account", `${org(orgId)}/mail/accounts/${enc(accountId)}`, {
          method: "PATCH",
          json: input,
        }),
      disconnect: deleteItem("/mail/accounts/"),
      suggestedAddresses: getItemField("addresses", "/mail/accounts/", "/suggested-addresses"),
      folders: getItemField("folders", "/mail/accounts/", "/folders"),
      agent: getItemField("mailboxes", "/agents/", "/mail"),
      setAgent: (orgId, agentId, accountId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mail/${enc(accountId)}`, {
          method: "PUT",
          json: input,
        }),
      inbox: getItem("/agents/", "/mailbox"),
      createInbox: (orgId, agentId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mailbox`, { method: "POST", json: input }),
      restoreInboxRoutine: (orgId, agentId, routine) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mailbox/routine`, {
          method: "POST",
          json: routine ? { routine } : {},
        }),
      removeInbox: deleteItem("/agents/", "/mailbox"),
      inboxMessages: async (orgId, agentId, query) => {
        const params = new URLSearchParams();
        if (query?.folder) params.set("folder", query.folder);
        if (query?.q) params.set("q", query.q);
        const qs = params.size ? `?${params.toString()}` : "";
        return (
          await request<{ messages: Api.AgentInboxItem[] }>(
            `${org(orgId)}/agents/${enc(agentId)}/mailbox/messages${qs}`,
          )
        ).messages;
      },
      inboxMessage: (orgId, agentId, messageId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mailbox/messages/${enc(messageId)}`),
    }),
    databases: () => ({
      list: getField("connections", "/databases"),
      connect: (orgId, input) => field("connection", `${org(orgId)}/databases`, { json: input }),
      update: (orgId, connectionId, input) =>
        field("connection", `${org(orgId)}/databases/${enc(connectionId)}`, {
          method: "PATCH",
          json: input,
        }),
      disconnect: deleteItem("/databases/"),
      tables: (orgId, connectionId, database) =>
        field(
          "tables",
          `${org(orgId)}/databases/${enc(connectionId)}/tables${database ? `?database=${enc(database)}` : ""}`,
        ),
      serverDatabases: (orgId, connectionId, refresh) =>
        field("databases", `${org(orgId)}/databases/${enc(connectionId)}/databases${refresh ? "?refresh=1" : ""}`),
      agent: getItemField("databases", "/agents/", "/databases"),
      setAgent: (orgId, agentId, connectionId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/databases/${enc(connectionId)}`, {
          method: "PUT",
          json: input,
        }),
    }),
    browser: () => ({
      settings: getItem("/agents/", "/browser"),
      setDomains: (orgId, agentId, allowedDomains) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser`, {
          method: "PUT",
          json: { allowedDomains },
        }),
      agentHandoff: (orgId, agentId, screen = "browser", seat) =>
        field("handoff", `${org(orgId)}/agents/${enc(agentId)}/${screen}/handoff`, {
          query: seat ? { seat } : {},
        }),
      agentControl: (orgId, agentId, screen = "browser", seat) =>
        field("canControl", `${org(orgId)}/agents/${enc(agentId)}/${screen}/control`, {
          query: seat ? { seat } : {},
        }),
      handoff: getItem("/browser/handoffs/"),
      takeControl: postItem("/browser/handoffs/", "/control"),
      done: (orgId, handoffId, note) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/done`, {
          json: note ? { note } : {},
        }),
      failed: (orgId, handoffId, note) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/failed`, {
          json: note ? { note } : {},
        }),
      cancel: postItem("/browser/handoffs/", "/cancel"),
      takeover: (orgId, agentId, runId, screen = "browser", seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/${screen}/takeover`, {
          json: { ...(runId ? { runId } : {}), ...(seat ? { seat } : {}) },
        }),
      open: (orgId, agentId, to) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/open`, { json: pageBody(to) }),
      stop: (orgId, agentId, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/stop`, { json: {}, query: seat ? { seat } : {} }),
      restart: postItem("/agents/", "/browser/restart"),
      inspect: (orgId, agentId, point, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/inspect`, {
          json: point,
          query: seat ? { seat } : {},
        }),
    }),
    browserProfiles: () => ({
      list: (orgId, machineId) =>
        field("profiles", `${org(orgId)}/browser-profiles`, {
          query: machineId ? { machineId } : {},
        }),
      create: send("/browser-profiles"),
      update: sendItem("/browser-profiles/", "", "PATCH"),
      remove: deleteItem("/browser-profiles/"),
      takeover: postItem("/browser-profiles/", "/takeover"),
      handback: postItem("/browser-profiles/", "/handback"),
      open: (orgId, profileId, to) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/open`, { json: pageBody(to) }),
      setDefault: (orgId, agentId, profileId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser-profile`, { method: "PUT", json: { profileId } }),
      request: postItem("/agents/", "/browser-profile/request"),
    }),
    desktop: () => ({
      status: (orgId, agentId, seat, peek) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/desktop`, {
          query: { ...(seat ? { seat } : {}), ...(peek ? { peek: "1" } : {}) },
        }),
      picture: (orgId, agentId, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/desktop/picture`, {
          query: seat ? { seat } : {},
        }),
      holds: getItem("/agents/", "/holds"),
      stopHold: (orgId, agentId, holdId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/holds/${enc(holdId)}`, { method: "DELETE" }),
    }),
    vault: () => ({
      overview: get("/vault"),
      item: getItem("/vault/items/"),
      create: send("/vault/items"),
      update: sendItem("/vault/items/", "", "PATCH"),
      remove: deleteItem("/vault/items/"),
      importCsv: send("/vault/import"),
      importKeys: send("/vault/keys"),
      move: (orgId, itemId, scope) => request(`${org(orgId)}/vault/items/${enc(itemId)}/move`, { json: { scope } }),
      connect: send("/vault/connections"),
      updateConnection: sendItem("/vault/connections/", "", "PATCH"),
      syncConnection: postItem("/vault/connections/", "/sync"),
      removeConnection: deleteItem("/vault/connections/"),
    }),
    sessions: () => ({
      list: getItem("/channels/", "/sessions"),
      start: postItem("/channels/", "/sessions"),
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
    }),
    phoneCalls: () => ({
      ready: get("/phone-calls/ready"),
      request: send("/phone-calls"),
      get: getItem("/phone-calls/"),
      end: postItem("/phone-calls/", "/end"),
      takeOver: (orgId, callId, input) =>
        request(`${org(orgId)}/phone-calls/${enc(callId)}/takeover`, {
          json: input ?? {},
        }),

      callerId: get("/phone-caller-id"),
      verifyCallerId: (orgId, number) => request(`${org(orgId)}/phone-caller-id/verify`, { json: { number } }),
      setUseCallerId: (enabled) => request("/api/app/account/phone/caller-id", { method: "PUT", json: { enabled } }),
      myNumber: () => request("/api/app/account/phone"),
      saveMyNumber: (number) => request("/api/app/account/phone", { method: "PUT", json: { number } }),
    }),
    meetings: () => ({
      status: get("/meetings/status"),
      updateSettings: send("/meetings/settings", "PUT"),
      list: (orgId, options) => {
        const qs = new URLSearchParams();
        if (options?.channelId) qs.set("channelId", options.channelId);
        if (options?.limit) qs.set("limit", String(options.limit));
        const suffix = qs.toString() ? `?${qs}` : "";
        return request(`${org(orgId)}/meetings${suffix}`);
      },
      join: send("/meetings/join"),
      capture: send("/meetings/capture"),
      capturePiece: sendItem("/meetings/", "/capture"),
      get: (orgId, sessionId, limit) =>
        request(`${org(orgId)}/meetings/${enc(sessionId)}${limit ? `?limit=${limit}` : ""}`),
      leave: postItem("/meetings/", "/leave"),
      speak: sendItem("/meetings/", "/speak"),
      silence: postItem("/meetings/", "/silence"),
      share: sendItem("/meetings/", "/share"),
      stopShare: deleteItem("/meetings/", "/share"),
      upcoming: (orgId, options) =>
        request(`${org(orgId)}/meetings/upcoming${options?.days ? `?days=${options.days}` : ""}`),
      syncUpcoming: (orgId, options) =>
        request(`${org(orgId)}/meetings/upcoming/sync`, { json: options?.days ? { days: options.days } : {} }),
      schedule: send("/meetings/schedule"),
      updateUpcoming: sendItem("/meetings/upcoming/", "", "PATCH"),
      cancelUpcoming: deleteItem("/meetings/upcoming/"),
      setAutoJoin: (orgId, eventId, override) =>
        request(`${org(orgId)}/meetings/upcoming/${enc(eventId)}/auto-join`, { method: "PUT", json: { override } }),
      joinUpcoming: postItem("/meetings/upcoming/", "/join"),
      hubRules: get("/meetings/hub-rules"),
      updateHubRules: send("/meetings/hub-rules", "PUT"),
      library: (orgId, options) => {
        const qs = new URLSearchParams();
        if (options?.q) qs.set("q", options.q);
        if (options?.platform) qs.set("platform", options.platform);
        if (options?.limit) qs.set("limit", String(options.limit));
        const suffix = qs.toString() ? `?${qs}` : "";
        return request(`${org(orgId)}/meetings/library${suffix}`);
      },
      summarize: (orgId, sessionId, templateId) =>
        request(`${org(orgId)}/meetings/${enc(sessionId)}/summary`, { json: templateId ? { templateId } : {} }),
      sendToProject: (orgId, sessionId, itemId, options) =>
        request(`${org(orgId)}/meetings/${enc(sessionId)}/action-items/${enc(itemId)}/send-to-project`, {
          json: options?.projectId !== undefined ? { projectId: options.projectId } : {},
        }),
      followUp: sendItem("/meetings/", "/follow-up"),
      progress: getItem("/meetings/", "/progress"),
      briefing: (orgId, eventId, options) =>
        request(`${org(orgId)}/meetings/upcoming/${enc(eventId)}/briefing${options?.refresh ? "?refresh=true" : ""}`),
      search: (orgId, options) => {
        const qs = new URLSearchParams({ q: options.q });
        if (options.platform) qs.set("platform", options.platform);
        if (options.speaker) qs.set("speaker", options.speaker);
        if (options.days) qs.set("days", String(options.days));
        if (options.limit) qs.set("limit", String(options.limit));
        return request(`${org(orgId)}/meetings/search?${qs}`);
      },
      ask: send("/meetings/ask"),
      insights: (orgId, options) =>
        request(`${org(orgId)}/meetings/insights${options?.range ? `?range=${options.range}` : ""}`),
    }),
    studio: () => ({
      list: get("/video-studio"),
      get: getItem("/video-studio/"),
      create: send("/video-studio"),
      act: (orgId, id, revision, action) =>
        request(item(orgId, "/video-studio/", id, ""), { json: { revision, action } }),
    }),
    videoReviews: () => ({
      list: get("/video-reviews"),
      get: getItem("/video-reviews/"),

      addNote: sendItem("/video-reviews/", "/notes"),
      addVoiceNote: (orgId, reviewId, input) => {
        // `append`, never `set`: React Native's FormData has only `append`, and the phone records notes too.
        const form = new FormData();
        form.append("file", input.file, input.fileName);
        form.append("version", String(input.version));
        form.append("atMs", input.atMs === null ? "" : String(Math.round(input.atMs)));
        if (input.endMs != null) form.append("endMs", String(Math.round(input.endMs)));
        if (input.page != null) form.append("page", String(input.page));
        if (input.kind) form.append("kind", input.kind);
        if (input.x != null && input.y != null) {
          form.append("x", String(input.x));
          form.append("y", String(input.y));
          if (input.areaWidth != null && input.areaHeight != null) {
            form.append("areaWidth", String(input.areaWidth));
            form.append("areaHeight", String(input.areaHeight));
          }
        }
        if (input.attachments?.length) form.append("attachments", JSON.stringify(input.attachments));
        if (input.language) form.append("language", input.language);
        return files.upload<VideoReviewNote>(`${org(orgId)}/video-reviews/${enc(reviewId)}/notes/voice`, form);
      },
      deleteNote: (orgId, reviewId, noteId) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/notes/${enc(noteId)}`, { method: "DELETE" }),
      dismiss: sendItem("/video-reviews/", "/dismissal"),
      updateScenes: (orgId, reviewId, { version, ...input }) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/scenes`, {
          method: "PUT",
          json: input,
        }),
      decide: sendItem("/video-reviews/", "/decision"),

      source: async (orgId, reviewId, version) =>
        (await files.blob(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/source`)).text(),
      saveDesign: sendItem("/video-reviews/", "/design"),
      taskVideo: getItem("/issues/", "/video-delivery"),
      sendTaskVideo: sendItem("/issues/", "/video-delivery"),
      sendWork: send("/video-reviews"),
      setPost: sendItem("/video-reviews/", "/post", "PATCH"),
      sendToClient: postItem("/video-reviews/", "/send"),
      whatsappTargets: get("/review-whatsapp"),
      setWhatsappTarget: sendItem("/review-whatsapp/", "", "PUT"),
      retryFinal: postItem("/video-reviews/", "/final/retry"),
      timeline: (orgId, reviewId, version) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/timeline`),
      updateTimeline: (orgId, reviewId, version, timeline) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/timeline`, {
          method: "PUT",
          json: { timeline },
        }),
      templates: get("/video-templates"),
    }),
    whatsapp: () => ({
      overview: get("/whatsapp"),
      connect: (orgId, label) => request(`${org(orgId)}/whatsapp/accounts`, { json: { label } }),
      reconnect: postItem("/whatsapp/accounts/", "/reconnect"),
      update: sendItem("/whatsapp/accounts/", "", "PATCH"),
      remove: deleteItem("/whatsapp/accounts/"),
      chats: (orgId, accountId, before, options) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats`, {
          query: {
            before: before || undefined,
            q: options?.q?.trim() || undefined,
            filter: options?.filter && options.filter !== "all" ? options.filter : undefined,
          },
        }),
      messages: (orgId, accountId, chatId, before) =>
        request(
          `${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/messages${before ? `?before=${enc(before)}` : ""}`,
        ),
      send: sendItem("/whatsapp/accounts/", "/messages"),
      read: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/read`, {
          json: {},
        }),
      typing: (orgId, accountId, chatId, typing, recording) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/typing`, {
          json: recording ? { typing, recording } : { typing },
        }),
      sendFile: (orgId, accountId, input, upload) => {
        // The fields first: the server reads them before the file, which goes to its disk as it arrives.
        const form = new FormData();
        form.append("chatId", input.chatId);
        if (input.caption) form.append("caption", input.caption);
        if (input.voice) form.append("voice", "true");
        if (input.asDocument) form.append("as", "document");
        if (input.replyToId) form.append("replyToId", input.replyToId);
        if (input.mentions?.length) form.append("mentions", JSON.stringify(input.mentions));
        form.append("file", input.file, input.fileName);
        return files.upload<WhatsAppFileSent>(
          `${org(orgId)}/whatsapp/accounts/${enc(accountId)}/files`,
          form,
          "POST",
          upload ?? {},
        );
      },
      react: (orgId, accountId, messageId, emoji) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/reaction`, {
          json: { emoji },
        }),
      deleteMessage: (orgId, accountId, messageId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}`, {
          method: "DELETE",
        }),
      forward: (orgId, accountId, messageId, chatIds) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/forward`, {
          json: { chatIds },
        }),
      stickers: getItem("/whatsapp/accounts/", "/stickers"),
      sendSticker: sendItem("/whatsapp/accounts/", "/stickers"),
      olderHistory: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/history`, {
          json: {},
        }),
      chatAgent: (orgId, accountId, chatId, on, pauseMinutes) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/agent`, {
          json: pauseMinutes === undefined ? { on } : { on, pauseMinutes },
        }),
      chatContact: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/contact`, {
          method: "PUT",
          json: input,
        }),
      groupConfig: getItem("/whatsapp/chats/", "/group-config"),
      setGroupConfig: sendItem("/whatsapp/chats/", "/group-config", "PUT"),
      groupInfo: getItem("/whatsapp/chats/", "/group-info"),
      shares: getItem("/whatsapp/accounts/", "/shares"),
      shareAccount: (orgId, accountId, targetOrgId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/shares`, {
          json: { targetOrgId },
        }),
      unshareAccount: (orgId, accountId, targetOrgId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/shares/${enc(targetOrgId)}`, {
          method: "DELETE",
        }),
      setGroupWorkspace: (orgId, accountId, chatId, targetOrgId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/workspace`, {
          method: "PUT",
          json: { targetOrgId },
        }),
      linkCode: post("/whatsapp/link-code"),
      clients: get("/whatsapp/clients"),
      voices: get("/whatsapp/voices"),
      brain: getItem("/whatsapp/accounts/", "/brain"),
      setBrain: sendItem("/whatsapp/accounts/", "/brain", "PUT"),
      clearBrain: deleteItem("/whatsapp/accounts/", "/brain"),
      draftInstructions: (orgId, accountId, input) => {
        const form = new FormData();
        if (input.text) form.set("text", input.text);
        if (input.current !== undefined) form.set("current", input.current);
        if (input.audio) {
          form.set("audio", input.audio.file, input.audio.fileName);
          if (input.audio.seconds) form.set("seconds", String(input.audio.seconds));
        }
        return files.upload<WhatsAppInstructionsDraft>(
          `${org(orgId)}/whatsapp/accounts/${enc(accountId)}/instructions/draft`,
          form,
        );
      },
      connectMeta: send("/whatsapp/accounts/meta"),
      funnel: (orgId, accountId, query) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/funnel`, { query }),
      saveFunnelStages: (orgId, accountId, json) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/funnel/stages`, { method: "PUT", json }),
      saveDeal: (orgId, accountId, chatId, json) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/deal`, { method: "PUT", json }),
      chatDetails: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/details`),
      updateChatMeta: (orgId, accountId, chatId, patch) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/meta`, {
          method: "PATCH",
          json: patch,
        }),
      chatMedia: (orgId, accountId, chatId, tab) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/media`, { query: { tab } }),
      createKanbanCard: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/kanban-card`, { json: input }),
      suggestReply: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/suggest`, { json: input }),
      sendSuggestion: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/suggestion/send`, {
          json: input,
        }),
      dismissSuggestion: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/suggestion`, {
          method: "DELETE",
        }),
      generateDossier: (orgId, accountId, chatId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/dossier`, { json: {} }),
      sendPix: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/pix`, { json: input }),
      sendDriveFile: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/drive-file`, { json: input }),
      accountFiles: (orgId, accountId, options) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/files`, {
          query:
            options?.q || options?.limit
              ? { ...(options.q ? { q: options.q } : {}), ...(options.limit ? { limit: String(options.limit) } : {}) }
              : undefined,
        }),
      sendMessageFile: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/message-file`, { json: input }),
      handoff: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/handoff`, { json: input }),
      sendVoiceText: (orgId, accountId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/chats/${enc(chatId)}/voice-text`, { json: input }),
      retryMessage: (orgId, accountId, messageId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/retry`, { json: {} }),
      transcribeMessage: (orgId, accountId, messageId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages/${enc(messageId)}/transcribe`, {
          json: {},
        }),
      simulate: sendItem("/whatsapp/accounts/", "/simulate"),
      quickReplies: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/quick-replies`, {
          query: accountId ? { accountId } : {},
        }),
      createQuickReply: send("/whatsapp/quick-replies"),
      updateQuickReply: sendItem("/whatsapp/quick-replies/", "", "PATCH"),
      deleteQuickReply: deleteItem("/whatsapp/quick-replies/"),
    }),
    gifs: () => ({
      search: (orgId, query) =>
        request(`${org(orgId)}/gifs`, {
          query: {
            q: query.q?.trim() || undefined,
            category: query.category ?? undefined,
            offset: query.offset || undefined,
            limit: query.limit,
            lang: query.lang,
          },
        }),
    }),
    reminders: () => ({
      create: send("/reminders"),
      list: getField("reminders", "/reminders"),
      cancel: deleteItem("/reminders/"),
    }),
    roles: () => ({
      list: get("/roles"),
      create: send("/roles"),
      update: sendItem("/roles/", "", "PATCH"),
      remove: deleteItem("/roles/"),
      reorder: (orgId, ids) => request(`${org(orgId)}/roles/order`, { method: "PUT", json: { ids } }),
      setFor: (orgId, userId, roleIds, via, mailLossSeen) =>
        request(`${org(orgId)}/members/${enc(userId)}/roles`, {
          method: "PUT",
          json: { roleIds, ...(mailLossSeen ? { mailLossSeen } : {}) },
          query: via ? { via } : {},
        }),
      setRow: sendItem("/permissions/", "", "PUT"),
      mailLoss: (orgId, roleId, userIds) =>
        field("mailboxes", `${org(orgId)}/roles/${enc(roleId)}/members/preview`, {
          json: { userIds },
        }),
    }),
    agentGroups: () => ({
      list: getField("groups", "/agent-groups"),
      create: (orgId, input) => field("groups", `${org(orgId)}/agent-groups`, { json: input }),
      update: (orgId, groupId, patch) =>
        field("groups", `${org(orgId)}/agent-groups/${enc(groupId)}`, {
          method: "PATCH",
          json: patch,
        }),
      remove: (orgId, groupId) => field("groups", `${org(orgId)}/agent-groups/${enc(groupId)}`, { method: "DELETE" }),
      move: (orgId, agentId, input) =>
        field("groups", `${org(orgId)}/agents/${enc(agentId)}/group`, {
          method: "PUT",
          json: input,
        }),
    }),
    imports: () => ({
      apply: send("/imports"),
      sources: getField("sources", "/imports"),
      copyFile: (orgId, input) => {
        const form = new FormData();
        form.append("file", input.file, input.name);
        form.append("agentId", input.agentId);
        form.append("path", input.path);
        if (input.note) form.append("note", input.note);
        return files.upload<Api.ImportedFile>(`${org(orgId)}/imports/files`, form);
      },
    }),
    fixedIp: () => ({
      get: get("/fixed-ip"),
      set: (orgId, on, monthlyCredits) =>
        request(`${org(orgId)}/fixed-ip`, on ? { method: "PUT", json: { monthlyCredits } } : { method: "DELETE" }),
    }),
    houseAi: () => ({
      get: get("/house-ai"),
      set: send("/house-ai", "PUT"),
    }),
    liveVoice: () => ({
      get: get("/live-voice"),
      saveKey: (orgId, apiKey) => request(`${org(orgId)}/live-voice`, { method: "PUT", json: { apiKey } }),
      removeKey: remove("/live-voice"),
      startSession: send("/live-voice/sessions"),
      startVoice: send("/live-voice/sessions"),
      setEngine: (orgId, engine) => request(`${org(orgId)}/live-voice/engine`, { method: "PUT", json: { engine } }),
      setMonthlyLimit: (orgId, credits) =>
        request(`${org(orgId)}/live-voice/monthly-limit`, { method: "PUT", json: { credits } }),
      endSession: postItem("/live-voice/sessions/", "/end"),
      channelRoom: getItem("/channels/", "/live-room"),
      joinRoom: (orgId, channelId, agentIds, options) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/live-room`, {
          json: { agentIds, ...options },
        }),
      saveCallNotes: (orgId, notes) => request(`${org(orgId)}/live-voice/notes`, { method: "PUT", json: { notes } }),
      phoneLine: get("/phone-line"),
      savePhoneLine: send("/phone-line", "PUT"),
      removePhoneLine: remove("/phone-line"),
      setPhoneEngine: (orgId, engine) =>
        request(`${org(orgId)}/phone-line/engine`, { method: "PUT", json: { engine } }),
      invite: (orgId, roomId, userIds, language) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/invite`, {
          json: { userIds, language },
        }),
      addAgents: (orgId, roomId, agentIds) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/agents`, { json: { agentIds } }),
      removeAgent: (orgId, roomId, agentId) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/agents/${enc(agentId)}`, {
          method: "DELETE",
        }),
      setRoomScreen: (orgId, roomId, agentId, on) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/screen`, { json: { agentId, on } }),
      clearRoomStage: deleteItem("/live-rooms/", "/stage"),
      setSessionScreen: (orgId, sessionId, on) =>
        request(`${org(orgId)}/live-voice/sessions/${enc(sessionId)}/screen`, { json: { on } }),
      clearSessionStage: deleteItem("/live-voice/sessions/", "/stage"),
      ping: postItem("/live-rooms/", "/ping"),
      leave: postItem("/live-rooms/", "/leave"),
      end: postItem("/live-rooms/", "/end"),
      signal: (orgId, roomId, to, data) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/signal`, { json: { to, data } }),
      lines: (orgId, roomId, lines) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/lines`, { json: { lines } }),
      floor: (orgId, roomId, holder, reason) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/floor`, { json: { holder, reason } }),
      ask: sendItem("/live-rooms/", "/ask"),
      next: (orgId, roomId, ask) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/next`, { json: ask ?? {} }),
    }),
    voice: () => ({
      allowed: get("/voice/allowed"),
      send: (orgId, channelId, input) => {
        const form = new FormData();
        const name = input.blob.type.startsWith("audio/webm") ? "voice.webm" : "voice.m4a";
        form.set("file", input.blob, name);
        for (const [field, value] of voiceFields({ ...input, durationMs: Math.round(input.durationMs) }))
          form.set(field, value);
        return files.upload<{ clipId: string }>(`${org(orgId)}/channels/${enc(channelId)}/voice`, form);
      },
      dictate: (orgId, channelId, input) => {
        const form = new FormData();
        form.set("file", input.blob, input.blob.type.startsWith("audio/webm") ? "voice.webm" : "voice.m4a");
        form.set("durationMs", String(Math.max(1, Math.round(input.durationMs))));
        if (input.language) form.set("language", input.language);
        return files.upload<{ text: string }>(`${org(orgId)}/channels/${enc(channelId)}/voice/dictate`, form);
      },
    }),
    approvals: () => ({
      list: (orgId, filter = {}) => field("approvals", `${org(orgId)}/approvals`, { query: filter }),
      get: getItem("/approvals/"),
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
      cancel: postItem("/approvals/", "/cancel"),
      googleDoc: getItem("/approvals/", "/google-doc"),
      googleDocsAvailable: (orgId) => request<{ available: boolean }>(`${org(orgId)}/google-docs`),
      googleDocByLink: (orgId, documentId, tabId, channelId) =>
        request(
          `${org(orgId)}/google-docs/${enc(documentId)}?channel=${enc(channelId)}${tabId ? `&tab=${enc(tabId)}` : ""}`,
        ),
      googleDocUndoPreview: getItem("/approvals/", "/google-doc/undo"),
      undoGoogleDoc: postItem("/approvals/", "/google-doc/undo"),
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
      decideMany: send("/approvals/decide"),
      rules: getItemField("rules", "/agents/", "/approval-rules"),
      removeRule: (orgId, agentId, ruleId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/approval-rules/${enc(ruleId)}`, { method: "DELETE" }),
      covers: get("/me/approval-cover"),
      setCover: send("/me/approval-cover", "PUT"),
      endCover: deleteItem("/approval-covers/"),
      rightHand: get("/me/right-hand-approvals"),
      setRightHand: send("/me/right-hand-approvals", "PUT"),
      undoRightHand: (orgId, decisionId) =>
        request(`${org(orgId)}/right-hand-decisions/${enc(decisionId)}/undo`, { method: "POST", json: {} }),
    }),
    connectors: () => ({
      catalog: () => request("/api/app/connectors/catalog"),
      list: (orgId, options) => field("connections", `${org(orgId)}/connectors${othersQuery(options)}`),
      connectWithKey: send("/connectors"),
      startOAuth: (orgId, connector, input) =>
        field("authorizeUrl", `${org(orgId)}/connectors/${enc(connector)}/oauth/start`, {
          json: input,
        }),
      composioUsage: get("/usage/composio"),
      completeOAuth: send("/connectors/oauth/complete"),
      rename: (orgId, connectionId, label) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}`, { method: "PATCH", json: { label } }),
      takeOffAgent: (orgId, connectionId, agentId) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}/agents/${enc(agentId)}`, { method: "DELETE" }),
      moveToTeam: (orgId, connectionId) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}`, {
          method: "PATCH",
          json: { personal: false },
        }),
      disconnect: deleteItem("/connectors/"),
    }),
    carry: () => ({
      sources: getField("sources", "/carry"),
      bring: send("/carry"),
      twins: getItem("/agents/", "/twins"),
      joinTwin: (orgId, agentId, otherAgentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/twins`, { json: { agentId: otherAgentId } }),
      leaveTwin: deleteItem("/agents/", "/twins"),
      separateOperation: get("/separate-operation"),
      setSeparateOperation: send("/separate-operation", "PUT"),
    }),
    githubApp: () => ({
      info: get("/github-app"),
      install: (orgId, returnTo) => field("installUrl", `${org(orgId)}/github-app/install`, { json: { returnTo } }),
      complete: send("/github-app/complete"),
      remove: deleteItem("/github-app/installations/"),
      startManifest: (returnTo) => field("startUrl", "/api/app/github-app/manifest", { json: { returnTo } }),
      removeSettings: () => request("/api/app/github-app/settings", { method: "DELETE" }),
      repositories: get("/github/repositories"),
      access: get("/github/access"),
    }),
    search: () => ({
      query: (orgId, input, signal) =>
        field("hits", `${org(orgId)}/search`, {
          signal,
          query: { q: input.q, kinds: input.kinds?.join(","), limit: input.limit, ...filterQuery(input.filters) },
        }),
    }),
    memory: () => ({
      source: (orgId, messageId, id) => request(`${org(orgId)}/messages/${enc(messageId)}/memories/${enc(id)}`),
      suggest: (orgId, messageId, id, json) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/memories/${enc(id)}`, { json }),
      listAll: getField("memories", "/memories"),
      listTeam: getField("memories", "/team-memories"),
      strategies: getField("strategies", "/strategies"),
      makeTeam: postItem("/memories/", "/team"),
      addTeam: async (orgId, content) => {
        await request<unknown>(`${org(orgId)}/context-items`, {
          json: { kind: "preference", content },
        });
      },
      list: (orgId, agentId, filter) =>
        field("memories", `${org(orgId)}/agents/${enc(agentId)}/memories`, {
          query: { about: filter?.about },
        }),
      edit: (orgId, id, text) => request(`${org(orgId)}/memories/${enc(id)}`, { method: "PATCH", json: { text } }),
      setPinned: (orgId, id, pinned) =>
        request(`${org(orgId)}/memories/${enc(id)}`, { method: "PATCH", json: { pinned } }),
      setArchived: (orgId, id, archived) =>
        request(`${org(orgId)}/memories/${enc(id)}`, { method: "PATCH", json: { archived } }),
      setReach: (orgId, id, reach) =>
        request(`${org(orgId)}/memories/${enc(id)}`, { method: "PATCH", json: { reach } }),
      setInclusion: (orgId, id, inclusion) =>
        request(`${org(orgId)}/memories/${enc(id)}`, { method: "PATCH", json: { inclusion } }),
      saveSkillSuggestion: (orgId, agentId, messageId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/skill-suggestions/${enc(messageId)}/save`, { json: {} }),
      dismissSkillSuggestion: (orgId, agentId, messageId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/skill-suggestions/${enc(messageId)}/dismiss`, { json: {} }),
      confirm: (orgId, id) =>
        request(`${org(orgId)}/memories/${enc(id)}`, { method: "PATCH", json: { confirmed: true } }),
      revert: async (orgId, id) => {
        await request<unknown>(`${org(orgId)}/memories/${enc(id)}/revert`, { json: {} });
      },
    }),
    sandbox: () => ({
      settings: get("/sandbox-settings"),
      saveSettings: send("/sandbox-settings", "PUT"),
      computer: getItem("/agents/", "/computer"),
      setTarget: (orgId, agentId, machineId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/computer/target`, {
          method: "PUT",
          json: { machineId },
        }),
      setTargets: (orgId, machineId, agentIds) =>
        request(`${org(orgId)}/agents/computer/target`, {
          method: "PUT",
          json: agentIds ? { machineId, agentIds } : { machineId },
        }),
    }),
    devices: () => ({
      list: get("/devices"),
      updateComputer: sendItem("/devices/computers/", "", "PATCH"),
      removeComputer: deleteItem("/devices/computers/"),
      updatePhone: sendItem("/devices/phones/", "", "PATCH"),
      forgetPhone: deleteItem("/devices/phones/"),
      stopPhone: postItem("/devices/phones/", "/stop"),
      createLink: (orgId, kind) => request(`${org(orgId)}/devices/connect-links`, { json: { kind } }),
      link: getItem("/devices/connect-links/"),
      approveRequest: sendItem("/devices/requests/", "/approve"),
      denyRequest: postItem("/devices/requests/", "/deny"),
      decideAccess: (orgId, requestId, decision) =>
        request(`${org(orgId)}/devices/access-requests/${enc(requestId)}/decide`, { json: { decision } }),
      deviceWait: (orgId, runId, action) =>
        request(`${org(orgId)}/runs/${enc(runId)}/device-wait`, { json: { action } }),
      startWifiPairing: sendItem("/devices/computers/", "/wifi-pairings"),
      wifiPairing: (orgId, machineId, pairingId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings/${enc(pairingId)}`),
      cancelWifiPairing: (orgId, machineId, pairingId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings/${enc(pairingId)}`, {
          method: "DELETE",
        }),
      lookForPhones: postItem("/devices/computers/", "/phone-looks"),
      wifiIphones: getItem("/devices/computers/", "/wifi-iphones"),
      pickIphoneOverWifi: (orgId, machineId, serial) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones/${enc(serial)}`, {
          method: "PUT",
          json: {},
        }),
      startXcodeFix: (orgId, machineId, kind) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`, { json: { kind } }),
      xcodeFix: getItem("/devices/computers/", "/xcode-fix"),
      cancelXcodeFix: deleteItem("/devices/computers/", "/xcode-fix"),
      openXcode: postItem("/devices/computers/", "/xcode-open"),
    }),
    machines: () => ({
      list: getField("machines", "/machines"),
      tabLinkStatus: get("/tab-link"),
      rename: (orgId, machineId, name) =>
        request(`${org(orgId)}/machines/${enc(machineId)}`, {
          method: "PATCH",
          json: { name },
        }),
      remove: deleteItem("/machines/"),
      host: (orgId) => nullOn(404, () => request<Api.HostComputer>(`${org(orgId)}/machines/host`)),
      hostOn: post("/machines/host"),
      computerSetup: get("/computer-setup"),
      device: (userCode) => request(`/api/app/machines/device/${enc(userCode)}`),
      confirmDevice: sendItem("/machines/device/", "/confirm"),
      denyDevice: (userCode) => request(`/api/app/machines/device/${enc(userCode)}/deny`, { json: {} }),
      reduceAccess: async (orgId, machineId, input) => {
        const out = await request<Api.MachineAccess | { access: Api.MachineAccess }>(
          `${org(orgId)}/machines/${enc(machineId)}/access/reduce`,
          { json: input },
        );
        // The new access, bare or wrapped.
        return "access" in out ? out.access : out;
      },
      allowTool: (orgId, machineId, tool) =>
        field("access", `${org(orgId)}/machines/${enc(machineId)}/access/allow`, {
          json: { tool },
        }),
      askTool: async (orgId, machineId, tool) => {
        await request<unknown>(`${org(orgId)}/machines/${enc(machineId)}/access/ask`, { json: { tool } });
      },
      checkClis: async (orgId, machineId) => {
        await request<unknown>(`${org(orgId)}/machines/${enc(machineId)}/clis/check`, { json: {} });
      },
      cliInstall: (orgId, machineId, tool, action) => {
        const path = `${org(orgId)}/machines/${enc(machineId)}/cli-install`;
        if (action === "start") return request<{ install: Api.CliInstall | null }>(path, { json: { tool } });
        return request<{ install: Api.CliInstall | null }>(`${path}?tool=${enc(tool)}`, {
          ...(action === "cancel" ? { method: "DELETE" } : {}),
        });
      },
      askCliInstall: async (orgId, machineId, tool) => {
        await request<unknown>(`${org(orgId)}/machines/${enc(machineId)}/cli-install/ask`, { json: { tool } });
      },
      setPause: (orgId, machineId, input) =>
        field("paused", `${org(orgId)}/machines/${enc(machineId)}/${input === "resume" ? "resume" : "pause"}`, {
          json: input === "resume" ? {} : input,
        }),
      // A self-hosted server has no builds of its own (no `DESKTOP_RELEASES_TOKEN`): the cloud server's, then (DougBot's own site; none yet is `null`).
      desktopLatest: async (target, arch) =>
        (await nullOn(404, () => request<Api.DesktopRelease>("/api/desktop/latest", { query: { target, arch } }))) ??
        (await nullOn(404, () => cloud<Api.DesktopRelease>("/api/desktop/latest", { query: { target, arch } }))),
      outages: get("/machines/outages"),
      accountMachines: (orgId) => field("machines", "/api/app/account/machines", { query: { orgId } }),
      links: getField("links", "/machine-links"),
      link: (orgId, machineId) => field("link", `${org(orgId)}/machine-links`, { json: { machineId } }),
      unlink: deleteItem("/machine-links/"),
      queue: getItem("/machines/", "/queue"),
      moveAgents: sendItem("/machines/", "/move-agents"),
      beginAccountLogin: (orgId, machineId, kind, options = {}) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins`, {
          json: {
            kind,
            ...(options.accountId ? { accountId: options.accountId } : {}),
            ...(options.email ? { email: options.email } : {}),
            ...(options.provider ? { provider: options.provider } : {}),
          },
        }),
      sendAccountCode: (orgId, machineId, loginId, box) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins/${enc(loginId)}/code`, {
          json: { box },
        }),
      accountLogin: (orgId, machineId, loginId) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins/${enc(loginId)}`),
      cancelAccountLogin: (orgId, machineId, loginId) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins/${enc(loginId)}`, {
          method: "DELETE",
        }),
      refreshAccountUsage: post("/ai-accounts/refresh"),
      aiAccounts: get("/ai-accounts"),
      recheckAccount: postItem("/ai-accounts/", "/recheck"),
      takeBackPlan: (orgId, accountId, agentId) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/take-back`, {
          json: agentId ? { agentId } : {},
        }),
      setAccountServes: (orgId, accountId, serves) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/serves`, {
          method: "PUT",
          json: { serves },
        }),
      setStandInOrder: (orgId, accountIds, efforts, models) =>
        request(`${org(orgId)}/ai-accounts/stand-in-order`, {
          method: "PUT",
          json: { accountIds, ...(efforts ? { efforts } : {}), ...(models ? { models } : {}) },
        }),
      setAccountPolicy: sendItem("/ai-accounts/", "/policy", "PUT"),
      aiLimits: get("/ai-limits"),
      chooseBackup: (orgId, accountId, backupId) =>
        request(`${org(orgId)}/ai-limits/${enc(accountId)}/backup`, {
          json: { backupId },
        }),
      renameAccount: (orgId, machineId, accountId, label) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/accounts/${enc(accountId)}`, {
          method: "PATCH",
          json: { label },
        }),
      removeAccount: (orgId, machineId, accountId) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/accounts/${enc(accountId)}`, { method: "DELETE" }),
    }),
    apps: () => ({
      consent: (requestId) => request(`/api/app/authorize/${enc(requestId)}`),
      decide: (requestId, input) => request(`/api/app/authorize/${enc(requestId)}`, { json: input }),
      list: (orgId, all = false) => request(`${org(orgId)}/apps`, { query: all ? { all: "1" } : {} }),
      disconnect: deleteItem("/apps/"),
      createToken: send("/tokens"),
      revokeToken: deleteItem("/tokens/"),
    }),
    integrationApps: () => ({
      list: getField("apps", "/integration-apps"),
      create: send("/integration-apps"),
      update: sendItem("/integration-apps/", "", "PATCH"),
      newToken: postItem("/integration-apps/", "/token"),
      revokeToken: (orgId, appId) =>
        field("app", `${org(orgId)}/integration-apps/${enc(appId)}/token`, {
          method: "DELETE",
        }),
      newWebhookSecret: postItem("/integration-apps/", "/webhook-secret"),
      remove: deleteItem("/integration-apps/"),
    }),
    skills: () => ({
      usage: (orgId) => nullOn(404, () => field("usage", `${org(orgId)}/skill-usage`)),
      list: getField("skills", "/skills"),
      get: getItem("/skills/"),
      create: send("/skills"),
      draftTaught: (orgId, input, signal) => request(`${org(orgId)}/skills/teach/draft`, { json: input, signal }),
      saveTaught: send("/skills/teach"),
      import: (orgId, input, upload) =>
        request(`${org(orgId)}/skills/import`, {
          json: input,
          signal: upload?.signal,
          onUploadProgress: upload?.onProgress,
        }),
      importPicked: (orgId, url, paths, forAgentId, personal) =>
        field("skills", `${org(orgId)}/skills/import`, {
          json: { url, paths, ...(forAgentId ? { forAgentId } : {}), ...(personal ? { personal } : {}) },
        }),
      computer: (orgId, personal) => request(`${org(orgId)}/computer-skills${personal ? "?personal=true" : ""}`),
      importComputer: (orgId, machineId, folders, personal) =>
        field("skills", `${org(orgId)}/computer-skills`, {
          json: { machineId, folders, ...(personal ? { personal } : {}) },
        }),
      update: sendItem("/skills/", "", "PATCH"),
      reimport: postItem("/skills/", "/reimport"),
      remove: deleteItem("/skills/"),
      forAgent: getItemField("skills", "/agents/", "/skills"),
      setForAgent: (orgId, agentId, skills) =>
        field("skills", `${org(orgId)}/agents/${enc(agentId)}/skills`, {
          method: "PUT",
          json: { skills },
        }),
      learned: getItemField("skills", "/agents/", "/learned-skills"),
      revert: postItem("/skills/", "/revert"),
      restore: postItem("/skills/", "/restore"),
      updateFromSource: postItem("/skills/", "/update"),
      approveUpdate: postItem("/skills/", "/update/approve"),
      dismissUpdate: postItem("/skills/", "/update/dismiss"),
      reopenUpdate: postItem("/skills/", "/update/reopen"),
      undoUpdate: postItem("/skills/", "/update/undo"),
      settings: get("/skill-settings"),
      saveSettings: send("/skill-settings", "PUT"),
      draftFromRun: getItem("/runs/", "/skill-draft"),
      saveFromRun: (orgId, runId, input) => request(`${org(orgId)}/runs/${enc(runId)}/skill`, { json: input ?? {} }),
    }),
    access: () => ({
      get: (orgId, agentId, options) => request(`${org(orgId)}/agents/${enc(agentId)}/access${othersQuery(options)}`),
      set: (orgId, agentId, input, options) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/access${othersQuery(options)}`, {
          method: "PUT",
          json: input,
        }),
    }),
    invites: () => ({
      createLink: (orgId, choices) => request(`${org(orgId)}/invite-links`, { json: choices ?? {} }),
      editLink: sendItem("/invite-links/", "", "PATCH"),
      links: getField("links", "/invite-links"),
      turnOff: deleteItem("/invite-links/"),
      renewLink: postItem("/invite-links/", "/renew"),
      sendCode: (token, input, humanCheck) =>
        request(`/api/app/invitations/${enc(token)}/code`, {
          json: input,
          headers: humanCheckHeaders(humanCheck),
        }),
      checkCode: (token, input) => request(`/api/app/invitations/${enc(token)}/code/check`, { json: input }),
      ask: (token, input) => request(`/api/app/invitations/${enc(token)}/requests`, { json: input }),
      requestNew: (token) => request(`/api/app/invitations/${enc(token)}/request-new`, { json: {} }),
      claim: (token, key) =>
        nullOn(404, () =>
          request<Api.JoinClaim>(`/api/app/invitations/${enc(token)}/requests/claim`, { json: { key } }),
        ),
    }),
    joinRequests: () => ({
      list: getField("requests", "/join-requests"),
      approve: (orgId, id, roleIds, start) =>
        request(`${org(orgId)}/join-requests/${enc(id)}/approve`, {
          json: { roleIds: roleIds ?? [], ...start },
        }),
      deny: (orgId, id, reason) =>
        request(`${org(orgId)}/join-requests/${enc(id)}/deny`, { json: reason ? { reason } : {} }),
      suggest: send("/join-requests/suggest"),
      mine: getField("suggestions", "/join-requests/mine"),
      cancel: deleteItem("/join-requests/"),
    }),
    storage: () => ({
      get: get("/storage"),
      test: send("/storage/test"),
      save: send("/storage", "PUT"),
      migrate: post("/storage/migrate"),
      migration: get("/storage/migration"),
    }),
    artifacts: () => ({
      list: async (orgId, filters = {}) =>
        (await request<Api.ArtifactPage>(`${org(orgId)}/artifacts`, { query: artifactQuery(filters) })).artifacts,
      page: (orgId, filters = {}, cursor) =>
        request(`${org(orgId)}/artifacts`, { query: { ...artifactQuery(filters), cursor } }),
      week: (orgId, who, tz) => field("days", `${org(orgId)}/artifacts/week`, { query: { who, tz } }),
      get: (orgId, id, version) => request(`${org(orgId)}/artifacts/${enc(id)}`, { query: { version } }),
      conversation: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/conversation`, { method: "POST" }),
      keep: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/keep`, { method: "POST" }),
      reply: (orgId, id, text, clientId, opening) =>
        request(`${org(orgId)}/artifacts/${enc(id)}/reply`, {
          json: { text, clientId, opening },
        }),
      blockState: (orgId, id, version) => request(`${org(orgId)}/blocks/${enc(id)}/state`, { query: { version } }),
      blockPipelinePlan: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/pipeline/plan`, { json: input ?? {} }),
      blockPipelineApprove: sendItem("/blocks/", "/pipeline/approve"),
      blockPipelineExecute: sendItem("/blocks/", "/pipeline/execute"),
      blockAct: (orgId, id, act) => request(`${org(orgId)}/blocks/${enc(id)}/acts/${enc(act)}`, { method: "POST" }),
      setBlockState: (orgId, id, version, values) =>
        request(`${org(orgId)}/blocks/${enc(id)}/state`, { method: "PUT", json: { version, values } }),
      drawBlock: (orgId, id, version, name, options) =>
        request(`${org(orgId)}/blocks/${enc(id)}/draw`, { json: { version, name, options } }),
      exportPanorama: (orgId, id, version, name) =>
        request(`${org(orgId)}/blocks/${enc(id)}/panorama`, { json: { version, name } }),
      pressBlock: sendItem("/blocks/", "/press"),
      poll: getItem("/polls/"),
      vote: (orgId, id, options) =>
        request(`${org(orgId)}/polls/${enc(id)}/vote`, { method: "PUT", json: { options } }),
      choices: getItem("/choices/"),
      answerChoices: (orgId, id, picks, clientId, others) =>
        request(`${org(orgId)}/choices/${enc(id)}/answer`, {
          json: { picks, clientId, ...(others ? { others } : {}) },
        }),
      versions: getItemField("versions", "/artifacts/", "/versions"),
      download: (orgId, id, version) =>
        request(`${org(orgId)}/artifacts/${enc(id)}/download`, {
          query: { version },
        }),

      upload: (orgId, file, options = {}) => {
        const form = new FormData();
        form.append("file", file, file.name);
        if (options.title) form.append("title", options.title);
        if (options.channelId) form.append("channelId", options.channelId);
        if (options.threadId) form.append("threadId", options.threadId);
        if (options.reviewId) form.append("reviewId", options.reviewId);
        return files.upload<Api.ArtifactDetail>(`${org(orgId)}/artifacts/files`, form, "POST", options);
      },
      uploadBatch: (orgId, list, options = {}) => {
        const form = new FormData();
        for (const file of list) form.append("file", file, file.name);
        if (options.channelId) form.append("channelId", options.channelId);
        if (options.threadId) form.append("threadId", options.threadId);
        if (options.reviewId) form.append("reviewId", options.reviewId);
        return files.upload<{ artifacts: Api.ArtifactDetail[] }>(
          `${org(orgId)}/artifacts/files/batch`,
          form,
          "POST",
          options,
        );
      },
      sameFile: async (orgId, channelId, input) => {
        const res = await request<{ file: { id: string; version: number; title: string } | null }>(
          `${org(orgId)}/channels/${enc(channelId)}/files/same`,
          { json: input },
        );
        return res.file ?? null;
      },
      approvals: getItemField("approvals", "/artifacts/", "/approvals"),
      approve: (orgId, id, version, approved) =>
        field("approvals", `${org(orgId)}/artifacts/${enc(id)}/approvals/${enc(String(version))}`, {
          method: approved ? "PUT" : "DELETE",
          json: {},
        }),
      approvedDeliveries: getItem("/channels/", "/approved-deliveries"),
      uploadVersion: (orgId, id, file, options = {}) => {
        const form = new FormData();
        form.append("file", file, file.name);
        if (options.note) form.append("note", options.note);
        return files.upload<Api.ArtifactDetail>(`${org(orgId)}/artifacts/${enc(id)}/files`, form);
      },
      fileBlob: (orgId, id, version) =>
        files.blob(`${org(orgId)}/artifacts/${enc(id)}/file${version ? `?version=${version}` : ""}`),
      create: send("/artifacts"),
      update: sendItem("/artifacts/", "/versions"),
      setSharing: sendItem("/artifacts/", "/sharing", "PUT"),
      remove: deleteItem("/artifacts/"),
      trash: async (orgId) => {
        // The server answers `{ files }`.
        const res = await request<
          { files?: Api.TrashedArtifact[]; artifacts?: Api.TrashedArtifact[] } | Api.TrashedArtifact[]
        >(`${org(orgId)}/artifacts-trash`);
        return Array.isArray(res) ? res : (res.files ?? res.artifacts ?? []);
      },
      restore: postItem("/artifacts/", "/restore"),
      purge: deleteItem("/artifacts-trash/"),
      folders: get("/drive-folders"),
      createFolder: send("/drive-folders"),
      updateFolder: sendItem("/drive-folders/", "", "PATCH"),
      removeFolder: deleteItem("/drive-folders/"),
      file: (orgId, ids, folderId) => field("artifacts", `${org(orgId)}/drive/file`, { json: { ids, folderId } }),
      keepDraft: deleteItem("/artifacts/", "/draft"),
    }),
    issues: () => ({
      agenda: (orgId, query) => request(`${org(orgId)}/team-agenda`, { query: { from: query.from, days: query.days } }),
      moveInQueue: (orgId, move) =>
        request(`${org(orgId)}/queues/${enc(move.assignee.type)}/${enc(move.assignee.id)}`, {
          method: "PUT",
          json: { taskId: move.taskId, afterId: move.afterId },
        }),
      list: (orgId, filters = {}) =>
        field("issues", `${org(orgId)}/issues`, {
          query: { q: filters.q, projectId: filters.projectId },
        }),
      get: (orgId, number) => request(`${org(orgId)}/issues/by-number/${number}`),
      create: send("/issues"),
      update: (orgId, id, patch) => request(`${org(orgId)}/issues/${enc(id)}`, { method: "PATCH", json: patch }),
      delete: deleteItem("/issues/"),
      share: (orgId, id) => request(`${org(orgId)}/issues/${enc(id)}/share`, { method: "POST" }),
      setAudience: sendItem("/issues/", "/audience", "PUT"),
      setCriterion: (orgId, id, criterionId, done) =>
        request(`${org(orgId)}/issues/${enc(id)}/criteria/${enc(criterionId)}`, {
          method: "PUT",
          json: { done },
        }),
      activity: getItemField("activity", "/issues/", "/activity"),
      consultations: getItemField("consultations", "/issues/", "/consultations"),
      comment: (orgId, id, text, attachmentIds) =>
        request(`${org(orgId)}/issues/${enc(id)}/comments`, {
          json: { text, ...(attachmentIds?.length ? { attachmentIds } : {}) },
        }),
      askAgent: (orgId, id, agentId) => request(`${org(orgId)}/issues/${enc(id)}/ask-agent`, { json: { agentId } }),
      clearStalled: (orgId, issueIds, cleared) =>
        field("issues", `${org(orgId)}/issues/clear-stalled`, { json: { issueIds, cleared } }),
      conversation: (orgId, id) => request(`${org(orgId)}/issues/${enc(id)}/conversation`, { method: "POST" }),
      fromMessage: postItem("/messages/", "/issue"),
      columns: getField("columns", "/issue-columns"),
      addColumn: (orgId, input) => field("columns", `${org(orgId)}/issue-columns`, { json: input }),
      updateColumn: (orgId, columnId, patch) =>
        field("columns", `${org(orgId)}/issue-columns/${enc(columnId)}`, {
          method: "PATCH",
          json: patch,
        }),
      deleteColumn: (orgId, columnId, moveTo) =>
        field("columns", `${org(orgId)}/issue-columns/${enc(columnId)}`, {
          method: "DELETE",
          query: { moveTo },
        }),
      projects: get("/issue-projects"),
      createProject: send("/issue-projects"),
      updateProject: sendItem("/issue-projects/", "", "PATCH"),
      deleteProject: deleteItem("/issue-projects/"),
    }),
    dashboards: () => createDashboardsApi(request),
    kanban: () => createKanbanApi(request, files),
    marketplace: () => createMarketplaceApi(request),
    localApps: () => createLocalAppsApi(request),
    crm: () => createCrmApi(request, files),
    calibration: () => createCalibrationApi(request),
    sendChecks: () => createSendChecksApi(request),
    scrollTests: () => createScrollTestsApi(request),
    cliMcps: () => createCliMcpsApi(request),
    media: () => ({
      overview: get("/media"),
      generations: (orgId, mine) =>
        field("generations", `${org(orgId)}/media/generations`, {
          query: mine ? { mine: "1" } : {},
        }),
      generation: getItemField("generation", "/media/generations/"),
      uploadRef: async (orgId, file) => {
        const form = new FormData();
        form.append("file", file, file instanceof File ? file.name : "ref");
        return files.upload<MediaRef>(`${org(orgId)}/media/refs`, form);
      },
      driveRef: (orgId, artifactId) => request(`${org(orgId)}/media/refs/drive`, { json: { artifactId } }),
      quote: (orgId, input) => field("credits", `${org(orgId)}/media/quote`, { json: input }),
      generate: send("/media/generations"),
      topup: (orgId, pack, returnTo) =>
        request(`${org(orgId)}/media/topups`, {
          json: { pack, ...(returnTo ? { returnTo } : {}) },
        }),
      topupStatus: getItem("/media/topups/"),
    }),
    proactivity: () => ({
      get: (orgId) => request<ProactivityView>(`${org(orgId)}/me/proactivity`),
      update: (orgId, patch) =>
        request<ProactivityView>(`${org(orgId)}/me/proactivity`, { method: "PATCH", json: patch }),
      act: (orgId, input) => request<ProactivityView>(`${org(orgId)}/me/proactivity/actions`, { json: input }),
    }),
    dougCentral: () => ({
      overview: () => request("/api/app/doug-central"),
      activity: () => request("/api/app/doug-central/activity"),
      briefing: () => request("/api/app/doug-central/briefing"),

      route: (text) => request("/api/app/doug-central/route", { json: { text } }),
      dispatch: (input) => field("results", "/api/app/doug-central/dispatch", { json: input }),
      decide: (input) => request("/api/app/doug-central/decisions/decide", { json: input }),
      delegate: (input) =>
        field("results", "/api/app/doug-central/decisions/delegate", {
          json: input,
        }),
      setPrefs: (patch) => request("/api/app/doug-central/prefs", { method: "PUT", json: patch }),
      setColor: (orgId, color) =>
        color
          ? request<{ color: DougColor | null }>(`/api/app/doug-central/colors/${enc(orgId)}`, {
              method: "PUT",
              json: { color },
            })
          : request<{ color: DougColor | null }>(`/api/app/doug-central/colors/${enc(orgId)}`, { method: "DELETE" }),
    }),
    wallet: () => ({
      view: get("/wallet"),
      setService: (orgId, serviceId, on) =>
        request(`${org(orgId)}/wallet/services/${enc(serviceId)}`, { method: "PUT", json: { on } }),
      history: get("/wallet/history"),
    }),
    dev: (): NonNullable<HttpApi["dev"]> => {
      const one = (orgId: string, missionId: string) => `${org(orgId)}/dev/missions/${enc(missionId)}`;
      return {
        changes: (orgId, missionId) => request(`${one(orgId, missionId)}/changes`),
        diff: (orgId, missionId, file) => request(`${one(orgId, missionId)}/diff`, { query: { file } }),
        edit: (orgId, missionId, edit) => request(`${one(orgId, missionId)}/edit`, { json: edit }),
        discard: (orgId, missionId, files) => request(`${one(orgId, missionId)}/discard`, { json: { files } }),
        commit: (orgId, missionId, input) => request(`${one(orgId, missionId)}/commit`, { json: input }),
        projects: (orgId, { agentId, at }) => request(`${org(orgId)}/dev/projects`, { query: { agentId, at } }),
        land: (orgId, missionId) => request(`${one(orgId, missionId)}/land`, { json: {} }),
        pull: (orgId, missionId) => request(`${one(orgId, missionId)}/pull`),
        openPull: (orgId, missionId, input) => request(`${one(orgId, missionId)}/pull`, { json: input }),
        merge: (orgId, missionId, input) => request(`${one(orgId, missionId)}/pull/merge`, { json: input }),
        update: (orgId, missionId, input) => request(`${one(orgId, missionId)}/pull/update`, { json: input }),
        checkLog: (orgId, missionId, checkId) => request(`${one(orgId, missionId)}/checks/${enc(checkId)}/log`),
        rerun: (orgId, missionId, checkId) =>
          request(`${one(orgId, missionId)}/checks/${enc(checkId)}/rerun`, { json: {} }),
        fix: (orgId, missionId, checkId) =>
          request(`${one(orgId, missionId)}/checks/${enc(checkId)}/fix`, { json: {} }),
        issues: (orgId, { agentId, repo, q }) =>
          field("issues", `${org(orgId)}/dev/issues`, {
            query: { agentId, repo, q: q || undefined },
          }),
        computerTools: (orgId, agentId) => request(`${org(orgId)}/dev/computer-tools`, { query: { agentId } }),
        bridge: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge`),
        connectOrca: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge/orca/connect`, { json: {} }),
        activateOrca: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge/orca/activate`, { json: {} }),
        startT3: (orgId, missionId, input) =>
          request(`${one(orgId, missionId)}/bridge/t3/start`, {
            json: input,
          }),
        startOrca: (orgId, missionId, input) =>
          request(`${one(orgId, missionId)}/bridge/orca/start`, {
            json: input,
          }),
        readSession: (orgId, missionId, tool, sessionId, limit) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}`, {
            query: { limit: limit ? String(limit) : undefined },
          }),
        sendSession: (orgId, missionId, tool, sessionId, input) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}/send`, {
            json: input,
          }),
        stopSession: (orgId, missionId, tool, sessionId) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}/stop`, {
            json: {},
          }),
        postSessionSummary: (orgId, missionId, tool, sessionId, note) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}/post`, {
            json: note ? { note } : {},
          }),
      };
    },
    aiGovernance: () => ({
      inventory: get("/ai-governance/inventory"),
      system: getItem("/ai-governance/agents/"),
      questionnaire: get("/ai-governance/questionnaire"),
      assessments: getItem("/ai-governance/agents/", "/assessments"),
      assess: sendItem("/ai-governance/agents/", "/assessments"),
      oversight: (orgId, months) =>
        request(`${org(orgId)}/ai-governance/oversight${months ? `?months=${months}` : ""}`),
      dataFlows: (orgId, months) =>
        request(`${org(orgId)}/ai-governance/data-flows${months ? `?months=${months}` : ""}`),
      reviews: get("/ai-governance/access-reviews"),
      openReview: post("/ai-governance/access-reviews"),
      review: getItem("/ai-governance/access-reviews/"),
      refreshReview: postItem("/ai-governance/access-reviews/", "/refresh"),
      cancelReview: postItem("/ai-governance/access-reviews/", "/cancel"),
      closeReview: postItem("/ai-governance/access-reviews/", "/close"),
      decide: (orgId, itemId, decision) =>
        request(`${org(orgId)}/ai-governance/access-review-items/${enc(itemId)}`, {
          method: "PUT",
          json: { decision },
        }),
      decideBatch: sendItem("/ai-governance/access-reviews/", "/decide-batch"),
      setCadence: (orgId, everyMonths) =>
        request(`${org(orgId)}/ai-governance/access-review-cadence`, {
          method: "PUT",
          json: { everyMonths },
        }),
      incidents: get("/ai-governance/incidents"),
      fileIncident: send("/ai-governance/incidents"),
      updateIncident: sendItem("/ai-governance/incidents/", "", "PATCH"),
    }),
    portal: () => ({
      overview: get("/portal"),
      board: getItem("/portal/clients/"),
      createCard: (orgId, input) => field("card", `${org(orgId)}/portal/cards`, { json: input }),
      updateCard: (orgId, cardId, input) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}`, {
          method: "PATCH",
          json: input,
        }),
      moveCardStage: sendItem("/portal/cards/", "/stage"),
      cardHistory: getItem("/portal/cards/", "/history"),
      deleteCard: deleteItem("/portal/cards/"),
      send: (orgId, input) => field("job", `${org(orgId)}/portal/send`, { json: input }),
      job: getItemField("job", "/portal/jobs/"),
      deleteItem: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}`, { method: "DELETE" }),
      archiveItem: (orgId, client, itemId, reason) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/archive`, {
          json: reason ? { reason } : {},
        }),
      restoreItem: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/restore`, { json: {} }),
      archived: getItem("/portal/clients/", "/archived"),
      editItem: (orgId, client, itemId, edit) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}`, {
          method: "PATCH",
          json: edit,
        }),
      schedule: (orgId, client, itemId, scheduledFor) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/schedule`, {
          json: { scheduledFor },
        }),
      approveForClient: (orgId, client, itemId, note, channel) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/approve`, {
          json: { ...(note ? { note } : {}), ...(channel ? { channel } : {}) },
        }),
      plan: getItem("/portal/clients/", "/plan"),
      mine: get("/portal/mine"),
      pipeline: get("/portal/pipeline"),

      history: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/history`),

      toSchedule: get("/portal/to-schedule"),
      tasks: getField("tasks", "/portal/tasks"),
      createList: (orgId, client, name, kind, week) =>
        field("list", `${org(orgId)}/portal/clients/${enc(client)}/lists`, {
          json: { name, ...(kind ? { kind } : {}), ...(week ? { week } : {}) },
        }),
      orderLists: (orgId, client, ids) =>
        field("lists", `${org(orgId)}/portal/clients/${enc(client)}/lists/order`, {
          method: "PUT",
          json: { ids },
        }),
      renameList: (orgId, listId, name) =>
        field("list", `${org(orgId)}/portal/lists/${enc(listId)}`, {
          method: "PATCH",
          json: { name },
        }),
      setListWeek: (orgId, listId, week) =>
        field("list", `${org(orgId)}/portal/lists/${enc(listId)}`, {
          method: "PATCH",
          json: { week },
        }),
      setListKind: (orgId, listId, kind) =>
        field("list", `${org(orgId)}/portal/lists/${enc(listId)}`, {
          method: "PATCH",
          json: { kind },
        }),
      deleteList: deleteItem("/portal/lists/"),
      labels: getField("labels", "/portal/labels"),
      createLabel: (orgId, input) => field("label", `${org(orgId)}/portal/labels`, { json: input }),
      updateLabel: (orgId, labelId, change) =>
        field("label", `${org(orgId)}/portal/labels/${enc(labelId)}`, {
          method: "PATCH",
          json: change,
        }),
      deleteLabel: deleteItem("/portal/labels/"),
      setClientColor: (orgId, client, color) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/color`, { method: "PUT", json: { color } }),
      clientSettings: get("/portal/client-settings"),
      setAfterApprove: (orgId, client, afterApprove) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/after-approve`, {
          method: "PUT",
          json: { afterApprove },
        }),
      setClientPortalPolicy: (orgId, client, portalPolicy) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/portal-policy`, {
          method: "PUT",
          json: { portalPolicy },
        }),
      setClientName: (orgId, client, name) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/name`, {
          method: "PUT",
          json: { name },
        }),
      setClientMode: (orgId, client, mode) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/mode`, {
          method: "PUT",
          json: { mode },
        }),
      makeClient: (orgId, input) => request(`${org(orgId)}/portal/clients`, { method: "POST", json: input }),
      setClientHidden: (orgId, client, hidden) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/hidden`, { method: "PUT", json: { hidden } }),
      setClientLogo: async (orgId, client, image) => {
        const path = `${org(orgId)}/portal/clients/${enc(client)}/logo`;
        if (image) await request<{ logo: string }>(path, { method: "PUT", json: image });
        else await request<void>(path, { method: "DELETE" });
      },
      addComment: (orgId, cardId, text) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}/comments`, {
          json: { text },
        }),
      cardThread: (orgId, cardId) =>
        field("thread", `${org(orgId)}/portal/cards/${enc(cardId)}/thread`, { method: "POST" }),
      deleteComment: (orgId, cardId, commentId) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}/comments/${enc(commentId)}`, {
          method: "DELETE",
        }),
      clients: async (orgId) => request<Api.PortalClientsList>(`${org(orgId)}/portal-clients`),
      saveClient: (orgId, client, input) =>
        field("client", `${org(orgId)}/portal-clients/${enc(client)}`, {
          method: "PUT",
          json: input,
        }),
      removeClient: async (orgId, client) => {
        await request(`${org(orgId)}/portal-clients/${enc(client)}`, { method: "DELETE" });
      },
      newClientLink: (orgId, client) =>
        field("link", `${org(orgId)}/portal-clients/${enc(client)}/link`, {
          method: "POST",
          json: {},
        }),
      revokeClientLink: async (orgId, client) => {
        await request(`${org(orgId)}/portal-clients/${enc(client)}/link`, { method: "DELETE" });
      },
      brandSettings: (orgId) => request<Api.PortalBrandSettings>(`${org(orgId)}/portal-brand`),
      saveBrand: async (orgId, brand) => {
        await request(`${org(orgId)}/portal-brand`, { method: "PUT", json: brand });
      },
      noticeSettings: async (orgId) =>
        request<{ number: string | null; numbers: Api.PortalNoticeNumber[] }>(`${org(orgId)}/portal-notices`),
      setNoticeNumber: async (orgId, number) => {
        await request(`${org(orgId)}/portal-notices`, { method: "PUT", json: { number } });
      },
      markPublished: async (orgId, client, item, input = {}) => {
        await request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(item)}/published`, {
          method: "POST",
          json: input,
        });
      },
    }),
    live: () => createLiveApi(request, { upload: files.upload, base }),
    missions: (): HttpApi["missions"] => {
      const one = (orgId: string, missionId: string) => `${org(orgId)}/missions/${enc(missionId)}`;
      return {
        list: (orgId, query = {}) =>
          request(`${org(orgId)}/missions`, {
            query: {
              status: query.status,
              channelId: query.channelId,
              agentId: query.agentId,
              q: query.q || undefined,
              limit: query.limit === undefined ? undefined : String(query.limit),
            },
          }),
        eligibleAgents: getField("agents", "/missions/eligible-agents"),
        ai: (orgId, agentId, missionId) => request(`${org(orgId)}/missions/ai`, { query: { agentId, missionId } }),
        taskOutput: (orgId, taskId, tail) =>
          request(`${org(orgId)}/tasks/${enc(taskId)}/output`, {
            query: { tail: tail === undefined ? undefined : String(tail) },
          }),
        joinRequests: (orgId, missionId) => field("requests", `${one(orgId, missionId)}/join-requests`),
        requestJoin: (orgId, missionId) => request(`${one(orgId, missionId)}/join-requests`, { json: {} }),
        decideJoin: (orgId, missionId, userId, outcome, role) =>
          request(`${one(orgId, missionId)}/join-requests/${enc(userId)}/${outcome}`, {
            json: outcome === "accept" ? { role: role ?? "comment" } : {},
          }),
        create: send("/missions"),
        get: (orgId, missionId) => request(one(orgId, missionId)),
        ofThread: getItem("/threads/", "/mission"),
        threadTasks: getItemField("tasks", "/threads/", "/tasks"),
        control: (orgId, missionId, action) => request(`${one(orgId, missionId)}/${action}`, { json: {} }),
        close: (orgId, missionId, input) => request(`${one(orgId, missionId)}/close`, { json: input }),
        retryWorktree: (orgId, missionId) => request(`${one(orgId, missionId)}/worktree/retry`, { json: {} }),
        message: (orgId, missionId, text) => request(`${one(orgId, missionId)}/messages`, { json: { text } }),
        participants: (orgId, missionId) => request(`${one(orgId, missionId)}/participants`),
        setParticipant: (orgId, missionId, userId, role, existing) =>
          existing
            ? request<Api.MissionParticipants>(`${one(orgId, missionId)}/participants/${enc(userId)}`, {
                method: "PATCH",
                json: { role },
              })
            : request<Api.MissionParticipants>(`${one(orgId, missionId)}/participants`, { json: { userId, role } }),
        removeParticipant: (orgId, missionId, userId) =>
          request(`${one(orgId, missionId)}/participants/${enc(userId)}`, { method: "DELETE" }),
        transfer: (orgId, missionId, input) => request(`${one(orgId, missionId)}/transfer`, { json: input }),
        setMachine: (orgId, missionId, machineId, repoDir) =>
          request(`${one(orgId, missionId)}/machine`, {
            method: "PUT",
            json: { machineId, ...(repoDir ? { repoDir } : {}) },
          }),
        setExecutor: (orgId, missionId, who) =>
          request(`${one(orgId, missionId)}/executor`, { method: "PUT", json: who }),
        setCommandApproval: (orgId, missionId, commandApproval) =>
          request(`${one(orgId, missionId)}/command-approval`, {
            method: "PUT",
            json: { commandApproval },
          }),
        settings: (orgId, missionId) => request(`${one(orgId, missionId)}/settings`),
        brain: (orgId, missionId) => request(`${one(orgId, missionId)}/brain`),
        setBrain: (orgId, missionId, input) =>
          request(`${one(orgId, missionId)}/brain`, { method: "PUT", json: input }),
        removeCommandRule: (orgId, missionId, ruleId) =>
          request(`${one(orgId, missionId)}/command-rules/${enc(ruleId)}`, {
            method: "DELETE",
          }),
        setResumeTasks: (orgId, missionId, resumeTasks) =>
          request(one(orgId, missionId), { method: "PATCH", json: { resumeTasks } }),
        setAgentDefault: (orgId, agentId, commandApproval) =>
          request(`${org(orgId)}/agents/${enc(agentId)}/mission-command-approval`, {
            method: "PUT",
            json: { commandApproval },
          }),
        decisions: (orgId, missionId) => field("decisions", `${one(orgId, missionId)}/decisions`),
        commands: (orgId, missionId) => request(`${one(orgId, missionId)}/commands`),
        decideCommand: (orgId, missionId, commandId, decision) =>
          request(`${one(orgId, missionId)}/commands/${enc(commandId)}/decide`, {
            json: { decision },
          }),
        retryCommand: (orgId, missionId, input) =>
          request(`${one(orgId, missionId)}/commands/retry`, {
            json: input,
          }),
        deliveries: (orgId, missionId) => request(`${one(orgId, missionId)}/deliveries`),
        checkDelivery: (orgId, missionId, deliveryId, itemId, checked) =>
          request(`${one(orgId, missionId)}/deliveries/${enc(deliveryId)}/checks/${enc(itemId)}`, {
            method: "PUT",
            json: { checked },
          }),
        acceptDelivery: (orgId, missionId, deliveryId, input) =>
          request(`${one(orgId, missionId)}/deliveries/${enc(deliveryId)}/accept`, { json: input }),
        requestDeliveryChanges: (orgId, missionId, deliveryId, note) =>
          request(`${one(orgId, missionId)}/deliveries/${enc(deliveryId)}/changes`, { json: { note } }),
        choose: (orgId, missionId, decisionId, option) =>
          request(`${one(orgId, missionId)}/decisions/${enc(decisionId)}/choose`, {
            json: { option },
          }),
        opinion: (orgId, missionId, decisionId, option) =>
          request(`${one(orgId, missionId)}/decisions/${enc(decisionId)}/opinion`, {
            json: { option },
          }),
        approveProvisional: (orgId, missionId) =>
          field("decisions", `${one(orgId, missionId)}/decisions/approve-provisional`, {
            json: {},
          }),
        reviews: (orgId, missionId) => field("reviews", `${one(orgId, missionId)}/reviews`),
        review: (orgId, missionId, reviewId, outcome, note) =>
          request(`${one(orgId, missionId)}/reviews/${enc(reviewId)}/${outcome}`, {
            json: note ? { note } : {},
          }),
        suggestion: (orgId, missionId, messageId, outcome) =>
          request(`${one(orgId, missionId)}/suggestions/${enc(messageId)}/${outcome}`, { json: {} }),
        files: (orgId, missionId) => request(`${one(orgId, missionId)}/files`),
        summary: (orgId, missionId) => request(`${one(orgId, missionId)}/summary`),
        plan: (orgId, missionId) => request(`${one(orgId, missionId)}/plan`),
      };
    },
    routines: () => ({
      list: getField("routines", "/routines"),
      parseSchedule: (orgId, phrase, timezone, options) =>
        request(`${org(orgId)}/routines/parse-schedule`, {
          json: { phrase, timezone, ...(options?.allowOnce ? { allowOnce: true } : {}) },
        }),
      create: send("/routines"),
      setActive: (orgId, id, active) =>
        request(`${org(orgId)}/routines/${enc(id)}`, { method: "PATCH", json: { active } }),
      runNow: postItem("/routines/", "/run"),
      stop: postItem("/routines/", "/stop"),
      takeOver: postItem("/routines/", "/take-over"),
      continueUsage: postItem("/routines/", "/continue"),
      runs: getItemField("runs", "/routines/", "/runs"),
      parseRule: (orgId, phrase, timezone) =>
        request(`${org(orgId)}/routines/parse-rule`, { json: { phrase, ...(timezone ? { timezone } : {}) } }),
      describeRule: (orgId, rule) => request(`${org(orgId)}/routines/describe-rule`, { json: { rule } }),
      update: (orgId, id, patch) => request(`${org(orgId)}/routines/${enc(id)}`, { method: "PATCH", json: patch }),
      remove: deleteItem("/routines/"),
      duplicate: (orgId, id, name) =>
        request(`${org(orgId)}/routines/${enc(id)}/duplicate`, { json: name ? { name } : {} }),
      hook: getItem("/routines/", "/hook"),
      newHookAddress: postItem("/routines/", "/hook/address"),
      newHookSecret: postItem("/routines/", "/hook/secret"),
      removeHookSecret: deleteItem("/routines/", "/hook/secret"),
      mcpEvents: getItemField("subscriptions", "/routines/", "/mcp-events"),
      addMcpEvent: sendItem("/routines/", "/mcp-events"),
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
      testHook: postItem("/routines/", "/hook/test"),
      webhookSetup: (orgId, provider) => request(`${org(orgId)}/webhooks/${enc(provider)}`),
      ensureWebhook: (orgId, provider) =>
        request(`${org(orgId)}/webhooks/${enc(provider)}`, { method: "PUT", json: {} }),
      setWebhookSecret: (orgId, provider, secret) =>
        request(`${org(orgId)}/webhooks/${enc(provider)}/secret`, { method: "PUT", json: { secret } }),
      addWebhookToRepo: (orgId, repo) => request(`${org(orgId)}/webhooks/github/repository`, { json: { repo } }),
      brain: getItem("/routines/", "/brain"),
      setBrain: sendItem("/routines/", "/brain", "PUT"),
      clearBrain: deleteItem("/routines/", "/brain"),
    }),
    wiki: () => ({
      tree: getField("pages", "/wiki/pages"),
      get: getItem("/wiki/pages/"),
      search: (orgId, q) => field("pages", `${org(orgId)}/wiki/search`, { query: { q } }),
      create: send("/wiki/pages"),
      update: sendItem("/wiki/pages/", "", "PUT"),
      rename: (orgId, slug, title) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/rename`, { json: { title } }),
      history: getItemField("versions", "/wiki/pages/", "/history"),
      version: (orgId, slug, version) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/versions/${version}`),
      graph: get("/wiki/graph"),
      move: (orgId, slug, folder) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/move`, { json: { folder } }),
      lock: (orgId, slug, locked) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/lock`, { json: { locked } }),
      pin: (orgId, slug, pinned) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/pin`, { json: { pinned } }),
      audience: sendItem("/wiki/pages/", "/audience", "PUT"),
      folderAudience: (orgId, folder) => request(`${org(orgId)}/wiki/folder-audience?folder=${enc(folder)}`),
      setFolderAudience: (orgId, folder, access) =>
        request(`${org(orgId)}/wiki/folder-audience`, { method: "PUT", json: { folder, ...access } }),
      remove: async (orgId, slug) => {
        await request<void>(`${org(orgId)}/wiki/pages/${enc(slug)}`, { method: "DELETE" });
      },
      removeMany: send("/wiki/bulk/delete"),
      trash: (orgId) => field("pages", `${org(orgId)}/wiki/pages`, { query: { deleted: "true" } }),
      restoreMany: (orgId, ids) => request(`${org(orgId)}/wiki/trash/restore`, { json: { ids } }),
      purge: (orgId, ids) => request(`${org(orgId)}/wiki/trash/purge`, { json: ids ? { ids } : {} }),
      setAgents: (orgId, ids, agentIds) =>
        request(`${org(orgId)}/wiki/bulk/agents`, { method: "PUT", json: { ids, agentIds } }),
      context: (orgId, slug, on) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/context`, { json: { on } }),
      reads: get("/wiki/reads"),
      import: send("/wiki/import"),
      githubNotes: (orgId, url) => files.blob(`${org(orgId)}/wiki/import/github?url=${enc(url)}`),
      append: sendItem("/wiki/pages/", "/append"),
    }),
    agenda: () => ({
      get: (orgId, range) => request<Api.Agenda>(`${org(orgId)}/agenda`, { query: range }),
      plan: (orgId, moves) => request<void>(`${org(orgId)}/agenda/plan`, { method: "PUT", json: { moves } }),
      create: (orgId, input) => request<{ id: string; number: number }>(`${org(orgId)}/agenda/tasks`, { json: input }),
      stopRepeat: (orgId, issueId) =>
        request<void>(`${org(orgId)}/agenda/tasks/${enc(issueId)}/repeat`, { method: "DELETE" }),
      link: (orgId, eventId) => request<{ url: string }>(`${org(orgId)}/agenda/events/${enc(eventId)}/link`),
    }),
    calendar: () => ({
      range: (orgId, from, to) => request(`${org(orgId)}/calendar`, { query: { from, to } }),
      create: send("/calendar/events"),
      confirmProposal: postItem("/calendar/proposals/", "/confirm"),
      dismissProposal: postItem("/calendar/proposals/", "/dismiss"),
      respond: (orgId, id, status) => request(`${org(orgId)}/calendar/events/${enc(id)}/rsvp`, { json: { status } }),
      update: (orgId, id, patch, series) =>
        request(`${org(orgId)}/calendar/events/${enc(id)}`, {
          method: "PATCH",
          json: { ...patch, ...(series ?? {}) },
        }),
      remove: (orgId, id, series) =>
        request(`${org(orgId)}/calendar/events/${enc(id)}`, {
          method: "DELETE",
          ...(series ? { query: series } : {}),
        }),
    }),
    customConnectors: () => ({
      list: (orgId, options) => field("servers", `${org(orgId)}/connectors/custom${othersQuery(options)}`),
      connect: send("/connectors/custom"),
      refresh: postItem("/connectors/custom/", "/refresh"),
      saveTools: sendItem("/connectors/custom/", "/tools", "PUT"),
      disconnect: deleteItem("/connectors/custom/"),
    }),
    questions: () => ({
      answer: sendItem("/questions/", "/answer"),
      dismiss: postItem("/questions/", "/dismiss"),
    }),
    signatures: () => ({
      sign: sendItem("/signature-requests/", "/sign"),
      decline: postItem("/signature-requests/", "/decline"),
    }),
    secrets: () => ({
      get: getItem("/secret-requests/"),
      deliver: (orgId, requestId, box, vault) =>
        request(`${org(orgId)}/secret-requests/${enc(requestId)}/deliver`, {
          json: { box, ...(vault ? { vault } : {}) },
        }),
      decline: postItem("/secret-requests/", "/decline"),
      list: getItemField("secrets", "/agents/", "/secrets"),
      remove: (orgId, agentId, name, machineId) =>
        request(
          `${org(orgId)}/agents/${enc(agentId)}/secrets/${enc(name)}${machineId ? `?machineId=${enc(machineId)}` : ""}`,
          { method: "DELETE" },
        ),
      saveToVault: sendItem("/secret-requests/", "/vault"),
    }),
    proposals: () => ({
      list: (orgId, filter) => {
        const params = new URLSearchParams();
        if (filter?.ids) params.set("ids", filter.ids.join(","));
        if (filter?.status) params.set("status", filter.status);
        const qs = params.toString();
        return field("proposals", `${org(orgId)}/proposals${qs ? `?${qs}` : ""}`);
      },
      accept: (orgId, id, text) =>
        request(`${org(orgId)}/proposals/${enc(id)}/accept`, { json: text === undefined ? {} : { text } }),
      refuse: postItem("/proposals/", "/refuse"),
      ask: postItem("/proposals/", "/ask"),
    }),
    repositories: () => ({
      get: getItemField("repositories", "/agents/", "/repositories"),
      set: (orgId, agentId, repositories) =>
        field("repositories", `${org(orgId)}/agents/${enc(agentId)}/repositories`, {
          method: "PUT",
          json: { repositories },
        }),
      merge: getItemField("repositories", "/agents/", "/merge-repositories"),
      setMerge: (orgId, agentId, repositories) =>
        field("repositories", `${org(orgId)}/agents/${enc(agentId)}/merge-repositories`, {
          method: "PUT",
          json: { repositories },
        }),
    }),
    scopes: () => ({
      get: getItemField("scopes", "/agents/", "/scopes"),
      set: (orgId, agentId, grants) =>
        field("scopes", `${org(orgId)}/agents/${enc(agentId)}/scopes`, {
          method: "PUT",
          json: { scopes: grants },
        }),
    }),
  } satisfies FeatureApiContract;
}

type FeatureApiContract = { [K in keyof HttpApi]?: () => Partial<NonNullable<HttpApi[K]>> };
