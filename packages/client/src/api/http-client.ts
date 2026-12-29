import type { ChatPrefs } from "../lib/chat-look";
import type { DougCentralDay, DougCentralTaskRef } from "../lib/doug-central-day";
import type { CentralCouncil, CouncilBoard } from "../lib/doug-council";
import { humanCheckHeaders } from "../lib/human-check";
import { withoutTrailingSlashes } from "../lib/server";
import { getRealtimeSeedHooks } from "../realtime/seed-hooks";
import { auditFilters } from "./audit-query";
import type { HttpApi } from "./client";
import {
  ApiError,
  ASK_AGAIN_MS,
  createFileRequester,
  createRequester,
  enc,
  type Requester,
  type TransportOptions,
} from "./http";
import type { featureFactories } from "./http-client-features";
import type * as Api from "./types";

const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;

export const HEALTH_PATH = "/api/health";

const downloadQuery = (values: object) => {
  const params = new URLSearchParams(Object.entries(values).filter((e): e is [string, string] => !!e[1]));
  return params.size ? `?${params}` : "";
};

const threadQuery = (f: Api.ThreadFilters & { unreadOnly?: boolean }) => ({
  tab: f.tab,
  unreadOnly: f.unreadOnly ? "true" : undefined,
  channelId: f.channelId,
  agentId: f.agentId,
  needsYou: f.needsYou ? "true" : undefined,
  mine: f.mine ? "true" : undefined,
  q: f.q?.trim() || undefined,
  cursor: f.cursor,
  limit: f.limit,
});

export interface FeatureApiDeps {
  request: Requester;
  files: ReturnType<typeof createFileRequester>;
  base: string;
  nullOn: <T>(status: number, run: () => Promise<T>) => Promise<T | null>;
  fetch?: TransportOptions["fetch"];
}

type Factories = ReturnType<typeof featureFactories>;
type MethodMap = Record<string, (...args: unknown[]) => unknown>;
type Namespace = keyof Factories & keyof HttpApi;
// Loading a feature always returns a promise. All other methods (notably attachment URLs),
// and anything missing from the deferred implementation, must be present at startup.
type Eager<K extends Namespace, Methods = NonNullable<HttpApi[K]>> = {
  [P in keyof Methods as P extends keyof ReturnType<Factories[K]>
    ? NonNullable<Methods[P]> extends (...args: never[]) => Promise<unknown>
      ? never
      : P
    : P]-?: NonNullable<Methods[P]>;
};

function lazyNamespace<K extends Namespace>(
  load: () => Promise<Factories>,
  name: K,
  ...[sync]: keyof Eager<K> extends never ? [] : [Eager<K>]
): HttpApi[K] {
  let cache: Map<string, unknown> | undefined;
  let methods: MethodMap | undefined;
  return new Proxy((sync ?? {}) as object, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      cache ??= new Map();
      let fn = cache.get(prop);
      if (!fn) {
        fn = (...args: unknown[]) =>
          load().then((all) => {
            methods ??= all[name]() as MethodMap;
            const impl = methods[prop];
            if (typeof impl !== "function") throw new TypeError(`Unknown API method ${String(name)}.${prop}`);
            return impl(...args);
          });
        cache.set(prop, fn);
      }
      return fn;
    },
  }) as unknown as HttpApi[K];
}

/**
 * The real backend: `/api/health` and `/api/app/*` (apps/server/src/routes/app).
 * Core/boot namespaces and methods stay eager while non-boot namespaces/methods load on demand.
 */
/**
 * `dmSurface`: `chrome` in the browser extension's side panel, whose conversations with agents are its own
 * (docs/adr/doug-0078-browser-extension.md, addendum 2026-12-18): its DM list and the DMs it opens are those.
 */
