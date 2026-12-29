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
import { createLiveApi } from "../live/api";
import { createLocalAppsApi } from "../local-apps/api";
import { createMarketplaceApi } from "../marketplace/api";
import type { MediaRef } from "../media/types";
import { createScrollTestsApi } from "../scroll-tests/api";
import { createSendChecksApi } from "../send-checks/api";
import type { VideoReviewNote } from "../video-reviews/types";
import type { WhatsAppFileSent, WhatsAppInstructionsDraft } from "../whatsapp/types";
import type { HttpApi, OpenedWorkspace } from "./client";
import { createRequester, enc, type RequestOptions } from "./http";
import type { FeatureApiDeps } from "./http-client";
import type {
  AccountPolicyInput,
  Agenda,
  AgentInboxItem,
  AgentPicture,
  AgentSetupResult,
  ArtifactDetail,
  ArtifactFilters,
  ArtifactPage,
  BrandInput,
  BugReportDesk,
  ChannelOverride,
  CliInstall,
  CompanyRequestPage,
  ConsultationConversation,
  DesktopRelease,
  DougTeamTemplate,
  DougTeamUnavailable,
  FeedbackFile,
  GifKey,
  HostComputer,
  ImportedFile,
  JevCourtesy,
  JevKey,
  JoinClaim,
  MachineAccess,
  MissionParticipants,
  PageTarget,
  PendingReturn,
  PortalBrandSettings,
  PortalClientsList,
  PortalNoticeNumber,
  RunConsultation,
  SearchFilterInput,
  SidebarSection,
  SpeechKey,
  TeamTemplate,
  TrashedArtifact,
} from "./types";

/** Search filters as query parameters (lists comma-separated). */
const filterQuery = (f: SearchFilterInput | undefined) =>
  f
    ? Object.fromEntries(
        Object.entries(f).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") || undefined : v === true ? "true" : v]),
      )
    : {};

const pageBody = (to: PageTarget) => (typeof to === "string" ? { url: to } : to);
const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
const SETUP_AGENTS_PER_CALL = 200;
const othersQuery = (options?: { others?: boolean }) => (options?.others ? "?others=1" : "");
const csv = (list: readonly string[] | undefined) => (list?.length ? list.join(",") : undefined);

