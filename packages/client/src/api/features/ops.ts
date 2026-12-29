import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import type { ProactivityView } from "@dougbot/ui/proactivity";
import { humanCheckHeaders } from "../../lib/human-check";
import { createSendChecksApi } from "../../send-checks/api";
import { enc } from "../http";
import type {
  AgentInboxItem,
  BugReportDesk,
  CompanyRequestPage,
  FeedbackFile,
  GifKey,
  ImportedFile,
  JevCourtesy,
  JevKey,
  JoinClaim,
  SpeechKey,
} from "../types";
import { type FeatureApiContract, type FeatureApiDeps, makeField, org, othersQuery } from "./shared";

export function createOpsFeatures({ request, files, nullOn }: FeatureApiDeps) {
  const field = makeField(request);
  return {
    sendChecks: createSendChecksApi(request),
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
    wallet: {
      view: (orgId) => request(`${org(orgId)}/wallet`),
      setService: (orgId, serviceId, on) =>
        request(`${org(orgId)}/wallet/services/${enc(serviceId)}`, { method: "PUT", json: { on } }),
      history: (orgId) => request(`${org(orgId)}/wallet/history`),
    },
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
    proactivity: {
      get: (orgId) => request<ProactivityView>(`${org(orgId)}/me/proactivity`),
      update: (orgId, patch) =>
        request<ProactivityView>(`${org(orgId)}/me/proactivity`, { method: "PATCH", json: patch }),
      act: (orgId, input) => request<ProactivityView>(`${org(orgId)}/me/proactivity/actions`, { json: input }),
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
    access: {
      get: (orgId, agentId, options) => request(`${org(orgId)}/agents/${enc(agentId)}/access${othersQuery(options)}`),
      set: (orgId, agentId, input, options) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/access${othersQuery(options)}`, {
          method: "PUT",
          json: input,
        }),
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
