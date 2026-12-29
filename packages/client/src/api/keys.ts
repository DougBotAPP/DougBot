import { CancelledError, hashKey, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { Me, ScreenKind } from "./types";

// Keep the literal tuple types and segment order used by prefix invalidations and persisted snapshots.
const orgKey =
  <R extends string>(resource: R) =>
  (orgId: string) =>
    ["org", orgId, resource] as const;
const orgSection =
  <R extends string, S extends string>(resource: R, section: S) =>
  (orgId: string) =>
    ["org", orgId, resource, section] as const;
const byId =
  <R extends string>(resource: R) =>
  (orgId: string, id: string) =>
    ["org", orgId, resource, id] as const;
const sectionById =
  <R extends string, S extends string>(resource: R, section: S) =>
  (orgId: string, id: string) =>
    ["org", orgId, resource, section, id] as const;
const itemSection =
  <R extends string, S extends string>(resource: R, section: S) =>
  (orgId: string, id: string) =>
    ["org", orgId, resource, id, section] as const;

const companyLists = ["companies", "list"] as const;

/** React Query keys. Everything under ["org", orgId] is dropped when switching organizations. */
export const keys = {
  health: ["health"] as const,
  instance: ["instance"] as const,
  legal: ["legal"] as const,
  telemetry: ["telemetry"] as const,
  /** The installation's update (ADR doug-0063), not a workspace's. */
  serverUpdate: ["server-update"] as const,
  jev: ["jev"] as const,
  /** The installation's GIPHY key (ADR 0091), not a workspace's: it stays when switching organizations. */
  gifKey: ["gif-key"] as const,
  /** The company requests the installation's owner reads (`/api/app/companies`), a page at a time. */
  companyLists,
  companyRequests: (query: string) => [...companyLists, query] as const,
  companyRequest: (id: string) => ["companies", "request", id] as const,
  speechKey: ["speech-key"] as const,
  authConfig: ["auth-config"] as const,
  me: ["me"] as const,
  accountDeletion: ["account-deletion"] as const,
  phoneSignIn: ["phone-sign-in"] as const,
  /** The server's Web Push key (ADR 0071); `null` = Web Push off on this server. */
  webPushKey: ["push", "web-key"] as const,
  models: ["models"] as const,
  /** A YouTube link's video for its card (docs/adr/doug-0150-youtube-cards.md). */
  youtube: byId("youtube"),
  invitation: (token: string) => ["invitation", token] as const,
  invitationState: (token: string) => ["invitation", token, "state"] as const,
  org: (orgId: string) => ["org", orgId] as const,
  boot: orgKey("boot"),
  members: orgKey("members"),
  /** The workspace's roles (ADR 0085). */
  roles: orgKey("roles"),
  /** Under `members`: someone joining or leaving refreshes it too. */
  limits: orgSection("members", "limits"),
  invitations: orgKey("invitations"),
  agents: orgKey("agents"),
  /** Live voice with GPT-Live (ADR doug-0006): whether it works here. */
  liveVoice: orgKey("live-voice"),
  houseAi: orgKey("house-ai"),
  /** Doug Wallet (docs/adr/doug-0135-doug-wallet.md): the same as `walletKeys.all`. */
  wallet: orgKey("wallet"),
  fixedIp: orgKey("fixed-ip"),
  phoneLine: orgKey("phone-line"),
  /** A conversation's live voice room (its Join banner). */
  liveRoom: byId("live-room"),
  /** Set whole by every change; read again on the `agent.groups` org event. */
  agentGroups: orgKey("agent-groups"),
  /** Under `agents`: archiving or deleting one refreshes both. */
  formerAgents: orgSection("agents", "former"),
  /** An agent's proposal of a new agent, by its card's message (ADR 0081). */
  agentProposal: byId("agent-proposal"),
  actionCard: byId("action-card"),
  teamTemplates: byId("team-templates"),
  /** The Doug team's card, apart from the gallery (docs/adr/doug-0030-time-doug.md); under `teamTemplates`. */
  dougTemplate: itemSection("team-templates", "doug"),
  /** The workspace's brand ("Sua marca", docs/adr/doug-0030-time-doug.md), with the tones in each language. */
  brand: byId("brand"),
  team: orgKey("team"),
  credentials: orgKey("credentials"),
  /** Under `credentials`: a key added, rotated or removed refreshes it too. */
  aiStatus: orgSection("credentials", "ai-status"),
  usage: orgKey("usage"),
  channels: orgKey("channels"),
  /** Under `channels`: archiving one, or bringing one back, refreshes both. */
  archivedChannels: orgSection("channels", "archived"),
  channelCard: itemSection("channel", "card"),
  messageCard: itemSection("message", "card"),
  idRef: byId("ref"),
  channelCategories: orgKey("channel-categories"),
  channelMembers: itemSection("channel", "members"),
  channelPermissions: itemSection("channel", "permissions"),
  messages: itemSection("channel", "messages"),
  /** A channel's older pages loaded on scroll-up: outside the channel's key, which holds only message lists. */
  olderPages: byId("older-pages"),
  thread: (orgId: string, channelId: string, rootId: string) =>
    ["org", orgId, "channel", channelId, "thread", rootId] as const,
  approvals: orgKey("approvals"),
  approval: byId("approvals"),
  catalog: ["connector-catalog"] as const,
  connections: orgKey("connections"),
  carrySources: orgKey("carry-sources"),
  agentTwins: byId("agent-twins"),
  separateOperation: orgKey("separate-operation"),
  instinct: orgKey("instinct"),
  xReplies: orgKey("x-replies"),
  commonInstructions: orgKey("common-instructions"),
  memoryReview: orgKey("memory-review"),
  channelLead: orgKey("channel-lead"),
  githubApp: orgKey("github-app"),
  githubRepos: orgKey("github-repositories"),
  githubAccess: orgKey("github-access"),
  agentRepos: itemSection("agent", "repositories"),
  agentMergeRepos: itemSection("agent", "merge-repositories"),
  customServers: orgKey("custom-servers"),
  scopes: itemSection("agent", "scopes"),
  /** What the agent runs without asking ("Aprovar sempre"). */
  approvalCovers: orgKey("approval-covers"),
  rightHandApprovals: orgKey("right-hand-approvals"),
  approvalRules: itemSection("agent", "approval-rules"),
  runs: itemSection("agent", "runs"),
  /** Whether the agent has a run going now (its newest running run, if any). */
  runningRuns: (orgId: string, agentId: string) => ["org", orgId, "agent", agentId, "runs", "running"] as const,
  run: byId("run"),
  runSkillDraft: itemSection("run", "skill-draft"),
  /** The questions agents asked other agents from a conversation (drawn inside the replies that asked). */
  consultations: itemSection("channel", "consultations"),
  /** Under `consultations`: reloading the list reloads an open one too. */
  consultation: (orgId: string, channelId: string, consultationId: string) =>
    ["org", orgId, "channel", channelId, "consultations", consultationId] as const,
  agentDetail: itemSection("agent", "detail"),
  agentPictures: itemSection("agent", "pictures"),
  agentBrain: itemSection("agent", "brain"),
  /** Every single agent's reads (its page, its brain). */
  agentPages: orgKey("agent"),
  aiAccounts: orgKey("ai-accounts"),
  /** Under `aiAccounts`: whatever refreshes the accounts refreshes their limits' alerts too. */
  aiLimits: orgSection("ai-accounts", "limits"),
  /** Under `aiAccounts`: surgical AI plans cockpit view. */
  aiCockpit: orgSection("ai-accounts", "cockpit"),
  accountLogin: (orgId: string, machineId: string, loginId: string) =>
    ["org", orgId, "machine", machineId, "account-login", loginId] as const,
  agentChannels: itemSection("agent", "channels"),
  settings: orgKey("settings"),
  overview: orgKey("overview"),
  people: orgKey("people"),
  agentStatus: orgKey("agent-status"),
  /** Under `agentStatus`: an `agent.status` event refetches it too. */
  usageQueue: sectionById("agent-status", "usage-queue"),
  ronda: sectionById("routines", "ronda"),
  sectorPills: byId("sector-pills"),
  allInvitations: orgSection("invitations", "all"),
  /** Under `invitations`: an approval (which may invite) refreshes the pending list too. */
  joinRequests: orgSection("invitations", "join-requests"),
  mySuggestions: orgSection("invitations", "suggestions"),
  inviteLinks: orgSection("invitations", "links"),
  workResults: orgKey("work-results"),
  usageReport: orgKey("usage-report"),
  composioUsage: orgKey("usage-composio"),
  audit: (orgId: string, query: object) => ["org", orgId, "audit", query] as const,
  /** The usage views; an agent's sits under it, so one invalidation refreshes both. */
  planUsage: orgKey("plan-usage"),
  agentPlanUsage: sectionById("plan-usage", "agent"),
  usageCaps: orgKey("usage-caps"),
  /** Settings › Governance (docs/adr/doug-0136-guardrails-and-governance.md); the rules list sits under it. */
  governance: orgKey("governance"),
  orgApprovalRules: orgSection("governance", "approval-rules"),
  /** The data catalog and the 15 protocols (docs/adr/doug-0152-data-foundation.md), under the overview's key. */
  dataFoundation: orgSection("governance", "data-foundation"),
  dataCatalog: orgSection("governance", "data-catalog"),
  agentUsageCaps: sectionById("usage-caps", "agent"),
  /** Uso › Pessoas and a person's month (ADR 0141); one invalidation refreshes both. */
  peopleUsage: (orgId: string, period: object = {}) => ["org", orgId, "people-usage", period] as const,
  personUsage: sectionById("people-usage", "person"),
  personLimits: orgSection("people-usage", "limits"),
  teamWeek: orgKey("team-week"),
  platformKey: orgKey("platform-key"),
  roster: itemSection("channel", "roster"),
  /** All the agents' memories, for the workspace's map. */
  orgMemories: orgKey("memories"),
  teamMemories: orgKey("team-memories"),
  strategies: orgKey("strategies"),
  memory: itemSection("agent", "memory"),
  /** Under `memory`: invalidating an agent's memories also refreshes "O que sabe sobre você". */
  memoryAboutMe: (orgId: string, agentId: string) => ["org", orgId, "agent", agentId, "memory", "me"] as const,
  agentForYou: itemSection("agent", "for-you"),
  proposals: orgKey("proposals"),
  /** The ones still waiting (under `proposals`: what refreshes the list refreshes them). */
  openProposals: orgSection("proposals", "open"),
  /** A chat card's rows (under `proposals`: deciding any refreshes it too). */
  cardProposals: (orgId: string, ids: string[]) => ["org", orgId, "proposals", "card", ids.join(",")] as const,
  dms: orgKey("dms"),
  /** The tabs open with an agent (`GET …/dms/{agentId}/tabs`), by its DM; with no DM, every agent's. */
  dmTabs: (orgId: string, ...dm: [userId: string, channelId: string | undefined] | []) =>
    ["org", orgId, "dm-tabs", ...dm] as const,
  mostTalkedAgents: orgKey("most-talked-agents"),
  dmReads: byId("dmReads"),
  storage: orgKey("storage"),
  artifacts: orgKey("artifacts"),
  sandbox: orgKey("sandbox"),
  sandboxSettings: orgSection("sandbox", "settings"),
  computer: sectionById("sandbox", "computer"),
  /** Every agent's computer view (prefix of `computer`). */
  computers: orgSection("sandbox", "computer"),
  agentSecrets: byId("agent-secrets"),
  machines: orgKey("machines"),
  tabLinkStatus: orgKey("tab-link"),
  /** A computer's CLI MCP servers (not under `machines`: a computer's events don't run its CLIs again). */
  machineMcps: byId("machine-mcps"),
  /** Devices (under `machines`: every computer event refetches them too). */
  devices: orgSection("machines", "devices"),
  /** Under `devices`: a phone picked over Wi-Fi leaves the offer when the list refetches. */
  wifiIphones: (orgId: string, machineId: string) => ["org", orgId, "machines", "devices", "wifi", machineId] as const,
  xcodeFix: (orgId: string, machineId: string) => ["org", orgId, "machines", "devices", "xcode", machineId] as const,
  cliInstall: (orgId: string, machineId: string, tool: string) =>
    ["org", orgId, "machines", "cli-install", machineId, tool] as const,
  connectLink: (orgId: string, linkId: string) => ["org", orgId, "machines", "devices", "link", linkId] as const,
  /** Under `machines`: a computer that changes refreshes what a new agent could think with. */
  brainMachines: orgSection("machines", "brains"),
  /** Settings › Integrations (ADR 0251). */
  integrationApps: orgKey("integration-apps"),
  /** What a new agent starts thinking with (ADR 0094). */
  newAgentSetup: orgKey("agent-setup"),
  /** What a setup would do to each agent (`sig`: the setup and the agents, as JSON). */
  setupPreview: byId("setup-preview"),
  /** The server's own computer here (under `machines`: a machines refetch refreshes it too). */
  hostComputer: orgSection("machines", "host"),
  /** Offline computers agents wait for (under `machines`: a machines refetch refreshes it too). */
  machineOutages: orgSection("machines", "outages"),
  accountMachines: orgSection("machines", "account"),
  machineLinks: orgSection("machines", "links"),
  /** A computer's line (under `machines`); `computer.queue` org events refetch it. */
  machineQueue: sectionById("machines", "queue"),
  /** The workspace's own computer on its way (ADR 0056 §10); `machine.provisioning` events set it. */
  computerSetup: orgKey("computer-setup"),
  /** A computer's device code (`/conectar`): not under an organization, it is picked on that page. */
  machineDevice: (userCode: string) => ["machine-device", userCode] as const,
  /** Settings → AI apps: mine, or the whole workspace's (`all`), both under `apps`. */
  apps: (orgId: string, all = false) => ["org", orgId, "apps", all ? "all" : "mine"] as const,
  /** An app's consent (`/autorizar?req=`): not under an organization, it is picked on that page. */
  appConsent: (requestId: string) => ["app-consent", requestId] as const,
  desktopLatest: (target: string, arch: string) => ["desktop-latest", target, arch] as const,
  artifactBlob: (orgId: string, id: string, version: number) =>
    ["org", orgId, "artifacts", "blob", id, version] as const,
  skills: orgKey("skills"),
  skillUsage: orgSection("skills", "usage"),
  marketplace: orgKey("marketplace"),
  skill: sectionById("skills", "one"),
  skillSettings: orgSection("skills", "settings"),
  computerSkills: (orgId: string, personal: boolean) => ["org", orgId, "skills", "computer", personal] as const,
  agentSkills: sectionById("skills", "agent"),
  learnedSkills: sectionById("skills", "learned"),
  access: orgKey("access"),
  agentAccess: sectionById("access", "agent"),
  issues: orgKey("issues"),
  /** `project`: a project's id, `none`, or "" for every task. */
  issueList: (orgId: string, q: string, project = "") => ["org", orgId, "issues", "list", q, project] as const,
  issue: (orgId: string, number: number) => ["org", orgId, "issues", "one", number] as const,
  issueActivity: sectionById("issues", "activity"),
  issueConsultations: sectionById("issues", "consultations"),
  issueColumns: orgSection("issues", "columns"),
  issueProjects: orgSection("issues", "projects"),
  /** Every thread view and list (prefix): a `thread.updated` refreshes them all. */
  threads: orgKey("threads"),
  threadList: (orgId: string, filters: object) => ["org", orgId, "threads", "list", filters] as const,
  threadInfo: sectionById("threads", "one"),
  /** How many threads I follow have an unread reply (the Threads entry's mark). */
  unreadThreads: orgSection("threads", "unread"),
  unreadTasks: orgSection("issues", "unread"),
  /** Live files whose conversation has a reply I haven't read (ADR 0199): under the Drive's, read again with it. */
  unreadFiles: orgSection("artifacts", "unread"),
  channelThreads: (orgId: string, channelId: string, tab: string) =>
    ["org", orgId, "threads", "channel", channelId, tab] as const,
  /** The messages of a thread's context range (another channel's, or this one's). */
  threadRange: sectionById("threads", "range"),
  /** Every mission read (prefix): a `mission.updated` refreshes what it touches. */
  missions: orgKey("missions"),
  missionList: sectionById("missions", "list"),
  mission: sectionById("missions", "one"),
  /** A mission's reads (decisions, reviews, files, plan, participants): `["…", missionId, part]`. */
  missionPart: (orgId: string, missionId: string, part: string) =>
    ["org", orgId, "missions", "part", missionId, part] as const,
  /** "Quem programa": the AIs of a mission's lead (`missionId`: the ones of a mission that exists). */
  missionAi: (orgId: string, agentId: string, missionId?: string) =>
    ["org", orgId, "missions", "ai", agentId, missionId ?? ""] as const,
  threadMission: sectionById("missions", "thread"),
  threadTasks: sectionById("missions", "tasks"),
  routines: orgKey("routines"),
  routineBrain: sectionById("routines", "brain"),
  routineRuns: sectionById("routines", "runs"),
  routineHook: sectionById("routines", "hook"),
  routineMcpEvents: sectionById("routines", "mcp-events"),
  webhookSetup: sectionById("routines", "webhook"),
  calendar: orgKey("calendar"),
  /** Under the calendar's key: whatever changes the calendar changes my days. */
  agenda: orgSection("calendar", "agenda"),
  agendaFrom: sectionById("calendar", "agenda"),
  calendarRange: (orgId: string, from: string, ...end: [] | [to: string]) =>
    ["org", orgId, "calendar", from, ...end] as const,
  artifactList: (orgId: string, filters: object) => ["org", orgId, "artifacts", "list", filters] as const,
  artifactWeek: (orgId: string, who: string, tz: string) => ["org", orgId, "artifacts", "week", who, tz] as const,
  /** Under the lists: `artifacts.changed` reads it again (docs/adr/doug-0036-drive-folders.md). */
  driveFolders: (orgId: string) => ["org", orgId, "artifacts", "list", "folders"] as const,
  artifact: (orgId: string, id: string, version?: number) =>
    ["org", orgId, "artifacts", "one", id, version ?? "latest"] as const,
  artifactVersions: sectionById("artifacts", "versions"),
  /** Under `artifacts`: any change to the files reads them again (docs/adr/doug-0195-delivery-kit.md). */
  deliveryApprovals: sectionById("artifacts", "approvals"),
  approvedDeliveries: sectionById("artifacts", "approved-deliveries"),
  poll: byId("polls"),
  blockState: (orgId: string, id: string, version: number) => ["org", orgId, "blocks", id, version] as const,
  choices: byId("choices"),
  storageMigration: orgSection("storage", "migration"),
  search: (orgId: string, q: string, kinds: string) => ["org", orgId, "search", q, kinds] as const,
  reactions: byId("reactions"),
  /** Every notification read (prefix): lists per filter and the badge count. */
  notifications: orgKey("notifications"),
  notificationList: sectionById("notifications", "list"),
  notificationCount: orgSection("notifications", "count"),
  /** "Esperando você": under the notifications prefix, so whatever refreshes the inbox refreshes it. */
  waiting: orgSection("notifications", "waiting"),
  noticePrefs: orgKey("notice-prefs"),
  sidebarItems: orgKey("sidebar-items"),
  sidebarOrder: orgKey("sidebar-order"),
  issuesView: orgKey("issues-view"),
  sidebarToolOrder: orgKey("sidebar-tool-order"),
  sidebarView: orgKey("sidebar-view"),
  wiki: orgKey("wiki"),
  wikiTree: orgSection("wiki", "tree"),
  wikiPage: sectionById("wiki", "page"),
  wikiHistory: sectionById("wiki", "history"),
  wikiGraph: orgSection("wiki", "graph"),
  wikiReads: orgSection("wiki", "reads"),
  wikiTrash: orgSection("wiki", "trash"),
  blocks: orgKey("blocks"),
  pins: itemSection("channel", "pins"),
  followUps: itemSection("channel", "follow-ups"),
  /** Every GIF search (prefix): the workspace's rating or its GIFs switch changing refreshes them all (ADR 0091). */
  gifs: orgKey("gifs"),
  /** One search's pages: free text or a category (neither: what is trending), in the person's language. */
  gifSearch: (orgId: string, q: string, category: string | null, lang: string) =>
    ["org", orgId, "gifs", q, category ?? "", lang] as const,
  working: orgKey("working"),
  teamAgenda: (orgId: string, from: string, days: number) => ["org", orgId, "issues", "agenda", from, days] as const,
  taskManager: orgKey("task-manager"),
  taskSteps: sectionById("task-manager", "steps"),
  /** What a conversation used; a thread's sits under its channel's, so one invalidation refreshes both. */
  conversationUsage: (orgId: string, channelId: string, threadId?: string | null) =>
    ["org", orgId, "usage-conversation", channelId, threadId ?? "main"] as const,
  /** Usage run by run in a period, and one run's steps. */
  runsUsage: (orgId: string, query: object) => ["org", orgId, "usage-runs", query] as const,
  runUsage: sectionById("usage-runs", "run"),
  /** Each bot in a conversation and its use over the last seven days. */
  botsUsage: byId("usage-bots"),
  /** Each sidebar section's use today. */
  sectionUsage: orgKey("usage-sections"),
  /** The lab sidebar's sections, by the signature of their keys and channels. */
  sidebarUsage: byId("usage-sidebar"),
  reminders: orgKey("reminders"),
  /** Every mailbox read (prefix). */
  mail: orgKey("mail"),
  mailProviders: orgSection("mail", "providers"),
  mailAccounts: orgSection("mail", "accounts"),
  mailFolders: sectionById("mail", "folders"),
  mailSuggested: sectionById("mail", "suggested"),
  agentMail: sectionById("mail", "agent"),
  /** An agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md); its messages under it. */
  agentInbox: sectionById("mail", "inbox"),
  /** Every database read (prefix). */
  databases: orgKey("databases"),
  databaseList: orgSection("databases", "list"),
  databaseTables: (orgId: string, connectionId: string, database = "") =>
    ["org", orgId, "databases", "tables", connectionId, database] as const,
  serverDatabases: sectionById("databases", "server"),
  agentDatabases: sectionById("databases", "agent"),
  /** The agent browser (ADR 0040): an agent's settings, its open request on each screen, one request (prefix). */
  browser: orgKey("browser"),
  agentBrowser: sectionById("browser", "agent"),
  /** The workspace's browser profiles (ADR 0110). */
  browserProfiles: orgSection("browser", "profiles"),
  /** Everything of the WhatsApp numbers, the prefix `whatsapp.changed` refreshes. */
  whatsapp: orgKey("whatsapp"),
  whatsappOverview: orgSection("whatsapp", "overview"),
  whatsappFunnel: itemSection("whatsapp", "funnel"),
  whatsappChats: (orgId: string, accountId: string, options?: { q?: string; filter?: string }) => {
    const q = options?.q?.trim() || "";
    const filter = options?.filter && options.filter !== "all" ? options.filter : "all";
    return q || filter !== "all"
      ? (["org", orgId, "whatsapp", accountId, "chats", { q, filter }] as const)
      : (["org", orgId, "whatsapp", accountId, "chats"] as const);
  },
  whatsappStickers: itemSection("whatsapp", "stickers"),
  whatsappVoices: orgSection("whatsapp", "voices"),
  whatsappClients: orgSection("whatsapp", "clients"),
  whatsappGroupConfig: sectionById("whatsapp", "group-config"),
  whatsappGroupInfo: sectionById("whatsapp", "group-info"),
  whatsappShares: itemSection("whatsapp", "shares"),
  whatsappBrain: itemSection("whatsapp", "brain"),
  whatsappMessages: (orgId: string, accountId: string, chatId: string) =>
    ["org", orgId, "whatsapp", accountId, "chats", chatId] as const,
  whatsappChatDetails: (orgId: string, accountId: string, chatId: string) =>
    ["org", orgId, "whatsapp", accountId, "chats", chatId, "details"] as const,
  whatsappChatMedia: (orgId: string, accountId: string, chatId: string, tab: string) =>
    ["org", orgId, "whatsapp", accountId, "chats", chatId, "media", tab] as const,
  whatsappAccountFiles: (orgId: string, accountId: string, q = "", limit?: number) => {
    const prefix = ["org", orgId, "whatsapp", accountId, "files"] as const;
    if (limit) return [...prefix, q, limit] as const;
    return q ? ([...prefix, q] as const) : prefix;
  },
  whatsappQuickReplies: (orgId: string, accountId?: string | null) =>
    ["org", orgId, "whatsapp", "quick-replies", accountId ?? "all"] as const,
  /** Everything of the Vault (ADR 0144), the prefix `vault.changed` refreshes. */
  vault: orgKey("vault"),
  /** The Vault as this person sees it: items (never a value), connections, sources. */
  vaultOverview: orgSection("vault", "overview"),
  /** One item with its recent uses. */
  vaultItem: sectionById("vault", "item"),
  agentBrowserHandoff: (orgId: string, agentId: string, screen: ScreenKind = "browser") =>
    ["org", orgId, "browser", "agent", agentId, "handoff", screen] as const,
  agentBrowserControl: (orgId: string, agentId: string, screen: ScreenKind = "browser") =>
    ["org", orgId, "browser", "agent", agentId, "control", screen] as const,
  browserHandoff: sectionById("browser", "handoff"),
  /** The agent's desktop (ADR 0058): its state as this person sees it. */
  agentDesktop: byId("desktop"),
  /** What the agent keeps running on its computer (ADR 0176). */
  agentHolds: byId("holds"),
  agentDesktopPicture: itemSection("desktop", "picture"),
  /** Every agent's screen (`agentDesktop`'s prefix). */
  agentDesktops: orgKey("desktop"),
  /** Boards and widgets (ADR 0135): everything below (prefix); `dashboard.*` events refresh it. */
  dashboards: orgKey("dashboards"),
  dashboardList: orgSection("dashboards", "list"),
  dashboard: sectionById("dashboards", "one"),
  /** My home board ("My Home", the Home mural). */
  dashboardHome: orgSection("dashboards", "home"),
  widget: sectionById("dashboards", "widget"),
  widgetCost: (orgId: string, agentId: string, schedule: string) =>
    ["org", orgId, "dashboards", "cost", agentId, schedule] as const,
  widgetSuggestions: sectionById("dashboards", "suggestions"),
  widgetPinnable: orgSection("dashboards", "pinnable"),
  /** The approval portal (ADR 9001): the overview and every board sit under it, so one change refreshes both. */
  portal: orgKey("portal"),
  portalOverview: orgSection("portal", "overview"),
  portalBoard: sectionById("portal", "board"),
  portalPlan: sectionById("portal", "plan"),
  portalMine: orgSection("portal", "mine"),
  portalPipeline: orgSection("portal", "pipeline"),
  portalToSchedule: orgSection("portal", "to-schedule"),
  portalHistory: (orgId: string, client: string, itemId: string) =>
    ["org", orgId, "portal", "history", client, itemId] as const,
  portalCardHistory: sectionById("portal", "card-history"),
  portalTasks: orgSection("portal", "tasks"),
  /** Outside `portal`: a change to the board never reads a send again. */
  portalJob: byId("portal-job"),
};

/** The same entry as getQueryData and setQueryData. An exact filter can also match unrelated custom hashes. */
export function queryEntry<T = unknown>(qc: QueryClient, queryKey: QueryKey) {
  return qc.getQueryCache().get<T>(qc.defaultQueryOptions({ queryKey }).queryHash);
}

export function refreshAgentBrain(qc: QueryClient, orgId: string, agentId: string) {
  return refreshAll(qc, keys.agentBrain(orgId, agentId), keys.agents(orgId), keys.aiStatus(orgId));
}

/** Keep the last result during a filter change only while its source is still on screen. */
export function keepWithin(prefix: readonly string[]) {
  return <T>(previous: T, query?: { queryKey: QueryKey }) =>
    query && prefix.every((part, i) => query.queryKey[i] === part) ? previous : undefined;
}

/** `keys.me` as the query cache names it, for telling its events apart. */
export const ME_HASH = hashKey(keys.me);

/** Capture the account as well as the cache entry. Signing back in creates a new entry even for the same user. */
export function sameSession(qc: QueryClient) {
  const cache = qc.getQueryCache();
  const entry = cache.get(ME_HASH);
  const user = () => (entry?.state.data as Me | null | undefined)?.user?.id;
  const owner = user();
  return () => cache.get(ME_HASH) === entry && user() === owner;
}

// A changed mutation key detaches TanStack's observer before it can replace
// a queued mutation's callbacks with the next account's callbacks.
const sessions = new WeakMap<QueryClient, { id: number; active: () => boolean }>();
export function mutationSession(qc: QueryClient) {
  const prior = sessions.get(qc);
  const session = prior?.active() ? prior : { id: (prior?.id ?? 0) + 1, active: sameSession(qc) };
  if (session !== prior) sessions.set(qc, session);
  const current = () => sessions.get(qc) === session && session.active();
  return {
    id: session.id,
    current,
    onMutate: () => current,
    check() {
      if (!current()) throw new CancelledError({ silent: true });
    },
  };
}

/** Schedule each refresh in order. Callers that need to wait use invalidateQueries directly. */
export function invalidate(qc: QueryClient, ...prefixes: QueryKey[]) {
  for (const queryKey of prefixes) void qc.invalidateQueries({ queryKey });
}

/** A broadcast can patch a loaded row, but cannot supply a missing snapshot.
 * An older read must not undo the patch or lose a pending refresh. */
export function patchLoaded<T>(qc: QueryClient, queryKey: QueryKey, patch: (data: T) => T) {
  const cache = qc.getQueryCache();
  const refresh = new Map<Query, Promise<unknown> | undefined>();
  for (const query of cache.findAll({ queryKey })) {
    if (query.queryKey.length !== queryKey.length || cache.get(query.queryHash) !== query) continue;
    const { data, fetchStatus, isInvalidated } = query.state;
    const reading = fetchStatus !== "idle";
    if (data == null || reading || isInvalidated)
      refresh.set(query, data != null && reading ? query.promise : undefined);
    if (data != null) query.setData(patch(data as T), { manual: true });
  }
  // Manual writes update TanStack's rollback snapshot. Publish to all copies before
  // cancellation, whose listeners may deliver newer events or replace a query.
  for (const [query, pending] of refresh) {
    if (pending && query.promise === pending && cache.get(query.queryHash) === query)
      void query.cancel({ revert: true });
  }
  if (refresh.size) void qc.invalidateQueries({ queryKey, predicate: (q) => refresh.has(q) });
}

/** For mutations that stay pending until every requested list has refreshed. */
export function refreshAll(qc: QueryClient, ...prefixes: QueryKey[]) {
  return Promise.all(prefixes.map((queryKey) => qc.invalidateQueries({ queryKey })));
}

/** Screens of one client share their local state. A second account can have the same workspace and channel open. */
export function perClient<T extends object>(create: (client: QueryClient) => T) {
  const values = new WeakMap<QueryClient, T>();
  return (qc: QueryClient) => {
    const found = values.get(qc);
    if (found) return found;
    const value = create(qc);
    values.set(qc, value);
    return value;
  };
}