export function createHttpApi(options: TransportOptions & { dmSurface?: "chrome" } = {}): HttpApi {
  const dmSurface = options.dmSurface;
  const request = createRequester(options);
  const files = createFileRequester(options);
  const base = withoutTrailingSlashes(options.baseUrl ?? "");
  const nullOn = async <T>(status: number, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ApiError && error.status === status) return null;
      throw error;
    }
  };
  // Share transport for simultaneous picker reads only. A refetch after dispatch always starts a fresh read.
  type Lists = Map<string, Api.ChannelMember[]>;
  type Batch = { ids: string[]; done: Promise<Lists | null> };
  const pending = new Map<string, { reads: Map<string, Promise<Api.ChannelMember[]>>; batch?: Batch }>();
  const members: HttpApi["chat"]["members"] = async (orgId, channelId, together) => {
    const single = async () =>
      (await request<{ members: Api.ChannelMember[] }>(`${org(orgId)}/channels/${enc(channelId)}/members`)).members;
    if (!together || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(channelId))
      return single();
    const id = channelId.toLowerCase();
    let turn = pending.get(orgId);
    if (!turn) {
      turn = { reads: new Map() };
      pending.set(orgId, turn);
      queueMicrotask(() => pending.delete(orgId));
    }
    const existing = turn.reads.get(id);
    if (existing) return existing;
    if (!turn.batch || turn.batch.ids.length === 100) {
      const ids: string[] = [];
      const done = Promise.resolve().then(async () => {
        if (ids.length === 1) return null;
        // A server from before the multi-channel read still serves individual lists.
        const data = await nullOn(404, () =>
          request<{ lists: { channelId: string; members: Api.ChannelMember[] }[] }>(`${org(orgId)}/channel-members`, {
            query: { ids: ids.join(",") },
          }),
        );
        return data && new Map(data.lists.map((l) => [l.channelId, l.members]));
      });
      turn.batch = { ids, done };
    }
    turn.batch.ids.push(id);
    // Keep each unavailable channel's own error and never cache it as an empty list.
    const read = turn.batch.done.then((lists) => lists?.get(id) ?? single());
    turn.reads.set(id, read);
    return read;
  };
  let featuresPromise: Promise<Factories> | null = null;
  const loadFeatures = () => {
    featuresPromise ??= import("./http-client-features")
      .then((m) => m.featureFactories({ request, files, base, nullOn, fetch: options.fetch }))
      .catch((error) => {
        // Only a failed load can be tried again. Never repeat an API request here.
        featuresPromise = null;
        throw error;
      });
    return featuresPromise;
  };

  return {
    system: lazyNamespace(loadFeatures, "system", {
      health: async () => {
        try {
          return await request<Api.Health>(HEALTH_PATH);
        } catch (error) {
          // 503 still carries the edition; anything else: assume Cloud.
          if (error instanceof ApiError) return { status: "degraded", version: "", edition: "cloud" };
          throw error;
        }
      },
      instance: () => request<Api.Instance>("/api/instance"),
      androidLatest: () => nullOn(404, () => request<Api.AndroidLatest>("/api/android/latest")),
      legal: () => request<Api.LegalFacts>("/api/app/legal"),
      telemetry: () => nullOn(404, () => request<Api.ServerTelemetry>("/api/app/telemetry")),
      reportVitals: (report) => request<void>("/api/app/client-vitals", { method: "POST", json: report }),
      serverUpdate: () => nullOn(404, () => request<Api.ServerUpdate>("/api/app/server-update")),
    }),
    account: lazyNamespace(loadFeatures, "account", {
      authConfig: () => request<Api.AuthConfig>("/api/app/auth-config"),
      signInOptions: (input, humanCheck) =>
        request<Api.SignInOptions>("/api/app/sign-in-options", { json: input, headers: humanCheckHeaders(humanCheck) }),
      me: () => nullOn(401, () => request<Api.Me>("/api/app/me", { askAgainAfterMs: ASK_AGAIN_MS })),
      unread: () =>
        nullOn(401, () =>
          request<{ organizations: { orgId: string; unread: number; waiting: number }[] }>("/api/app/me/unread"),
        ),
      deviceAccounts: async () =>
        (await nullOn(404, () => request<{ accounts: Api.DeviceAccount[] }>("/api/app/device-accounts")))?.accounts ??
        [],
      switchDeviceAccount: (userId) =>
        request<void>("/api/app/device-accounts/switch", { method: "POST", json: { userId } }),
      signOutDeviceAccount: (userId) =>
        request<{ signedIn: boolean }>("/api/app/device-accounts/sign-out", {
          method: "POST",
          json: userId ? { userId } : {},
        }),
      updateMe: (input) => request<void>("/api/app/me", { method: "PATCH", json: input }),
      setWorkArea: (area) => request<void>("/api/app/me/work-area", { method: "PUT", json: { area } }),
    }),
    push: lazyNamespace(loadFeatures, "push", {
      webKey: async () =>
        (await nullOn(404, () => request<{ publicKey: string }>("/api/app/push/web")))?.publicKey ?? null,
      register: (input) => request<void>("/api/app/push/devices", { json: input }),
      unregister: (token) => request<void>("/api/app/push/devices/forget", { json: { token } }),
      stale: async (ids) => (await request<{ stale: string[] }>("/api/app/push/stale", { json: { ids } })).stale,
    }),
    orgs: lazyNamespace(loadFeatures, "orgs", {
      get: (orgId) => request<Api.Organization>(org(orgId)),
      boot: (orgId, parts) =>
        request<Api.WorkspaceBoot>(`${org(orgId)}/boot`, {
          query: { parts: parts?.length ? parts.join(",") : undefined, surface: dmSurface },
          askAgainAfterMs: ASK_AGAIN_MS,
        }),
      members: async (orgId) => (await request<{ members: Api.Member[] }>(`${org(orgId)}/members`)).members,
      people: async (orgId) => (await request<{ people: Api.Person[] }>(`${org(orgId)}/people`)).people,
      limits: (orgId) => request<Api.WorkspaceLimits>(`${org(orgId)}/limits`),
      sidebarView: async (orgId) => (await request<{ view: Api.SidebarView }>(`${org(orgId)}/me/sidebar/view`)).view,
      patchSidebarLayout: async (orgId, layout) =>
        (await request<{ view: Api.SidebarView }>(`${org(orgId)}/me/sidebar/view`, { method: "PATCH", json: layout }))
          .view,
      setSidebarView: async (orgId, view) =>
        (await request<{ view: Api.SidebarView }>(`${org(orgId)}/me/sidebar/view`, { method: "PUT", json: { view } }))
          .view,
      updateMe: (orgId, input) => request<Api.Person>(`${org(orgId)}/me`, { method: "PATCH", json: input }),
      setStatus: (orgId, input) => request<Api.Person>(`${org(orgId)}/me/status`, { method: "PUT", json: input }),
      setStart: (orgId, input) => request<Api.StartChoice>(`${org(orgId)}/me/start`, { method: "PUT", json: input }),
      setShowActivity: async (orgId, show) =>
        (await request<{ show: boolean }>(`${org(orgId)}/me/activity`, { method: "PUT", json: { show } })).show,
      setAgentStyle: async (orgId, style) =>
        (await request<{ style: Api.AgentStyle }>(`${org(orgId)}/me/agent-style`, { method: "PUT", json: { style } }))
          .style,
      setChatPrefs: (orgId, patch) => request<ChatPrefs>(`${org(orgId)}/me/chat`, { method: "PUT", json: patch }),
      previewInvitation: (token) =>
        nullOn(404, () => request<Api.InvitationPreview>(`/api/app/invitations/${enc(token)}`)),
      invitationState: (token) =>
        nullOn(404, () => request<Api.InvitationState>(`/api/app/invitations/${enc(token)}/state`)),
      acceptInvitation: (token, mail) =>
        request<{ orgId: string }>(
          `/api/app/invitations/${enc(token)}/accept${mail ? `?${new URLSearchParams({ mail })}` : ""}`,
          { json: {} },
        ),
      billingLink: (orgId, from, returnTo, plan) =>
        request<{ url: string; expiresAt: string }>(`${org(orgId)}/billing-link`, {
          json: { from, returnTo, ...(plan ? { plan } : {}) },
        }),
      peopleUsageCsvUrl: (orgId, period = {}) => `${base}${org(orgId)}/usage/people.csv${downloadQuery(period)}`,
      usageRunsCsvUrl: (orgId, query) => `${base}${org(orgId)}/usage/runs/export${downloadQuery(query) || "?"}`,
      auditExportUrl: (orgId, query = {}) =>
        `${base}${org(orgId)}/audit/export${downloadQuery({ format: query.format, ...auditFilters(query) })}`,
      auditEvidencePackUrl: (orgId, { from, to, locale }) => {
        const qs = new URLSearchParams({ from, to, ...(locale ? { locale } : {}) });
        return `${base}${org(orgId)}/audit/evidence-pack?${qs}`;
      },
    }),
    agents: lazyNamespace(loadFeatures, "agents", {
      list: async (orgId) => (await request<{ agents: Api.Agent[] }>(`${org(orgId)}/agents`)).agents,
      former: async (orgId) => (await request<{ agents: Api.FormerAgent[] }>(`${org(orgId)}/former-agents`)).agents,
      statuses: async (orgId) => (await request<{ agents: Api.AgentStatus[] }>(`${org(orgId)}/agent-status`)).agents,
      models: () => request<{ models: Api.Model[]; defaultModel: string }>("/api/app/models"),
      refreshModels: () =>
        request<{ models: Api.Model[]; defaultModel: string }>("/api/app/models/refresh", { json: {} }),
      aiStatus: (orgId) => request<Api.AiStatus>(`${org(orgId)}/ai-status`),
      usage: async (orgId) => {
        const res = await nullOn(403, () => request<{ usage: Api.AgentUsage[] }>(`${org(orgId)}/usage`));
        return res ? res.usage : null;
      },
      activeRuns: async (orgId, channelId) => {
        const askedAt = Date.now();
        const res = await nullOn(404, () =>
          request<{ runs: Api.ActiveRun[]; consults?: Api.OpenConsult[] }>(
            `${org(orgId)}/channels/${enc(channelId)}/active-runs`,
          ),
        );
        // What the agents working here haven't read yet ("lê na próxima pausa" after a reload).
        if (res) getRealtimeSeedHooks().reconcileRuns?.(channelId, res.runs, askedAt);
        // Questions agents asked from here still out (the "asking…" line after a reload).
        if (res?.consults) getRealtimeSeedHooks().publishConsults?.(channelId, res.consults, askedAt);
        return res ? res.runs : null;
      },
      detail: (orgId, agentId) => request<Api.AgentDetail>(`${org(orgId)}/agents/${enc(agentId)}`),
      credentials: async (orgId) =>
        (await request<{ credentials: Api.Credential[] }>(`${org(orgId)}/credentials`)).credentials,
      brain: (orgId, agentId, scope) =>
        request<Api.AgentBrain>(`${org(orgId)}/agents/${enc(agentId)}/brain${scope ? `?scope=${scope}` : ""}`),
      channels: async (orgId, agentId) =>
        (await request<{ channels: Api.AgentChannel[] }>(`${org(orgId)}/agents/${enc(agentId)}/channels`)).channels,
    }),
    chat: lazyNamespace(loadFeatures, "chat", {
      channels: async (orgId) => (await request<{ channels: Api.Channel[] }>(`${org(orgId)}/channels`)).channels,
      categories: async (orgId) =>
        (await request<{ categories: Api.ChannelCategory[] }>(`${org(orgId)}/channel-categories`)).categories,
      roster: async (orgId, channelId) =>
        (await request<{ members: Api.RosterMember[] }>(`${org(orgId)}/channels/${enc(channelId)}/roster`)).members,
      members,
      messages: async (orgId, channelId, options = {}) => {
        const path = `${org(orgId)}/channels/${enc(channelId)}/messages`;
        const include = options.onCards ? "cards" : undefined;
        const query = {
          threadId: options.threadId,
          before: options.before,
          after: options.after,
          limit: options.limit,
          include,
        };
        const { messages, cards } = await request<{ messages: Api.Message[]; cards?: Api.MessageCards }>(path, {
          query,
          askAgainAfterMs: ASK_AGAIN_MS,
        });
        getRealtimeSeedHooks().seedMessages?.(channelId, messages);
        if (cards) options.onCards?.(cards);
        return messages;
      },
      post: async (orgId, channelId, input) => {
        const message = await request<Api.Message>(`${org(orgId)}/channels/${enc(channelId)}/messages`, {
          json: input,
        });
        getRealtimeSeedHooks().seedMessages?.(channelId, [message]);
        return message;
      },
    }),
    dms: {
      list: async (orgId) =>
        (await request<{ dms: Api.DirectMessage[] }>(`${org(orgId)}/dms`, { query: { surface: dmSurface } })).dms,
      mostTalked: (orgId) => request<{ talked: string[]; recent: string[] }>(`${org(orgId)}/me/most-talked-agents`),
      tabs: (orgId, agentId) =>
        request<{ tabs: Api.DmTab[] }>(`${org(orgId)}/dms/${enc(agentId)}/tabs`, { query: { surface: dmSurface } }),
      open: (orgId, target, tabId) =>
        request<{ channelId: string; dm?: Api.DirectMessage }>(`${org(orgId)}/dms`, {
          json: "agentId" in target ? { ...target, surface: dmSurface, tabId } : target,
        }),
      markRead: (orgId, channelId) => request<void>(`${org(orgId)}/channels/${enc(channelId)}/read`, { json: {} }),
      reads: async (orgId, channelId) =>
        (await request<{ reads: Api.DmRead[] }>(`${org(orgId)}/channels/${enc(channelId)}/reads`)).reads,
    },
    threads: lazyNamespace(loadFeatures, "threads", {
      list: (orgId, filters = {}) => request<Api.ThreadPage>(`${org(orgId)}/threads`, { query: threadQuery(filters) }),
      inChannel: (orgId, channelId, filters = {}) =>
        request<Api.ThreadPage>(`${org(orgId)}/channels/${enc(channelId)}/threads`, { query: threadQuery(filters) }),
      get: (orgId, threadId) => request<Api.ThreadInfo>(`${org(orgId)}/threads/${enc(threadId)}`),
    }),
    notifications: lazyNamespace(loadFeatures, "notifications", {
      list: (orgId, query = {}) =>
        request<Api.NotificationPage>(`${org(orgId)}/notifications`, {
          query: { filter: query.filter, cursor: query.cursor, limit: query.limit },
        }),
      count: (orgId) => request<Api.NotificationCount>(`${org(orgId)}/notifications/count`),
      waiting: (orgId, channelId) => request<Api.WaitingList>(`${org(orgId)}/waiting`, { query: { channelId } }),
      read: (orgId, id, read) =>
        request<Api.AppNotification>(`${org(orgId)}/notifications/${enc(id)}/read`, { json: { read } }),
      done: (orgId, id, done) =>
        request<Api.AppNotification>(`${org(orgId)}/notifications/${enc(id)}/done`, { json: { done } }),
      snooze: (orgId, id, until) =>
        request<Api.AppNotification>(`${org(orgId)}/notifications/${enc(id)}/snooze`, { json: { until } }),
      reply: (orgId, id, text) =>
        request<Api.RoutineAlertReplyResult>(`${org(orgId)}/notifications/${enc(id)}/reply`, { json: { text } }),
    }),
    actions: lazyNamespace(loadFeatures, "actions"),
    actionCards: lazyNamespace(loadFeatures, "actionCards"),
    agentForYou: lazyNamespace(loadFeatures, "agentForYou"),
    pins: lazyNamespace(loadFeatures, "pins"),
    safety: lazyNamespace(loadFeatures, "safety"),
    threadFollows: lazyNamespace(loadFeatures, "threadFollows"),
    reads: lazyNamespace(loadFeatures, "reads"),
    working: lazyNamespace(loadFeatures, "working"),
    mail: lazyNamespace(loadFeatures, "mail", {
      inboxAttachmentUrl: (orgId, agentId, messageId, index) =>
        `${base}${org(orgId)}/agents/${enc(agentId)}/mailbox/messages/${enc(messageId)}/attachments/${index}`,
    }),
    databases: lazyNamespace(loadFeatures, "databases"),
    browser: lazyNamespace(loadFeatures, "browser"),
    browserProfiles: lazyNamespace(loadFeatures, "browserProfiles"),
    desktop: lazyNamespace(loadFeatures, "desktop"),
    vault: lazyNamespace(loadFeatures, "vault"),
    sessions: lazyNamespace(loadFeatures, "sessions"),
    phoneCalls: lazyNamespace(loadFeatures, "phoneCalls", {
      recordingUrl: (orgId, callId) => `${base}${org(orgId)}/phone-calls/${enc(callId)}/recording`,
    }),
    meetings: lazyNamespace(loadFeatures, "meetings"),
    studio: lazyNamespace(loadFeatures, "studio"),
    videoReviews: lazyNamespace(loadFeatures, "videoReviews", {
      videoUrl: (orgId, reviewId, version, opts = {}) =>
        `${base}${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/video${opts.original ? "?quality=original" : ""}`,
      pageUrl: (orgId, reviewId, version, page, opts) => {
        const w = opts?.w && opts.w > 0 ? `?w=${Math.round(opts.w)}` : "";
        return `${base}${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/pages/${page}${w}`;
      },
      pagesZipUrl: (orgId, reviewId, version, opts) => {
        const name = opts?.name ? `?name=${encodeURIComponent(opts.name)}` : "";
        return `${base}${org(orgId)}/video-reviews/${enc(reviewId)}/versions/${version}/pages.zip${name}`;
      },
    }),
    whatsapp: lazyNamespace(loadFeatures, "whatsapp"),
    gifs: lazyNamespace(loadFeatures, "gifs"),
    youtube: {
      video: (orgId, videoId) => request<Api.YouTubeVideo>(`${org(orgId)}/youtube/${enc(videoId)}`),
    },
    reminders: lazyNamespace(loadFeatures, "reminders"),
    roles: lazyNamespace(loadFeatures, "roles"),
    agentGroups: lazyNamespace(loadFeatures, "agentGroups"),
    imports: lazyNamespace(loadFeatures, "imports", { exportUrl: (orgId) => `${base}${org(orgId)}/export` }),
    fixedIp: lazyNamespace(loadFeatures, "fixedIp"),
    houseAi: lazyNamespace(loadFeatures, "houseAi"),
    liveVoice: lazyNamespace(loadFeatures, "liveVoice"),
    voice: lazyNamespace(loadFeatures, "voice"),
    approvals: lazyNamespace(loadFeatures, "approvals", {
      googleDocPictureUrl: (orgId, id, artifactId) =>
        `${base}${org(orgId)}/approvals/${enc(id)}/google-doc/pictures/${enc(artifactId)}`,
    }),
    connectors: lazyNamespace(loadFeatures, "connectors"),
    carry: lazyNamespace(loadFeatures, "carry"),
    githubApp: lazyNamespace(loadFeatures, "githubApp"),
    search: lazyNamespace(loadFeatures, "search"),
    memory: lazyNamespace(loadFeatures, "memory"),
    sandbox: lazyNamespace(loadFeatures, "sandbox"),
    devices: lazyNamespace(loadFeatures, "devices"),
    machines: lazyNamespace(loadFeatures, "machines"),
    apps: lazyNamespace(loadFeatures, "apps"),
    integrationApps: lazyNamespace(loadFeatures, "integrationApps"),
    skills: lazyNamespace(loadFeatures, "skills"),
    access: lazyNamespace(loadFeatures, "access"),
    invites: lazyNamespace(loadFeatures, "invites"),
    joinRequests: lazyNamespace(loadFeatures, "joinRequests"),
    storage: lazyNamespace(loadFeatures, "storage"),
    artifacts: lazyNamespace(loadFeatures, "artifacts", {
      fileUrl: (orgId, id, opts = {}) => {
        const params = new URLSearchParams();
        if (opts.version) params.set("version", String(opts.version));
        if (opts.format) params.set("format", opts.format);
        if (opts.name) params.set("name", opts.name);
        const qs = params.toString();
        return `${base}${org(orgId)}/artifacts/${enc(id)}/file${qs ? `?${qs}` : ""}`;
      },
      pictureUrl: (orgId, id, opts) => {
        const params = new URLSearchParams({ size: opts.size });
        if (opts.version) params.set("version", String(opts.version));
        return `${base}${org(orgId)}/artifacts/${enc(id)}/picture?${params.toString()}`;
      },
    }),
    issues: lazyNamespace(loadFeatures, "issues"),
    dashboards: lazyNamespace(loadFeatures, "dashboards"),
    kanban: lazyNamespace(loadFeatures, "kanban"),
    marketplace: lazyNamespace(loadFeatures, "marketplace"),
    localApps: lazyNamespace(loadFeatures, "localApps"),
    crm: lazyNamespace(loadFeatures, "crm"),
    calibration: lazyNamespace(loadFeatures, "calibration"),
    sendChecks: lazyNamespace(loadFeatures, "sendChecks"),
    scrollTests: lazyNamespace(loadFeatures, "scrollTests"),
    cliMcps: lazyNamespace(loadFeatures, "cliMcps"),
    media: lazyNamespace(loadFeatures, "media"),
    wallet: lazyNamespace(loadFeatures, "wallet"),
    dev: lazyNamespace(loadFeatures, "dev"),
    proactivity: lazyNamespace(loadFeatures, "proactivity"),
    dougCentral: lazyNamespace(loadFeatures, "dougCentral", {
      audioUrl: (orgId) => `${base}/api/app/doug-central/briefing/${enc(orgId)}/audio`,
    }),
    dougCouncil: {
      read: () => request<CouncilBoard>("/api/app/doug-central/councils"),
      start: (input) => request<CentralCouncil>("/api/app/doug-central/councils", { json: input }),
      cancel: (id) =>
        request<CentralCouncil>(`/api/app/doug-central/councils/${enc(id)}/cancel`, { method: "POST", json: {} }),
    },
    dougCentralDay: {
      read: (from, to) => request<DougCentralDay>("/api/app/doug-central/day", { query: { from, to } }),
      completeTask: ({ orgId, id }) =>
        request<DougCentralTaskRef>("/api/app/doug-central/tasks/complete", { json: { orgId, id } }),
    },
    aiGovernance: lazyNamespace(loadFeatures, "aiGovernance"),
    portal: lazyNamespace(loadFeatures, "portal", {
      pictureUrl: (orgId, fileId) => `${base}${org(orgId)}/portal/pictures/${enc(fileId)}`,
      noteFileUrl: (orgId, noteId, fileId) => `${base}${org(orgId)}/portal/notes/${enc(noteId)}/files/${enc(fileId)}`,
    }),
    live: lazyNamespace(loadFeatures, "live", {
      assetUrl: (orgId, fileId, assetId) => `${base}${org(orgId)}/artifacts/${enc(fileId)}/assets/${enc(assetId)}`,
      previewMediaUrl: (orgId, fileId, name, version) =>
        `${base}${org(orgId)}/artifacts/${enc(fileId)}/preview/media/${enc(name)}${version ? `?version=${version}` : ""}`,
    }),
    missions: lazyNamespace(loadFeatures, "missions"),
    routines: lazyNamespace(loadFeatures, "routines"),
    wiki: lazyNamespace(loadFeatures, "wiki"),
    agenda: lazyNamespace(loadFeatures, "agenda"),
    calendar: lazyNamespace(loadFeatures, "calendar"),
    customConnectors: lazyNamespace(loadFeatures, "customConnectors"),
    questions: lazyNamespace(loadFeatures, "questions"),
    secrets: lazyNamespace(loadFeatures, "secrets"),
    signatures: lazyNamespace(loadFeatures, "signatures"),
    proposals: lazyNamespace(loadFeatures, "proposals"),
    repositories: lazyNamespace(loadFeatures, "repositories"),
    scopes: lazyNamespace(loadFeatures, "scopes"),
  };
}