const artifactQuery = (f: ArtifactFilters) => ({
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

/** Lazily loaded non-boot feature namespaces for `createHttpApi` (`http-client.ts`). */
export function createFeatureApis({ request, files, base, nullOn, fetch: fetchImpl }: FeatureApiDeps) {
  const field = async <K extends string, T>(key: K, path: string, options?: RequestOptions): Promise<T> =>
    (await request<Record<K, T>>(path, options))[key];
  const cloud = createRequester({ baseUrl: CLOUD_SERVER, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  return {
    system: {
      setTelemetry: (enabled) => request("/api/app/telemetry", { method: "PUT", json: { enabled } }),
      requestServerUpdate: () => request("/api/app/server-update", { method: "POST", json: {} }),
      sendFeedback: (input) => request("/api/app/feedback", { json: input }),
      bugReportDesk: () => nullOn(404, () => request<BugReportDesk>("/api/app/bug-reports")),
      openBugReport: () => request("/api/app/bug-reports", { json: {} }),
      bugReportPulls: () => request("/api/app/bug-reports/pulls"),
      enterBugDesk: () => request("/api/app/bug-reports/enter", { method: "POST", json: {} }),
      bugDeskNow: () => field("peers", "/api/app/bug-reports/now"),
      claimBugInvite: (token) => request("/api/app/bug-reports/invites/claim", { json: { token } }),
      uploadFeedbackFile: (file) => {
        const form = new FormData();
        form.append("file", file, file.name);
        return files.upload<FeedbackFile>("/api/app/feedback/files", form);
      },
      dropFeedbackFile: (id) => request(`/api/app/feedback/files/${enc(id)}`, { method: "DELETE" }),
      decideFeedbackOffer: (orgId, messageId, decision) =>
        field("offer", `/api/app/feedback/offers/${enc(messageId)}`, {
          json: { orgId, decision },
        }),
      jev: () => nullOn(404, () => request<JevKey>("/api/app/jev")),
      saveJev: (input) =>
        request("/api/app/jev", { method: "PUT", json: typeof input === "string" ? { apiKey: input } : input }),
      checkJev: () => request("/api/app/jev/check", { method: "POST" }),
      removeJev: () => request("/api/app/jev", { method: "DELETE" }),
      startJevTrial: (redirect) => request("/api/app/jev/trial/start", { json: { redirect } }),
      stopJevTrial: () => request("/api/app/jev/trial", { method: "DELETE" }),
      jevCourtesy: () => nullOn(404, () => request<JevCourtesy>("/api/app/jev-relay/trial")),
      grantJevCourtesy: (input) => request("/api/app/jev-relay/grant", { json: input }),
      gifKey: () => nullOn(404, () => request<GifKey>("/api/app/gif-key")),
      saveGifKey: (apiKey) => request("/api/app/gif-key", { method: "PUT", json: { apiKey } }),
      removeGifKey: () => request("/api/app/gif-key", { method: "DELETE" }),
      speechKey: () => nullOn(404, () => request<SpeechKey>("/api/app/speech-key")),
      saveSpeechKey: (input) => request("/api/app/speech-key", { method: "PUT", json: input }),
      removeSpeechKey: () => request("/api/app/speech-key", { method: "DELETE" }),
      companyRequests: (query = {}) => {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") params.set(k, String(v));
        const qs = params.toString();
        return nullOn(404, () => request<CompanyRequestPage>(`/api/app/companies${qs ? `?${qs}` : ""}`));
      },
      companyRequest: (id) => request(`/api/app/companies/${id}`),
      setCompanyStatus: (id, status) => request(`/api/app/companies/${id}/status`, { method: "PUT", json: { status } }),
      saveCompanyNotes: (id, notes) => request(`/api/app/companies/${id}/notes`, { method: "PUT", json: { notes } }),
      saveCompanyClientCode: (id, clientCode) =>
        request(`/api/app/companies/${id}/client-code`, { method: "PUT", json: { clientCode } }),
      deleteCompanyRequest: (id) => request(`/api/app/companies/${id}`, { method: "DELETE" }),
      inviteCompany: (id) => request(`/api/app/companies/${id}/invite`, { method: "POST", json: {} }),
    },
    account: {
      reserveTunnelAlias: (label) => request("/api/app/account/tunnel-alias", { json: { label } }),
      phoneSignIn: () => request("/api/app/phone-sign-in", { json: {} }),
      addPassword: (password) => request("/api/app/me/password", { json: { password } }),
      deletionPlan: () => request("/api/app/account/deletion"),
      deletionCode: () => request("/api/app/account/deletion/code", { json: {} }),
      delete: (input = {}) => request("/api/app/account", { method: "DELETE", json: input }),
      restore: () => request("/api/app/account/deletion", { method: "DELETE" }),
      changeEmail: (input) => request("/api/app/account/email", { json: input }),
      undoEmailChange: (token) => request("/api/app/email-undo", { json: { token } }),
    },
    push: {
      liveActivityStart: (orgId, messageId, locale) =>
        request(`${org(orgId)}/live-activities/start`, { query: { messageId, locale } }),
      liveActivityState: (orgId, since, locale) =>
        request(`${org(orgId)}/live-activities/state`, { query: { since: String(since), locale } }),
      registerLiveActivity: (orgId, input) => request(`${org(orgId)}/live-activities`, { method: "PUT", json: input }),
      liveActivityPresence: (token, present) =>
        request("/api/app/push/live-activities/presence", { json: { token, present } }),
      endLiveActivity: (token) => request("/api/app/push/live-activities/end", { json: { token } }),
    },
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
      teamWeek: (orgId) => request(`${org(orgId)}/team-week`).then(lodiPrefsOf),
      setTeamWeek: (orgId, patch) =>
        request(`${org(orgId)}/team-week`, { method: "PUT", json: patch }).then(lodiPrefsOf),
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
        const results: AgentSetupResult[] = [];
        for (let i = 0; i < input.agentIds.length; i += SETUP_AGENTS_PER_CALL) {
          const agentIds = input.agentIds.slice(i, i + SETUP_AGENTS_PER_CALL);
          const page = await request<{ results: AgentSetupResult[] }>(`${org(orgId)}/agent-setup`, {
            json: { ...input, agentIds },
          });
          results.push(...page.results);
        }
        return results;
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
    mail: {
      providers: (orgId) => request(`${org(orgId)}/mail/providers`),
      accounts: (orgId, options) => field("accounts", `${org(orgId)}/mail/accounts${othersQuery(options)}`),
      connectImap: (orgId, input) => field("account", `${org(orgId)}/mail/accounts/imap`, { json: input }),
      connectComposio: (orgId, input) => request(`${org(orgId)}/mail/accounts/composio`, { json: input }),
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
      disconnect: (orgId, accountId) => request(`${org(orgId)}/mail/accounts/${enc(accountId)}`, { method: "DELETE" }),
      suggestedAddresses: (orgId, accountId) =>
        field("addresses", `${org(orgId)}/mail/accounts/${enc(accountId)}/suggested-addresses`),
      folders: (orgId, accountId) => field("folders", `${org(orgId)}/mail/accounts/${enc(accountId)}/folders`),
      agent: (orgId, agentId) => field("mailboxes", `${org(orgId)}/agents/${enc(agentId)}/mail`),
      setAgent: (orgId, agentId, accountId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mail/${enc(accountId)}`, {
          method: "PUT",
          json: input,
        }),
      inbox: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/mailbox`),
      createInbox: (orgId, agentId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mailbox`, { method: "POST", json: input }),
      restoreInboxRoutine: (orgId, agentId, routine) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mailbox/routine`, {
          method: "POST",
          json: routine ? { routine } : {},
        }),
      removeInbox: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/mailbox`, { method: "DELETE" }),
      inboxMessages: async (orgId, agentId, query) => {
        const params = new URLSearchParams();
        if (query?.folder) params.set("folder", query.folder);
        if (query?.q) params.set("q", query.q);
        const qs = params.size ? `?${params.toString()}` : "";
        return (
          await request<{ messages: AgentInboxItem[] }>(`${org(orgId)}/agents/${enc(agentId)}/mailbox/messages${qs}`)
        ).messages;
      },
      inboxMessage: (orgId, agentId, messageId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/mailbox/messages/${enc(messageId)}`),
    },
    databases: {
      list: (orgId) => field("connections", `${org(orgId)}/databases`),
      connect: (orgId, input) => field("connection", `${org(orgId)}/databases`, { json: input }),
      update: (orgId, connectionId, input) =>
        field("connection", `${org(orgId)}/databases/${enc(connectionId)}`, {
          method: "PATCH",
          json: input,
        }),
      disconnect: (orgId, connectionId) =>
        request(`${org(orgId)}/databases/${enc(connectionId)}`, { method: "DELETE" }),
      tables: (orgId, connectionId, database) =>
        field(
          "tables",
          `${org(orgId)}/databases/${enc(connectionId)}/tables${database ? `?database=${enc(database)}` : ""}`,
        ),
      serverDatabases: (orgId, connectionId, refresh) =>
        field("databases", `${org(orgId)}/databases/${enc(connectionId)}/databases${refresh ? "?refresh=1" : ""}`),
      agent: (orgId, agentId) => field("databases", `${org(orgId)}/agents/${enc(agentId)}/databases`),
      setAgent: (orgId, agentId, connectionId, input) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/databases/${enc(connectionId)}`, {
          method: "PUT",
          json: input,
        }),
    },
    browser: {
      settings: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/browser`),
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
      handoff: (orgId, handoffId) => request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}`),
      takeControl: (orgId, handoffId) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/control`, { json: {} }),
      done: (orgId, handoffId, note) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/done`, {
          json: note ? { note } : {},
        }),
      failed: (orgId, handoffId, note) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/failed`, {
          json: note ? { note } : {},
        }),
      cancel: (orgId, handoffId) => request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/cancel`, { json: {} }),
      takeover: (orgId, agentId, runId, screen = "browser", seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/${screen}/takeover`, {
          json: { ...(runId ? { runId } : {}), ...(seat ? { seat } : {}) },
        }),
      open: (orgId, agentId, to) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/open`, { json: pageBody(to) }),
      stop: (orgId, agentId, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/stop`, { json: {}, query: seat ? { seat } : {} }),
      restart: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/browser/restart`, { json: {} }),
      inspect: (orgId, agentId, point, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/inspect`, {
          json: point,
          query: seat ? { seat } : {},
        }),
    },
    browserProfiles: {
      list: (orgId, machineId) =>
        field("profiles", `${org(orgId)}/browser-profiles`, {
          query: machineId ? { machineId } : {},
        }),
      create: (orgId, input) => request(`${org(orgId)}/browser-profiles`, { json: input }),
      update: (orgId, profileId, input) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}`, { method: "PATCH", json: input }),
      remove: (orgId, profileId) => request(`${org(orgId)}/browser-profiles/${enc(profileId)}`, { method: "DELETE" }),
      takeover: (orgId, profileId) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/takeover`, { json: {} }),
      handback: (orgId, profileId) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/handback`, { json: {} }),
      open: (orgId, profileId, to) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/open`, { json: pageBody(to) }),
      setDefault: (orgId, agentId, profileId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser-profile`, { method: "PUT", json: { profileId } }),
      request: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser-profile/request`, { json: {} }),
    },
    desktop: {
      status: (orgId, agentId, seat, peek) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/desktop`, {
          query: { ...(seat ? { seat } : {}), ...(peek ? { peek: "1" } : {}) },
        }),
      picture: (orgId, agentId, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/desktop/picture`, {
          query: seat ? { seat } : {},
        }),
      holds: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/holds`),
      stopHold: (orgId, agentId, holdId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/holds/${enc(holdId)}`, { method: "DELETE" }),
    },
    vault: {
      overview: (orgId) => request(`${org(orgId)}/vault`),
      item: (orgId, itemId) => request(`${org(orgId)}/vault/items/${enc(itemId)}`),
      create: (orgId, input) => request(`${org(orgId)}/vault/items`, { json: input }),
      update: (orgId, itemId, patch) =>
        request(`${org(orgId)}/vault/items/${enc(itemId)}`, { method: "PATCH", json: patch }),
      remove: (orgId, itemId) => request(`${org(orgId)}/vault/items/${enc(itemId)}`, { method: "DELETE" }),
      importCsv: (orgId, input) => request(`${org(orgId)}/vault/import`, { json: input }),
      importKeys: (orgId, input) => request(`${org(orgId)}/vault/keys`, { json: input }),
      move: (orgId, itemId, scope) => request(`${org(orgId)}/vault/items/${enc(itemId)}/move`, { json: { scope } }),
      connect: (orgId, input) => request(`${org(orgId)}/vault/connections`, { json: input }),
      updateConnection: (orgId, connectionId, patch) =>
        request(`${org(orgId)}/vault/connections/${enc(connectionId)}`, {
          method: "PATCH",
          json: patch,
        }),
      syncConnection: (orgId, connectionId) =>
        request(`${org(orgId)}/vault/connections/${enc(connectionId)}/sync`, { json: {} }),
      removeConnection: (orgId, connectionId) =>
        request(`${org(orgId)}/vault/connections/${enc(connectionId)}`, { method: "DELETE" }),
    },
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
    phoneCalls: {
      ready: (orgId) => request(`${org(orgId)}/phone-calls/ready`),
      request: (orgId, input) =>
        request(`${org(orgId)}/phone-calls`, {
          json: input,
        }),
      get: (orgId, callId) => request(`${org(orgId)}/phone-calls/${enc(callId)}`),
      end: (orgId, callId) => request(`${org(orgId)}/phone-calls/${enc(callId)}/end`, { json: {} }),
      takeOver: (orgId, callId, input) =>
        request(`${org(orgId)}/phone-calls/${enc(callId)}/takeover`, {
          json: input ?? {},
        }),

      callerId: (orgId) => request(`${org(orgId)}/phone-caller-id`),
      verifyCallerId: (orgId, number) => request(`${org(orgId)}/phone-caller-id/verify`, { json: { number } }),
      setUseCallerId: (enabled) => request("/api/app/account/phone/caller-id", { method: "PUT", json: { enabled } }),
      myNumber: () => request("/api/app/account/phone"),
      saveMyNumber: (number) => request("/api/app/account/phone", { method: "PUT", json: { number } }),
    },
    meetings: {
      status: (orgId) => request(`${org(orgId)}/meetings/status`),
      updateSettings: (orgId, patch) => request(`${org(orgId)}/meetings/settings`, { method: "PUT", json: patch }),
      list: (orgId, options) => {
        const qs = new URLSearchParams();
        if (options?.channelId) qs.set("channelId", options.channelId);
        if (options?.limit) qs.set("limit", String(options.limit));
        const suffix = qs.toString() ? `?${qs}` : "";
        return request(`${org(orgId)}/meetings${suffix}`);
      },
      join: (orgId, input) => request(`${org(orgId)}/meetings/join`, { json: input }),
      capture: (orgId, input) => request(`${org(orgId)}/meetings/capture`, { json: input }),
      capturePiece: (orgId, sessionId, input) =>
        request(`${org(orgId)}/meetings/${enc(sessionId)}/capture`, { json: input }),
      get: (orgId, sessionId, limit) =>
        request(`${org(orgId)}/meetings/${enc(sessionId)}${limit ? `?limit=${limit}` : ""}`),
      leave: (orgId, sessionId) => request(`${org(orgId)}/meetings/${enc(sessionId)}/leave`, { json: {} }),
      speak: (orgId, sessionId, input) => request(`${org(orgId)}/meetings/${enc(sessionId)}/speak`, { json: input }),
      silence: (orgId, sessionId) => request(`${org(orgId)}/meetings/${enc(sessionId)}/silence`, { json: {} }),
      share: (orgId, sessionId, input) => request(`${org(orgId)}/meetings/${enc(sessionId)}/share`, { json: input }),
      stopShare: (orgId, sessionId) => request(`${org(orgId)}/meetings/${enc(sessionId)}/share`, { method: "DELETE" }),
      upcoming: (orgId, options) =>
        request(`${org(orgId)}/meetings/upcoming${options?.days ? `?days=${options.days}` : ""}`),
      syncUpcoming: (orgId, options) =>
        request(`${org(orgId)}/meetings/upcoming/sync`, { json: options?.days ? { days: options.days } : {} }),
      schedule: (orgId, input) => request(`${org(orgId)}/meetings/schedule`, { json: input }),
      updateUpcoming: (orgId, eventId, patch) =>
        request(`${org(orgId)}/meetings/upcoming/${enc(eventId)}`, { method: "PATCH", json: patch }),
      cancelUpcoming: (orgId, eventId) =>
        request(`${org(orgId)}/meetings/upcoming/${enc(eventId)}`, { method: "DELETE" }),
      setAutoJoin: (orgId, eventId, override) =>
        request(`${org(orgId)}/meetings/upcoming/${enc(eventId)}/auto-join`, { method: "PUT", json: { override } }),
      joinUpcoming: (orgId, eventId) => request(`${org(orgId)}/meetings/upcoming/${enc(eventId)}/join`, { json: {} }),
      hubRules: (orgId) => request(`${org(orgId)}/meetings/hub-rules`),
      updateHubRules: (orgId, patch) => request(`${org(orgId)}/meetings/hub-rules`, { method: "PUT", json: patch }),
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
      followUp: (orgId, sessionId, input) =>
        request(`${org(orgId)}/meetings/${enc(sessionId)}/follow-up`, { json: input }),
      progress: (orgId, sessionId) => request(`${org(orgId)}/meetings/${enc(sessionId)}/progress`),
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
      ask: (orgId, input) => request(`${org(orgId)}/meetings/ask`, { json: input }),
      insights: (orgId, options) =>
        request(`${org(orgId)}/meetings/insights${options?.range ? `?range=${options.range}` : ""}`),
    },
    studio: {
      list: (orgId) => request(`${org(orgId)}/video-studio`),
      get: (orgId, id) => request(`${org(orgId)}/video-studio/${enc(id)}`),
      create: (orgId, input) => request(`${org(orgId)}/video-studio`, { json: input }),
      act: (orgId, id, revision, action) =>
        request(`${org(orgId)}/video-studio/${enc(id)}`, { json: { revision, action } }),
    },
    videoReviews: {
      list: (orgId) => request(`${org(orgId)}/video-reviews`),
      get: (orgId, reviewId) => request(`${org(orgId)}/video-reviews/${enc(reviewId)}`),

      addNote: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/notes`, { json: input }),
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
      dismiss: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/dismissal`, { json: input }),
      updateScenes: (orgId, reviewId, { version, ...input }) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/scenes`, {
          method: "PUT",
          json: input,
        }),
      decide: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/decision`, { json: input }),

      source: async (orgId, reviewId, version) =>
        (await files.blob(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/source`)).text(),
      saveDesign: (orgId, reviewId, input) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/design`, { json: input }),
      taskVideo: (orgId, issueId) => request(`${org(orgId)}/issues/${enc(issueId)}/video-delivery`),
      sendTaskVideo: (orgId, issueId, input) =>
        request(`${org(orgId)}/issues/${enc(issueId)}/video-delivery`, { json: input }),
      sendWork: (orgId, input) => request(`${org(orgId)}/video-reviews`, { json: input }),
      setPost: (orgId, reviewId, patch) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/post`, { method: "PATCH", json: patch }),
      sendToClient: (orgId, reviewId) => request(`${org(orgId)}/video-reviews/${enc(reviewId)}/send`, { json: {} }),
      whatsappTargets: (orgId) => request(`${org(orgId)}/review-whatsapp`),
      setWhatsappTarget: (orgId, userId, target) =>
        request(`${org(orgId)}/review-whatsapp/${enc(userId)}`, {
          method: "PUT",
          json: target,
        }),
      retryFinal: (orgId, reviewId) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/final/retry`, { json: {} }),
      timeline: (orgId, reviewId, version) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/timeline`),
      updateTimeline: (orgId, reviewId, version, timeline) =>
        request(`${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/timeline`, {
          method: "PUT",
          json: { timeline },
        }),
      templates: (orgId) => request(`${org(orgId)}/video-templates`),
    },
    whatsapp: {
      overview: (orgId) => request(`${org(orgId)}/whatsapp`),
      connect: (orgId, label) => request(`${org(orgId)}/whatsapp/accounts`, { json: { label } }),
      reconnect: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/reconnect`, { json: {} }),
      update: (orgId, accountId, patch) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}`, { method: "PATCH", json: patch }),
      remove: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}`, {
          method: "DELETE",
        }),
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
      send: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/messages`, { json: input }),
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
      stickers: (orgId, accountId) => request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/stickers`),
      sendSticker: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/stickers`, { json: input }),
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
      groupConfig: (orgId, chatId) => request(`${org(orgId)}/whatsapp/chats/${enc(chatId)}/group-config`),
      setGroupConfig: (orgId, chatId, input) =>
        request(`${org(orgId)}/whatsapp/chats/${enc(chatId)}/group-config`, {
          method: "PUT",
          json: input,
        }),
      groupInfo: (orgId, chatId) => request(`${org(orgId)}/whatsapp/chats/${enc(chatId)}/group-info`),
      shares: (orgId, accountId) => request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/shares`),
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
      linkCode: (orgId) => request(`${org(orgId)}/whatsapp/link-code`, { json: {} }),
      clients: (orgId) => request(`${org(orgId)}/whatsapp/clients`),
      voices: (orgId) => request(`${org(orgId)}/whatsapp/voices`),
      brain: (orgId, accountId) => request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/brain`),
      setBrain: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/brain`, {
          method: "PUT",
          json: input,
        }),
      clearBrain: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/brain`, { method: "DELETE" }),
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
      connectMeta: (orgId, input) => request(`${org(orgId)}/whatsapp/accounts/meta`, { json: input }),
      funnel: (orgId, accountId, query) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/funnel`, { query }),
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
      simulate: (orgId, accountId, input) =>
        request(`${org(orgId)}/whatsapp/accounts/${enc(accountId)}/simulate`, {
          json: input,
        }),
      quickReplies: (orgId, accountId) =>
        request(`${org(orgId)}/whatsapp/quick-replies`, {
          query: accountId ? { accountId } : {},
        }),
      createQuickReply: (orgId, input) => request(`${org(orgId)}/whatsapp/quick-replies`, { json: input }),
      updateQuickReply: (orgId, replyId, patch) =>
        request(`${org(orgId)}/whatsapp/quick-replies/${enc(replyId)}`, {
          method: "PATCH",
          json: patch,
        }),
      deleteQuickReply: (orgId, replyId) =>
        request(`${org(orgId)}/whatsapp/quick-replies/${enc(replyId)}`, { method: "DELETE" }),
    },
    gifs: {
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
    },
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
    agentGroups: {
      list: (orgId) => field("groups", `${org(orgId)}/agent-groups`),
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
    },
    imports: {
      apply: (orgId, input) => request(`${org(orgId)}/imports`, { json: input }),
      sources: (orgId) => field("sources", `${org(orgId)}/imports`),
      copyFile: (orgId, input) => {
        const form = new FormData();
        form.append("file", input.file, input.name);
        form.append("agentId", input.agentId);
        form.append("path", input.path);
        if (input.note) form.append("note", input.note);
        return files.upload<ImportedFile>(`${org(orgId)}/imports/files`, form);
      },
    },
    fixedIp: {
      get: (orgId) => request(`${org(orgId)}/fixed-ip`),
      set: (orgId, on, monthlyCredits) =>
        request(`${org(orgId)}/fixed-ip`, on ? { method: "PUT", json: { monthlyCredits } } : { method: "DELETE" }),
    },
    houseAi: {
      get: (orgId) => request(`${org(orgId)}/house-ai`),
      set: (orgId, change) => request(`${org(orgId)}/house-ai`, { method: "PUT", json: change }),
    },
    liveVoice: {
      get: (orgId) => request(`${org(orgId)}/live-voice`),
      saveKey: (orgId, apiKey) => request(`${org(orgId)}/live-voice`, { method: "PUT", json: { apiKey } }),
      removeKey: (orgId) => request(`${org(orgId)}/live-voice`, { method: "DELETE" }),
      startSession: (orgId, input) => request(`${org(orgId)}/live-voice/sessions`, { json: input }),
      startVoice: (orgId, input) => request(`${org(orgId)}/live-voice/sessions`, { json: input }),
      setEngine: (orgId, engine) => request(`${org(orgId)}/live-voice/engine`, { method: "PUT", json: { engine } }),
      setMonthlyLimit: (orgId, credits) =>
        request(`${org(orgId)}/live-voice/monthly-limit`, { method: "PUT", json: { credits } }),
      endSession: (orgId, sessionId) =>
        request(`${org(orgId)}/live-voice/sessions/${enc(sessionId)}/end`, { json: {} }),
      channelRoom: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/live-room`),
      joinRoom: (orgId, channelId, agentIds, options) =>
        request(`${org(orgId)}/channels/${enc(channelId)}/live-room`, {
          json: { agentIds, ...options },
        }),
      saveCallNotes: (orgId, notes) => request(`${org(orgId)}/live-voice/notes`, { method: "PUT", json: { notes } }),
      phoneLine: (orgId) => request(`${org(orgId)}/phone-line`),
      savePhoneLine: (orgId, input) => request(`${org(orgId)}/phone-line`, { method: "PUT", json: input }),
      removePhoneLine: (orgId) => request(`${org(orgId)}/phone-line`, { method: "DELETE" }),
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
      clearRoomStage: (orgId, roomId) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/stage`, { method: "DELETE" }),
      setSessionScreen: (orgId, sessionId, on) =>
        request(`${org(orgId)}/live-voice/sessions/${enc(sessionId)}/screen`, { json: { on } }),
      clearSessionStage: (orgId, sessionId) =>
        request(`${org(orgId)}/live-voice/sessions/${enc(sessionId)}/stage`, { method: "DELETE" }),
      ping: (orgId, roomId) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/ping`, { json: {} }),
      leave: (orgId, roomId) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/leave`, { json: {} }),
      end: (orgId, roomId) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/end`, { json: {} }),
      signal: (orgId, roomId, to, data) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/signal`, { json: { to, data } }),
      lines: (orgId, roomId, lines) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/lines`, { json: { lines } }),
      floor: (orgId, roomId, holder, reason) =>
        request(`${org(orgId)}/live-rooms/${enc(roomId)}/floor`, { json: { holder, reason } }),
      ask: (orgId, roomId, input) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/ask`, { json: input }),
      next: (orgId, roomId, ask) => request(`${org(orgId)}/live-rooms/${enc(roomId)}/next`, { json: ask ?? {} }),
    },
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
    connectors: {
      catalog: () => request("/api/app/connectors/catalog"),
      list: (orgId, options) => field("connections", `${org(orgId)}/connectors${othersQuery(options)}`),
      connectWithKey: (orgId, input) => request(`${org(orgId)}/connectors`, { json: input }),
      startOAuth: (orgId, connector, input) =>
        field("authorizeUrl", `${org(orgId)}/connectors/${enc(connector)}/oauth/start`, {
          json: input,
        }),
      composioUsage: (orgId) => request(`${org(orgId)}/usage/composio`),
      completeOAuth: (orgId, input) =>
        request(`${org(orgId)}/connectors/oauth/complete`, {
          json: input,
        }),
      rename: (orgId, connectionId, label) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}`, { method: "PATCH", json: { label } }),
      takeOffAgent: (orgId, connectionId, agentId) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}/agents/${enc(agentId)}`, { method: "DELETE" }),
      moveToTeam: (orgId, connectionId) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}`, {
          method: "PATCH",
          json: { personal: false },
        }),
      disconnect: (orgId, connectionId) =>
        request(`${org(orgId)}/connectors/${enc(connectionId)}`, { method: "DELETE" }),
    },
    carry: {
      sources: (orgId) => field("sources", `${org(orgId)}/carry`),
      bring: (orgId, input) => request(`${org(orgId)}/carry`, { json: input }),
      twins: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/twins`),
      joinTwin: (orgId, agentId, otherAgentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/twins`, { json: { agentId: otherAgentId } }),
      leaveTwin: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/twins`, { method: "DELETE" }),
      separateOperation: (orgId) => request(`${org(orgId)}/separate-operation`),
      setSeparateOperation: (orgId, input) =>
        request(`${org(orgId)}/separate-operation`, { method: "PUT", json: input }),
    },
    githubApp: {
      info: (orgId) => request(`${org(orgId)}/github-app`),
      install: (orgId, returnTo) => field("installUrl", `${org(orgId)}/github-app/install`, { json: { returnTo } }),
      complete: (orgId, input) => request(`${org(orgId)}/github-app/complete`, { json: input }),
      remove: (orgId, id) => request(`${org(orgId)}/github-app/installations/${enc(id)}`, { method: "DELETE" }),
      startManifest: (returnTo) => field("startUrl", "/api/app/github-app/manifest", { json: { returnTo } }),
      removeSettings: () => request("/api/app/github-app/settings", { method: "DELETE" }),
      repositories: (orgId) => request(`${org(orgId)}/github/repositories`),
      access: (orgId) => request(`${org(orgId)}/github/access`),
    },
    search: {
      query: (orgId, input, signal) =>
        field("hits", `${org(orgId)}/search`, {
          signal,
          query: { q: input.q, kinds: input.kinds?.join(","), limit: input.limit, ...filterQuery(input.filters) },
        }),
    },
    memory: {
      source: (orgId, messageId, id) => request(`${org(orgId)}/messages/${enc(messageId)}/memories/${enc(id)}`),
      suggest: (orgId, messageId, id, json) =>
        request(`${org(orgId)}/messages/${enc(messageId)}/memories/${enc(id)}`, { json }),
      listAll: (orgId) => field("memories", `${org(orgId)}/memories`),
      listTeam: (orgId) => field("memories", `${org(orgId)}/team-memories`),
      strategies: (orgId) => field("strategies", `${org(orgId)}/strategies`),
      makeTeam: (orgId, id) => request(`${org(orgId)}/memories/${enc(id)}/team`, { json: {} }),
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
    },
    sandbox: {
      settings: (orgId) => request(`${org(orgId)}/sandbox-settings`),
      saveSettings: (orgId, input) => request(`${org(orgId)}/sandbox-settings`, { method: "PUT", json: input }),
      computer: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/computer`),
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
    },
    devices: {
      list: (orgId) => request(`${org(orgId)}/devices`),
      updateComputer: (orgId, machineId, input) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}`, { method: "PATCH", json: input }),
      removeComputer: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}`, { method: "DELETE" }),
      updatePhone: (orgId, phoneId, input) =>
        request(`${org(orgId)}/devices/phones/${enc(phoneId)}`, { method: "PATCH", json: input }),
      forgetPhone: (orgId, phoneId) => request(`${org(orgId)}/devices/phones/${enc(phoneId)}`, { method: "DELETE" }),
      stopPhone: (orgId, phoneId) => request(`${org(orgId)}/devices/phones/${enc(phoneId)}/stop`, { json: {} }),
      createLink: (orgId, kind) => request(`${org(orgId)}/devices/connect-links`, { json: { kind } }),
      link: (orgId, linkId) => request(`${org(orgId)}/devices/connect-links/${enc(linkId)}`),
      approveRequest: (orgId, requestId, input) =>
        request(`${org(orgId)}/devices/requests/${enc(requestId)}/approve`, { json: input }),
      denyRequest: (orgId, requestId) => request(`${org(orgId)}/devices/requests/${enc(requestId)}/deny`, { json: {} }),
      decideAccess: (orgId, requestId, decision) =>
        request(`${org(orgId)}/devices/access-requests/${enc(requestId)}/decide`, { json: { decision } }),
      deviceWait: (orgId, runId, action) =>
        request(`${org(orgId)}/runs/${enc(runId)}/device-wait`, { json: { action } }),
      startWifiPairing: (orgId, machineId, input) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings`, { json: input }),
      wifiPairing: (orgId, machineId, pairingId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings/${enc(pairingId)}`),
      cancelWifiPairing: (orgId, machineId, pairingId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings/${enc(pairingId)}`, {
          method: "DELETE",
        }),
      lookForPhones: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/phone-looks`, { json: {} }),
      wifiIphones: (orgId, machineId) => request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones`),
      pickIphoneOverWifi: (orgId, machineId, serial) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones/${enc(serial)}`, {
          method: "PUT",
          json: {},
        }),
      startXcodeFix: (orgId, machineId, kind) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`, { json: { kind } }),
      xcodeFix: (orgId, machineId) => request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`),
      cancelXcodeFix: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`, { method: "DELETE" }),
      openXcode: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-open`, { json: {} }),
    },
    machines: {
      list: (orgId) => field("machines", `${org(orgId)}/machines`),
      tabLinkStatus: (orgId) => request(`${org(orgId)}/tab-link`),
      rename: (orgId, machineId, name) =>
        request(`${org(orgId)}/machines/${enc(machineId)}`, {
          method: "PATCH",
          json: { name },
        }),
      remove: (orgId, machineId) => request(`${org(orgId)}/machines/${enc(machineId)}`, { method: "DELETE" }),
      host: (orgId) => nullOn(404, () => request<HostComputer>(`${org(orgId)}/machines/host`)),
      hostOn: (orgId) => request(`${org(orgId)}/machines/host`, { json: {} }),
      computerSetup: (orgId) => request(`${org(orgId)}/computer-setup`),
      device: (userCode) => request(`/api/app/machines/device/${enc(userCode)}`),
      confirmDevice: (orgId, userCode, input) =>
        request(`${org(orgId)}/machines/device/${enc(userCode)}/confirm`, { json: input }),
      denyDevice: (userCode) => request(`/api/app/machines/device/${enc(userCode)}/deny`, { json: {} }),
      reduceAccess: async (orgId, machineId, input) => {
        const out = await request<MachineAccess | { access: MachineAccess }>(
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
        if (action === "start") return request<{ install: CliInstall | null }>(path, { json: { tool } });
        return request<{ install: CliInstall | null }>(`${path}?tool=${enc(tool)}`, {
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
        (await nullOn(404, () => request<DesktopRelease>("/api/desktop/latest", { query: { target, arch } }))) ??
        (await nullOn(404, () => cloud<DesktopRelease>("/api/desktop/latest", { query: { target, arch } }))),
      outages: (orgId) => request(`${org(orgId)}/machines/outages`),
      accountMachines: (orgId) => field("machines", "/api/app/account/machines", { query: { orgId } }),
      links: (orgId) => field("links", `${org(orgId)}/machine-links`),
      link: (orgId, machineId) => field("link", `${org(orgId)}/machine-links`, { json: { machineId } }),
      unlink: (orgId, machineId) => request(`${org(orgId)}/machine-links/${enc(machineId)}`, { method: "DELETE" }),
      queue: (orgId, machineId) => request(`${org(orgId)}/machines/${enc(machineId)}/queue`),
      moveAgents: (orgId, machineId, input) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/move-agents`, { json: input }),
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
      refreshAccountUsage: (orgId) => request(`${org(orgId)}/ai-accounts/refresh`, { json: {} }),
      aiAccounts: (orgId) => request(`${org(orgId)}/ai-accounts`),
      recheckAccount: (orgId, accountId) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/recheck`, { json: {} }),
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
      setAccountPolicy: (orgId, accountId, input: AccountPolicyInput) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/policy`, { method: "PUT", json: input }),
      aiLimits: (orgId) => request(`${org(orgId)}/ai-limits`),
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
    },
    apps: {
      consent: (requestId) => request(`/api/app/authorize/${enc(requestId)}`),
      decide: (requestId, input) => request(`/api/app/authorize/${enc(requestId)}`, { json: input }),
      list: (orgId, all = false) => request(`${org(orgId)}/apps`, { query: all ? { all: "1" } : {} }),
      disconnect: (orgId, grantId) => request(`${org(orgId)}/apps/${enc(grantId)}`, { method: "DELETE" }),
      createToken: (orgId, input) => request(`${org(orgId)}/tokens`, { json: input }),
      revokeToken: (orgId, grantId) => request(`${org(orgId)}/tokens/${enc(grantId)}`, { method: "DELETE" }),
    },
    integrationApps: {
      list: (orgId) => field("apps", `${org(orgId)}/integration-apps`),
      create: (orgId, input) => request(`${org(orgId)}/integration-apps`, { json: input }),
      update: (orgId, appId, input) =>
        request(`${org(orgId)}/integration-apps/${enc(appId)}`, {
          method: "PATCH",
          json: input,
        }),
      newToken: (orgId, appId) => request(`${org(orgId)}/integration-apps/${enc(appId)}/token`, { json: {} }),
      revokeToken: (orgId, appId) =>
        field("app", `${org(orgId)}/integration-apps/${enc(appId)}/token`, {
          method: "DELETE",
        }),
      newWebhookSecret: (orgId, appId) =>
        request(`${org(orgId)}/integration-apps/${enc(appId)}/webhook-secret`, { json: {} }),
      remove: (orgId, appId) => request(`${org(orgId)}/integration-apps/${enc(appId)}`, { method: "DELETE" }),
    },
    skills: {
      list: (orgId) => field("skills", `${org(orgId)}/skills`),
      get: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}`),
      create: (orgId, input) => request(`${org(orgId)}/skills`, { json: input }),
      draftTaught: (orgId, input, signal) => request(`${org(orgId)}/skills/teach/draft`, { json: input, signal }),
      saveTaught: (orgId, input) => request(`${org(orgId)}/skills/teach`, { json: input }),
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
      update: (orgId, id, patch) => request(`${org(orgId)}/skills/${enc(id)}`, { method: "PATCH", json: patch }),
      reimport: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/reimport`, { json: {} }),
      remove: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}`, { method: "DELETE" }),
      forAgent: (orgId, agentId) => field("skills", `${org(orgId)}/agents/${enc(agentId)}/skills`),
      setForAgent: (orgId, agentId, skills) =>
        field("skills", `${org(orgId)}/agents/${enc(agentId)}/skills`, {
          method: "PUT",
          json: { skills },
        }),
      learned: (orgId, agentId) => field("skills", `${org(orgId)}/agents/${enc(agentId)}/learned-skills`),
      revert: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/revert`, { json: {} }),
      restore: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/restore`, { json: {} }),
      updateFromSource: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/update`, { json: {} }),
      approveUpdate: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/update/approve`, { json: {} }),
      dismissUpdate: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/update/dismiss`, { json: {} }),
      reopenUpdate: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/update/reopen`, { json: {} }),
      undoUpdate: (orgId, id) => request(`${org(orgId)}/skills/${enc(id)}/update/undo`, { json: {} }),
      settings: (orgId) => request(`${org(orgId)}/skill-settings`),
      saveSettings: (orgId, input) => request(`${org(orgId)}/skill-settings`, { method: "PUT", json: input }),
      draftFromRun: (orgId, runId) => request(`${org(orgId)}/runs/${enc(runId)}/skill-draft`),
      saveFromRun: (orgId, runId, input) => request(`${org(orgId)}/runs/${enc(runId)}/skill`, { json: input ?? {} }),
    },
    access: {
      get: (orgId, agentId, options) => request(`${org(orgId)}/agents/${enc(agentId)}/access${othersQuery(options)}`),
      set: (orgId, agentId, input, options) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/access${othersQuery(options)}`, {
          method: "PUT",
          json: input,
        }),
    },
    invites: {
      createLink: (orgId, choices) => request(`${org(orgId)}/invite-links`, { json: choices ?? {} }),
      editLink: (orgId, linkId, choices) =>
        request(`${org(orgId)}/invite-links/${enc(linkId)}`, { method: "PATCH", json: choices }),
      links: (orgId) => field("links", `${org(orgId)}/invite-links`),
      turnOff: (orgId, linkId) => request(`${org(orgId)}/invite-links/${enc(linkId)}`, { method: "DELETE" }),
      renewLink: (orgId, linkId) => request(`${org(orgId)}/invite-links/${enc(linkId)}/renew`, { json: {} }),
      sendCode: (token, input, humanCheck) =>
        request(`/api/app/invitations/${enc(token)}/code`, {
          json: input,
          headers: humanCheckHeaders(humanCheck),
        }),
      checkCode: (token, input) => request(`/api/app/invitations/${enc(token)}/code/check`, { json: input }),
      ask: (token, input) => request(`/api/app/invitations/${enc(token)}/requests`, { json: input }),
      requestNew: (token) => request(`/api/app/invitations/${enc(token)}/request-new`, { json: {} }),
      claim: (token, key) =>
        nullOn(404, () => request<JoinClaim>(`/api/app/invitations/${enc(token)}/requests/claim`, { json: { key } })),
    },
    joinRequests: {
      list: (orgId) => field("requests", `${org(orgId)}/join-requests`),
      approve: (orgId, id, roleIds, start) =>
        request(`${org(orgId)}/join-requests/${enc(id)}/approve`, {
          json: { roleIds: roleIds ?? [], ...start },
        }),
      deny: (orgId, id, reason) =>
        request(`${org(orgId)}/join-requests/${enc(id)}/deny`, { json: reason ? { reason } : {} }),
      suggest: (orgId, input) => request(`${org(orgId)}/join-requests/suggest`, { json: input }),
      mine: (orgId) => field("suggestions", `${org(orgId)}/join-requests/mine`),
      cancel: (orgId, id) => request(`${org(orgId)}/join-requests/${enc(id)}`, { method: "DELETE" }),
    },
    storage: {
      get: (orgId) => request(`${org(orgId)}/storage`),
      test: (orgId, input) => request(`${org(orgId)}/storage/test`, { json: input }),
      save: (orgId, input) => request(`${org(orgId)}/storage`, { method: "PUT", json: input }),
      migrate: (orgId) => request(`${org(orgId)}/storage/migrate`, { json: {} }),
      migration: (orgId) => request(`${org(orgId)}/storage/migration`),
    },
    artifacts: {
      list: async (orgId, filters = {}) =>
        (await request<ArtifactPage>(`${org(orgId)}/artifacts`, { query: artifactQuery(filters) })).artifacts,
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
      blockPipelineApprove: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/pipeline/approve`, { json: input }),
      blockPipelineExecute: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/pipeline/execute`, { json: input }),
      blockAct: (orgId, id, act) => request(`${org(orgId)}/blocks/${enc(id)}/acts/${enc(act)}`, { method: "POST" }),
      setBlockState: (orgId, id, version, values) =>
        request(`${org(orgId)}/blocks/${enc(id)}/state`, { method: "PUT", json: { version, values } }),
      drawBlock: (orgId, id, version, name, options) =>
        request(`${org(orgId)}/blocks/${enc(id)}/draw`, { json: { version, name, options } }),
      exportPanorama: (orgId, id, version, name) =>
        request(`${org(orgId)}/blocks/${enc(id)}/panorama`, { json: { version, name } }),
      pressBlock: (orgId, id, input) =>
        request(`${org(orgId)}/blocks/${enc(id)}/press`, {
          json: input,
        }),
      poll: (orgId, id) => request(`${org(orgId)}/polls/${enc(id)}`),
      vote: (orgId, id, options) =>
        request(`${org(orgId)}/polls/${enc(id)}/vote`, { method: "PUT", json: { options } }),
      choices: (orgId, id) => request(`${org(orgId)}/choices/${enc(id)}`),
      answerChoices: (orgId, id, picks, clientId, others) =>
        request(`${org(orgId)}/choices/${enc(id)}/answer`, {
          json: { picks, clientId, ...(others ? { others } : {}) },
        }),
      versions: (orgId, id) => field("versions", `${org(orgId)}/artifacts/${enc(id)}/versions`),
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
        return files.upload<ArtifactDetail>(`${org(orgId)}/artifacts/files`, form, "POST", options);
      },
      uploadBatch: (orgId, list, options = {}) => {
        const form = new FormData();
        for (const file of list) form.append("file", file, file.name);
        if (options.channelId) form.append("channelId", options.channelId);
        if (options.threadId) form.append("threadId", options.threadId);
        if (options.reviewId) form.append("reviewId", options.reviewId);
        return files.upload<{ artifacts: ArtifactDetail[] }>(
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
      approvals: (orgId, id) => field("approvals", `${org(orgId)}/artifacts/${enc(id)}/approvals`),
      approve: (orgId, id, version, approved) =>
        field("approvals", `${org(orgId)}/artifacts/${enc(id)}/approvals/${enc(String(version))}`, {
          method: approved ? "PUT" : "DELETE",
          json: {},
        }),
      approvedDeliveries: (orgId, channelId) => request(`${org(orgId)}/channels/${enc(channelId)}/approved-deliveries`),
      uploadVersion: (orgId, id, file, options = {}) => {
        const form = new FormData();
        form.append("file", file, file.name);
        if (options.note) form.append("note", options.note);
        return files.upload<ArtifactDetail>(`${org(orgId)}/artifacts/${enc(id)}/files`, form);
      },
      fileBlob: (orgId, id, version) =>
        files.blob(`${org(orgId)}/artifacts/${enc(id)}/file${version ? `?version=${version}` : ""}`),
      create: (orgId, input) => request(`${org(orgId)}/artifacts`, { json: input }),
      update: (orgId, id, input) => request(`${org(orgId)}/artifacts/${enc(id)}/versions`, { json: input }),
      setSharing: (orgId, id, sharing) =>
        request(`${org(orgId)}/artifacts/${enc(id)}/sharing`, { method: "PUT", json: sharing }),
      remove: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}`, { method: "DELETE" }),
      trash: async (orgId) => {
        // The server answers `{ files }`.
        const res = await request<{ files?: TrashedArtifact[]; artifacts?: TrashedArtifact[] } | TrashedArtifact[]>(
          `${org(orgId)}/artifacts-trash`,
        );
        return Array.isArray(res) ? res : (res.files ?? res.artifacts ?? []);
      },
      restore: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/restore`, { json: {} }),
      purge: (orgId, id) => request(`${org(orgId)}/artifacts-trash/${enc(id)}`, { method: "DELETE" }),
      folders: (orgId) => request(`${org(orgId)}/drive-folders`),
      createFolder: (orgId, input) => request(`${org(orgId)}/drive-folders`, { json: input }),
      updateFolder: (orgId, id, patch) =>
        request(`${org(orgId)}/drive-folders/${enc(id)}`, { method: "PATCH", json: patch }),
      removeFolder: (orgId, id) => request(`${org(orgId)}/drive-folders/${enc(id)}`, { method: "DELETE" }),
      file: (orgId, ids, folderId) => field("artifacts", `${org(orgId)}/drive/file`, { json: { ids, folderId } }),
      keepDraft: (orgId, id) => request(`${org(orgId)}/artifacts/${enc(id)}/draft`, { method: "DELETE" }),
    },
    issues: {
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
      create: (orgId, input) => request(`${org(orgId)}/issues`, { json: input }),
      update: (orgId, id, patch) => request(`${org(orgId)}/issues/${enc(id)}`, { method: "PATCH", json: patch }),
      delete: (orgId, id) => request(`${org(orgId)}/issues/${enc(id)}`, { method: "DELETE" }),
      share: (orgId, id) => request(`${org(orgId)}/issues/${enc(id)}/share`, { method: "POST" }),
      setAudience: (orgId, id, audience) =>
        request(`${org(orgId)}/issues/${enc(id)}/audience`, { method: "PUT", json: audience }),
      setCriterion: (orgId, id, criterionId, done) =>
        request(`${org(orgId)}/issues/${enc(id)}/criteria/${enc(criterionId)}`, {
          method: "PUT",
          json: { done },
        }),
      activity: (orgId, id) => field("activity", `${org(orgId)}/issues/${enc(id)}/activity`),
      consultations: (orgId, id) => field("consultations", `${org(orgId)}/issues/${enc(id)}/consultations`),
      comment: (orgId, id, text, attachmentIds) =>
        request(`${org(orgId)}/issues/${enc(id)}/comments`, {
          json: { text, ...(attachmentIds?.length ? { attachmentIds } : {}) },
        }),
      askAgent: (orgId, id, agentId) => request(`${org(orgId)}/issues/${enc(id)}/ask-agent`, { json: { agentId } }),
      clearStalled: (orgId, issueIds, cleared) =>
        field("issues", `${org(orgId)}/issues/clear-stalled`, { json: { issueIds, cleared } }),
      conversation: (orgId, id) => request(`${org(orgId)}/issues/${enc(id)}/conversation`, { method: "POST" }),
      fromMessage: (orgId, messageId) => request(`${org(orgId)}/messages/${enc(messageId)}/issue`, { json: {} }),
      columns: (orgId) => field("columns", `${org(orgId)}/issue-columns`),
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
      projects: (orgId) => request(`${org(orgId)}/issue-projects`),
      createProject: (orgId, input) => request(`${org(orgId)}/issue-projects`, { json: input }),
      updateProject: (orgId, projectId, patch) =>
        request(`${org(orgId)}/issue-projects/${enc(projectId)}`, { method: "PATCH", json: patch }),
      deleteProject: (orgId, projectId) =>
        request(`${org(orgId)}/issue-projects/${enc(projectId)}`, { method: "DELETE" }),
    },
    dashboards: createDashboardsApi(request),
    kanban: createKanbanApi(request, files),
    marketplace: createMarketplaceApi(request),
    localApps: createLocalAppsApi(request),
    crm: createCrmApi(request, files),
    calibration: createCalibrationApi(request),
    sendChecks: createSendChecksApi(request),
    scrollTests: createScrollTestsApi(request),
    cliMcps: createCliMcpsApi(request),
    media: {
      overview: (orgId) => request(`${org(orgId)}/media`),
      generations: (orgId, mine) =>
        field("generations", `${org(orgId)}/media/generations`, {
          query: mine ? { mine: "1" } : {},
        }),
      generation: (orgId, id) => field("generation", `${org(orgId)}/media/generations/${enc(id)}`),
      uploadRef: async (orgId, file) => {
        const form = new FormData();
        form.append("file", file, file instanceof File ? file.name : "ref");
        return files.upload<MediaRef>(`${org(orgId)}/media/refs`, form);
      },
      driveRef: (orgId, artifactId) => request(`${org(orgId)}/media/refs/drive`, { json: { artifactId } }),
      quote: (orgId, input) => field("credits", `${org(orgId)}/media/quote`, { json: input }),
      generate: (orgId, input) =>
        request(`${org(orgId)}/media/generations`, {
          json: input,
        }),
      topup: (orgId, pack, returnTo) =>
        request(`${org(orgId)}/media/topups`, {
          json: { pack, ...(returnTo ? { returnTo } : {}) },
        }),
      topupStatus: (orgId, id) => request(`${org(orgId)}/media/topups/${enc(id)}`),
    },
    proactivity: {
      get: (orgId) => request<ProactivityView>(`${org(orgId)}/me/proactivity`),
      update: (orgId, patch) =>
        request<ProactivityView>(`${org(orgId)}/me/proactivity`, { method: "PATCH", json: patch }),
      act: (orgId, input) => request<ProactivityView>(`${org(orgId)}/me/proactivity/actions`, { json: input }),
    },
    dougCentral: {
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
    },
    wallet: {
      view: (orgId) => request(`${org(orgId)}/wallet`),
      setService: (orgId, serviceId, on) =>
        request(`${org(orgId)}/wallet/services/${enc(serviceId)}`, { method: "PUT", json: { on } }),
      history: (orgId) => request(`${org(orgId)}/wallet/history`),
    },
    dev: ((): NonNullable<HttpApi["dev"]> => {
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
        activateT3: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge/t3/activate`, { json: {} }),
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
        answerPending: (orgId, missionId, sessionId, input) =>
          request(`${one(orgId, missionId)}/bridge/sessions/t3/${enc(sessionId)}/answer`, {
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
    })(),
    aiGovernance: {
      inventory: (orgId) => request(`${org(orgId)}/ai-governance/inventory`),
      system: (orgId, agentId) => request(`${org(orgId)}/ai-governance/agents/${enc(agentId)}`),
      questionnaire: (orgId) => request(`${org(orgId)}/ai-governance/questionnaire`),
      assessments: (orgId, agentId) => request(`${org(orgId)}/ai-governance/agents/${enc(agentId)}/assessments`),
      assess: (orgId, agentId, input) =>
        request(`${org(orgId)}/ai-governance/agents/${enc(agentId)}/assessments`, {
          json: input,
        }),
      oversight: (orgId, months) =>
        request(`${org(orgId)}/ai-governance/oversight${months ? `?months=${months}` : ""}`),
      dataFlows: (orgId, months) =>
        request(`${org(orgId)}/ai-governance/data-flows${months ? `?months=${months}` : ""}`),
      reviews: (orgId) => request(`${org(orgId)}/ai-governance/access-reviews`),
      openReview: (orgId) => request(`${org(orgId)}/ai-governance/access-reviews`, { json: {} }),
      review: (orgId, reviewId) => request(`${org(orgId)}/ai-governance/access-reviews/${enc(reviewId)}`),
      refreshReview: (orgId, reviewId) =>
        request(`${org(orgId)}/ai-governance/access-reviews/${enc(reviewId)}/refresh`, {
          json: {},
        }),
      cancelReview: (orgId, reviewId) =>
        request(`${org(orgId)}/ai-governance/access-reviews/${enc(reviewId)}/cancel`, {
          json: {},
        }),
      closeReview: (orgId, reviewId) =>
        request(`${org(orgId)}/ai-governance/access-reviews/${enc(reviewId)}/close`, {
          json: {},
        }),
      decide: (orgId, itemId, decision) =>
        request(`${org(orgId)}/ai-governance/access-review-items/${enc(itemId)}`, {
          method: "PUT",
          json: { decision },
        }),
      decideBatch: (orgId, reviewId, input) =>
        request(`${org(orgId)}/ai-governance/access-reviews/${enc(reviewId)}/decide-batch`, {
          json: input,
        }),
      setCadence: (orgId, everyMonths) =>
        request(`${org(orgId)}/ai-governance/access-review-cadence`, {
          method: "PUT",
          json: { everyMonths },
        }),
      incidents: (orgId) => request(`${org(orgId)}/ai-governance/incidents`),
      fileIncident: (orgId, input) => request(`${org(orgId)}/ai-governance/incidents`, { json: input }),
      updateIncident: (orgId, incidentId, input) =>
        request(`${org(orgId)}/ai-governance/incidents/${enc(incidentId)}`, {
          method: "PATCH",
          json: input,
        }),
    },
    portal: {
      overview: (orgId) => request(`${org(orgId)}/portal`),
      board: (orgId, client) => request(`${org(orgId)}/portal/clients/${enc(client)}`),
      createCard: (orgId, input) => field("card", `${org(orgId)}/portal/cards`, { json: input }),
      updateCard: (orgId, cardId, input) =>
        field("card", `${org(orgId)}/portal/cards/${enc(cardId)}`, {
          method: "PATCH",
          json: input,
        }),
      moveCardStage: (orgId, cardId, input) =>
        request(`${org(orgId)}/portal/cards/${enc(cardId)}/stage`, { json: input }),
      cardHistory: (orgId, cardId) => request(`${org(orgId)}/portal/cards/${enc(cardId)}/history`),
      deleteCard: (orgId, cardId) => request(`${org(orgId)}/portal/cards/${enc(cardId)}`, { method: "DELETE" }),
      send: (orgId, input) => field("job", `${org(orgId)}/portal/send`, { json: input }),
      job: (orgId, jobId) => field("job", `${org(orgId)}/portal/jobs/${enc(jobId)}`),
      deleteItem: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}`, { method: "DELETE" }),
      archiveItem: (orgId, client, itemId, reason) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/archive`, {
          json: reason ? { reason } : {},
        }),
      restoreItem: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/restore`, { json: {} }),
      archived: (orgId, client) => request(`${org(orgId)}/portal/clients/${enc(client)}/archived`),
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
      plan: (orgId, client) => request(`${org(orgId)}/portal/clients/${enc(client)}/plan`),
      mine: (orgId) => request(`${org(orgId)}/portal/mine`),
      pipeline: (orgId) => request(`${org(orgId)}/portal/pipeline`),

      history: (orgId, client, itemId) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(itemId)}/history`),

      toSchedule: (orgId) => request(`${org(orgId)}/portal/to-schedule`),
      tasks: (orgId) => field("tasks", `${org(orgId)}/portal/tasks`),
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
      deleteList: (orgId, listId) => request(`${org(orgId)}/portal/lists/${enc(listId)}`, { method: "DELETE" }),
      labels: (orgId) => field("labels", `${org(orgId)}/portal/labels`),
      createLabel: (orgId, input) => field("label", `${org(orgId)}/portal/labels`, { json: input }),
      updateLabel: (orgId, labelId, change) =>
        field("label", `${org(orgId)}/portal/labels/${enc(labelId)}`, {
          method: "PATCH",
          json: change,
        }),
      deleteLabel: (orgId, labelId) => request(`${org(orgId)}/portal/labels/${enc(labelId)}`, { method: "DELETE" }),
      setClientColor: (orgId, client, color) =>
        request(`${org(orgId)}/portal/clients/${enc(client)}/color`, { method: "PUT", json: { color } }),
      clientSettings: (orgId) => request(`${org(orgId)}/portal/client-settings`),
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
      clients: async (orgId) => request<PortalClientsList>(`${org(orgId)}/portal-clients`),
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
      brandSettings: (orgId) => request<PortalBrandSettings>(`${org(orgId)}/portal-brand`),
      saveBrand: async (orgId, brand) => {
        await request(`${org(orgId)}/portal-brand`, { method: "PUT", json: brand });
      },
      noticeSettings: async (orgId) =>
        request<{ number: string | null; numbers: PortalNoticeNumber[] }>(`${org(orgId)}/portal-notices`),
      setNoticeNumber: async (orgId, number) => {
        await request(`${org(orgId)}/portal-notices`, { method: "PUT", json: { number } });
      },
      markPublished: async (orgId, client, item, input = {}) => {
        await request(`${org(orgId)}/portal/clients/${enc(client)}/items/${enc(item)}/published`, {
          method: "POST",
          json: input,
        });
      },
    },
    live: createLiveApi(request, { upload: files.upload, base }),
    missions: ((): HttpApi["missions"] => {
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
        eligibleAgents: (orgId) => field("agents", `${org(orgId)}/missions/eligible-agents`),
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
        create: (orgId, input) => request(`${org(orgId)}/missions`, { json: input }),
        get: (orgId, missionId) => request(one(orgId, missionId)),
        ofThread: (orgId, threadId) => request(`${org(orgId)}/threads/${enc(threadId)}/mission`),
        threadTasks: (orgId, threadId) => field("tasks", `${org(orgId)}/threads/${enc(threadId)}/tasks`),
        control: (orgId, missionId, action) => request(`${one(orgId, missionId)}/${action}`, { json: {} }),
        close: (orgId, missionId, input) => request(`${one(orgId, missionId)}/close`, { json: input }),
        retryWorktree: (orgId, missionId) => request(`${one(orgId, missionId)}/worktree/retry`, { json: {} }),
        message: (orgId, missionId, text) => request(`${one(orgId, missionId)}/messages`, { json: { text } }),
        participants: (orgId, missionId) => request(`${one(orgId, missionId)}/participants`),
        setParticipant: (orgId, missionId, userId, role, existing) =>
          existing
            ? request<MissionParticipants>(`${one(orgId, missionId)}/participants/${enc(userId)}`, {
                method: "PATCH",
                json: { role },
              })
            : request<MissionParticipants>(`${one(orgId, missionId)}/participants`, { json: { userId, role } }),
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
    })(),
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
    wiki: {
      tree: (orgId) => field("pages", `${org(orgId)}/wiki/pages`),
      get: (orgId, slug) => request(`${org(orgId)}/wiki/pages/${enc(slug)}`),
      search: (orgId, q) => field("pages", `${org(orgId)}/wiki/search`, { query: { q } }),
      create: (orgId, input) => request(`${org(orgId)}/wiki/pages`, { json: input }),
      update: (orgId, slug, input) => request(`${org(orgId)}/wiki/pages/${enc(slug)}`, { method: "PUT", json: input }),
      rename: (orgId, slug, title) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/rename`, { json: { title } }),
      history: (orgId, slug) => field("versions", `${org(orgId)}/wiki/pages/${enc(slug)}/history`),
      version: (orgId, slug, version) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/versions/${version}`),
      graph: (orgId) => request(`${org(orgId)}/wiki/graph`),
      move: (orgId, slug, folder) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/move`, { json: { folder } }),
      lock: (orgId, slug, locked) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/lock`, { json: { locked } }),
      pin: (orgId, slug, pinned) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/pin`, { json: { pinned } }),
      audience: (orgId, slug, access) =>
        request(`${org(orgId)}/wiki/pages/${enc(slug)}/audience`, { method: "PUT", json: access }),
      folderAudience: (orgId, folder) => request(`${org(orgId)}/wiki/folder-audience?folder=${enc(folder)}`),
      setFolderAudience: (orgId, folder, access) =>
        request(`${org(orgId)}/wiki/folder-audience`, { method: "PUT", json: { folder, ...access } }),
      remove: async (orgId, slug) => {
        await request<void>(`${org(orgId)}/wiki/pages/${enc(slug)}`, { method: "DELETE" });
      },
      removeMany: (orgId, target) => request(`${org(orgId)}/wiki/bulk/delete`, { json: target }),
      trash: (orgId) => field("pages", `${org(orgId)}/wiki/pages`, { query: { deleted: "true" } }),
      restoreMany: (orgId, ids) => request(`${org(orgId)}/wiki/trash/restore`, { json: { ids } }),
      purge: (orgId, ids) => request(`${org(orgId)}/wiki/trash/purge`, { json: ids ? { ids } : {} }),
      setAgents: (orgId, ids, agentIds) =>
        request(`${org(orgId)}/wiki/bulk/agents`, { method: "PUT", json: { ids, agentIds } }),
      context: (orgId, slug, on) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/context`, { json: { on } }),
      reads: (orgId) => request(`${org(orgId)}/wiki/reads`),
      import: (orgId, input) => request(`${org(orgId)}/wiki/import`, { json: input }),
      githubNotes: (orgId, url) => files.blob(`${org(orgId)}/wiki/import/github?url=${enc(url)}`),
      append: (orgId, slug, input) => request(`${org(orgId)}/wiki/pages/${enc(slug)}/append`, { json: input }),
    },
    agenda: {
      get: (orgId, range) => request<Agenda>(`${org(orgId)}/agenda`, { query: range }),
      plan: (orgId, moves) => request<void>(`${org(orgId)}/agenda/plan`, { method: "PUT", json: { moves } }),
      create: (orgId, input) => request<{ id: string; number: number }>(`${org(orgId)}/agenda/tasks`, { json: input }),
      stopRepeat: (orgId, issueId) =>
        request<void>(`${org(orgId)}/agenda/tasks/${enc(issueId)}/repeat`, { method: "DELETE" }),
      link: (orgId, eventId) => request<{ url: string }>(`${org(orgId)}/agenda/events/${enc(eventId)}/link`),
    },
    calendar: {
      range: (orgId, from, to) => request(`${org(orgId)}/calendar`, { query: { from, to } }),
      create: (orgId, input) => request(`${org(orgId)}/calendar/events`, { json: input }),
      confirmProposal: (orgId, id) => request(`${org(orgId)}/calendar/proposals/${enc(id)}/confirm`, { json: {} }),
      dismissProposal: (orgId, id) => request(`${org(orgId)}/calendar/proposals/${enc(id)}/dismiss`, { json: {} }),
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
    },
    customConnectors: {
      list: (orgId, options) => field("servers", `${org(orgId)}/connectors/custom${othersQuery(options)}`),
      connect: (orgId, input) => request(`${org(orgId)}/connectors/custom`, { json: input }),
      refresh: (orgId, serverId) => request(`${org(orgId)}/connectors/custom/${enc(serverId)}/refresh`, { json: {} }),
      saveTools: (orgId, serverId, input) =>
        request(`${org(orgId)}/connectors/custom/${enc(serverId)}/tools`, {
          method: "PUT",
          json: input,
        }),
      disconnect: (orgId, serverId) =>
        request(`${org(orgId)}/connectors/custom/${enc(serverId)}`, { method: "DELETE" }),
    },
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
    repositories: {
      get: (orgId, agentId) => field("repositories", `${org(orgId)}/agents/${enc(agentId)}/repositories`),
      set: (orgId, agentId, repositories) =>
        field("repositories", `${org(orgId)}/agents/${enc(agentId)}/repositories`, {
          method: "PUT",
          json: { repositories },
        }),
      merge: (orgId, agentId) => field("repositories", `${org(orgId)}/agents/${enc(agentId)}/merge-repositories`),
      setMerge: (orgId, agentId, repositories) =>
        field("repositories", `${org(orgId)}/agents/${enc(agentId)}/merge-repositories`, {
          method: "PUT",
          json: { repositories },
        }),
    },
    scopes: {
      get: (orgId, agentId) => field("scopes", `${org(orgId)}/agents/${enc(agentId)}/scopes`),
      set: (orgId, agentId, grants) =>
        field("scopes", `${org(orgId)}/agents/${enc(agentId)}/scopes`, {
          method: "PUT",
          json: { scopes: grants },
        }),
    },
  } satisfies FeatureApiContract;
}

type FeatureApiContract = { [K in keyof HttpApi]?: Partial<NonNullable<HttpApi[K]>> };
