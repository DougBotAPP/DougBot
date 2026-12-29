import { createCrmApi } from "../../crm/api";
import { createDashboardsApi } from "../../dashboards/api";
import { createKanbanApi } from "../../kanban/api";
import { createLocalAppsApi } from "../../local-apps/api";
import { createMarketplaceApi } from "../../marketplace/api";
import type { HttpApi } from "../client";
import { enc } from "../http";
import type { Agenda, MissionParticipants } from "../types";
import { type FeatureApiContract, type FeatureApiDeps, makeField, org } from "./shared";

export function createWorkFeatures({ request, files }: FeatureApiDeps) {
  const field = makeField(request);
  return {
    dashboards: createDashboardsApi(request),
    kanban: createKanbanApi(request, files),
    marketplace: createMarketplaceApi(request),
    localApps: createLocalAppsApi(request),
    crm: createCrmApi(request, files),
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
  } satisfies FeatureApiContract;
}
