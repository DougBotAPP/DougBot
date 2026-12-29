import type { IMPORT_FORMATS, IMPORT_KINDS, IMPORT_SKIP_REASONS, NOTE_KINDS } from "@dougbot/tokens/imports";
import type { AgentSort, RailLook, RailSide, SIDEBAR_AVATAR_SIZES, SidebarPins } from "@dougbot/tokens/sidebar";
import type { AnswerCard } from "./answer/cards";
/** Data exchanged by the engine and apps over the private API. Types only. */

/** Assumptions for the company's current month. Money other than recorded API spend is in BRL. */
export interface ReturnRates {
  hourly: number;
  manual: number;
  review: number;
  rework: number;
  exchange: number;
  fixed: number;
  restart: number;
}

export interface WorkResults {
  month: string;
  rates: ReturnRates | null;
  agents: { id: string | null; name: string | null; tasks: number; autonomous: number; usd: number }[];
  continuity: {
    resumed: number;
    attention: number;
    events: {
      runId: string;
      agent: string;
      at: string;
      state: "resumed" | "failed" | "approval" | "waiting" | "running";
      model: string | null;
      task: { number: number; title: string } | null;
      channelId: string | null;
      messageId: string;
      durationSeconds: number | null;
    }[];
  };
}

// Feedback and workspace membership

export interface FeedbackAbout {
  /** `message`, `card`, `button`…: the app's own word for it. */
  kind: string;
  /** Its name on screen (an author, a title). */
  label?: string;
  /** What it says, as the person saw it and agreed to send. */
  text?: string;
}

export interface ReportPull {
  number: number;
  url: string;
  title: string | null;
  state: "open" | "closed" | "merged" | "unknown";
  mergedAt: string | null;
  /** Whether the server runs a commit that holds its merge; null when it can't say. */
  deployed: boolean | null;
  linkedAt: string;
}

export interface BugDeskPeer {
  id: string;
  /** Their first name. */
  name: string;
  /** Their current session's title; null while they haven't written in it. */
  title: string | null;
  /** The agent is at work on their report. */
  working: boolean;
  seenAt: string;
}

export interface RemovalPreview {
  /** Who answers for their agents from then on: whoever removes them, or the longest-standing other owner. */
  heir: { userId: string; name: string } | null;
  /** The agents they answer for. */
  agents: { id: string; name: string }[];
  /** Agents that think with a plan they signed in (or on their computer): they lose it. */
  losePlan: { id: string; name: string }[];
  /** The computers they connected here: removed. */
  computers: { id: string; name: string }[];
  /** Their routines still on: paused. */
  routines: number;
}

// Agent configuration and team proposals

export type CostKind = "pr" | "install" | "long";

export interface AgentBrakes {
  /** Costly work nobody asked for directly: `ask` proposes it first, `go` does it. */
  costly: "ask" | "go";
  /** Kinds a person said "always" to (no proposal) and "never" to (refused). */
  go: CostKind[];
  never: CostKind[];
  /** Unrequested runs it may have at once. */
  maxUnrequested: number;
  /** PRs its unrequested work may open in an hour. */
  maxPrsPerHour: number;
  /** Which agents it may wake or hand work to. */
  callAgents: "all" | "some" | "none";
  callAgentIds: string[];
  /** Its project (a repository, a product): agents of different projects don't call each other unless allowed. */
  project: string;
  otherProjects: boolean;
}

export type AccessState = "granted" | "inherited" | "denied" | "off";

export interface AccessTool {
  /** As exposed to the model ("github_merge_pull_request"). */
  name: string;
  /** Human name (pt-BR when the backend has one). */
  label: string;
  description: string;
  /** Only reads (built-in `:read` scopes, MCP `readOnlyHint`, or classified as read). */
  readOnly: boolean;
  connectionId: string | null;
  scope: string;
  /** Always asks a person, whatever the grant. */
  sensitive: boolean;
  state: AccessState;
}

export interface AccessScope {
  scope: string;
  /** pt-BR. */
  label: string;
  state: AccessState;
  tools: AccessTool[];
}

export interface ForeignMailbox {
  accountId: string;
  address: string;
  ownerUserId: string | null;
  ownerName: string | null;
}

export interface AgentGroupPatch {
  name?: string;
  index?: number;
  color?: string;
  icon?: string;
  leadUserId?: string | null;
  backupUserId?: string | null;
  instructions?: string;
}

export type SuggestedAi =
  | {
      kind: "account";
      brain: "claude_code" | "codex" | "cursor" | "opencode" | "grok" | "antigravity" | "devin";
      machineId: string;
      accountId: string;
      label: string;
    }
  | { kind: "model" }
  | { kind: "none" };

export interface ProposalApplied {
  channelIds: string[];
  connectionIds: string[];
  mailAccountIds: string[];
  /** Its computer, when the draft had one and it was given (absent on cards from before). */
  machineIds?: string[];
}

export interface TeamSkillDraft {
  /** Its kebab-case name (`SKILL_NAME`). */
  name: string;
  /** As the card shows it ("Tom de voz da Acme"). */
  title: string;
  description: string;
  body: string;
  /** Handles of the team's agents that get it. */
  agents: string[];
}

export interface BrandInput {
  company: string;
  /** Tones tapped from the list (`BRAND_TONES`); with `tone`, at least one of them is required. */
  tones?: string[];
  /** The tone in the person's own words. */
  tone?: string | null;
  site?: string | null;
  instagram?: string | null;
  audience?: string | null;
  /** Files of the brand manual, from `POST …/artifacts/files` first. */
  files?: string[];
  /** Links to the brand manual (a shared folder, a page). */
  links?: string[];
}

export interface ReplyChips {
  choices: string[];
  multiple: boolean;
  step: number;
  of: number;
}

export interface ProposalEdits {
  name?: string;
  handle?: string;
  role?: string;
  instructions?: string;
  leave?: string[];
}

// Messages, computers and consultations

export interface PollVote {
  userId: string;
  option: number;
}

export interface Poll {
  id: string;
  closesAt: string;
  closedAt: string | null;
  /** How many people can answer: the conversation's members, or more when others voted. */
  people: number;
  votes: PollVote[];
}

export interface MessageCard {
  id: string;
  channelId: string;
  /** The thread a reply is in; null for any other message. */
  threadId: string | null;
  kind: "channel" | "dm";
  /** The channel's name, or who else is in the DM (people and agents, without the viewer). */
  name: string;
  author: string;
}

export interface AccountMachine {
  id: string;
  name: string;
  os: string;
  online: boolean;
  orgId: string;
  orgName: string;
  /** `native`: it is this workspace's; `linked`: brought in already; `available`: can be brought in. */
  state: "native" | "linked" | "available";
}

export interface MachineLink {
  id: string;
  machineId: string;
  name: string;
  os: string;
  online: boolean;
  sourceOrgId: string;
  sourceOrgName: string;
  ownerUserId: string;
  /** The person asking may remove it (its owner, or an administrator). */
  canRemove: boolean;
  createdAt: string;
}

export interface AiRouting {
  by: "jev" | "model" | "plans" | "rules" | "off";
  mine: "jev" | "model" | "plan" | "rules" | "off";
  /** The small model, while it picks. */
  model: string | null;
  /** With `rules`: the default key's provider, which has no small model (Kimi alone). */
  noSmallModel: string | null;
}

export interface RunConsultationUsage {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number | null;
}

// Approvals

export interface ApprovalDraft {
  /** Null: this call has no subject that can change (a reply or a forward keeps its thread's). */
  subject: { value: string; maxLength: number; required: boolean } | null;
  body: { value: string; maxLength: number; required: boolean };
  /** A mailbox's hidden copies; null for everything else. */
  bcc: { value: string[]; max: number } | null;
  /** The addresses the agent may send this from; null when there is no choice. */
  from: { value: string; options: string[] } | null;
}

export interface ApprovalDraftEdits {
  subject?: string;
  body?: string;
  bcc?: string[];
  from?: string;
}

export interface ApprovalRule {
  id: string;
  /** Null: a command on the agent's computer (`tool` is `command`, `action` its kind: `gh issue create`). */
  connectionId: string | null;
  /** The connection's name ("Composio"); null for a command. */
  server: string | null;
  /** The server's own tool name. */
  tool: string;
  /** How the workspace labelled that tool. */
  toolLabel: string;
  /** The wrapped action (`GITHUB_CREATE_AN_ISSUE_COMMENT`); empty: the tool itself. */
  action: string;
  /** "Aprovar sempre neste documento" (or "nesta apresentação"): its title, to who decides the agent's approvals; else null. */
  document?: string | null;
  createdByUserId: string | null;
  createdAt: string;
}

export interface ApprovalEmailFile {
  /** Empty: nothing says it. */
  name: string;
  contentType: string | null;
  bytes: number | null;
  /** The Drive file it is, when it is one. */
  artifactId: string | null;
}

// Connectors and setup

export type WebhookProvider = "github" | "sentry" | "frameio";

export interface WebhookSetup {
  provider: WebhookProvider;
  /** None made yet. */
  id: string | null;
  /** Only for who sets webhooks up (`manage_connectors`). */
  url: string | null;
  /** GitHub's secret, to paste there (who sets webhooks up). Sentry's is its own, never shown. */
  secret: string | null;
  /** The last call with a valid signature: it works. */
  receivedAt: string | null;
  /** The last call whose signature didn't match (a different secret where it was set up). */
  refusedAt: string | null;
  /** Sentry: its integration's Client Secret was pasted here; Frame.io: its webhook's signing secret. */
  secretSet: boolean;
  canManage: boolean;
  /** GitHub: a token of the workspace (our app, or its GitHub connection) may add the webhook to a repository. */
  oneClick: boolean;
}

export type ConnectorCategory =
  | "dev"
  | "product"
  | "docs"
  | "data"
  | "payments"
  | "sales"
  | "support"
  | "marketing"
  | "automation"
  | "social";

export interface CarrySourceKey {
  id: string;
  provider: string;
  label: string;
  hint: string;
  /** The workspace asking has a live key of this provider with the same last characters (or endpoint address). */
  here: boolean;
}

export interface AgentTwinCopy {
  agentId: string;
  orgId: string;
  orgName: string;
  name: string;
  handle: string;
}

export interface InstinctMode {
  on: boolean;
  /** The owner's purchase rule's limit for one purchase, in cents; null: every purchase asks (`purchases.ts`). */
  purchaseLimitCents: number | null;
  /** Owners and administrators: the switch moves every agent of the workspace, a private one too. */
  canEdit: boolean;
}

export interface XReplies {
  /** The workspace's X agent; null when it isn't set up (or its agent was deleted or archived). */
  agent: { id: string; name: string; handle: string } | null;
  /** DougBot's accounts on X that a reply mentions. */
  handles: string[];
  /** Whether you may set it up: makes an agent, so `create_agents`. */
  canSetUp: boolean;
}

export interface SkillEventMeta {
  action: "created" | "updated";
  skillId: string;
  slug: string;
  name: string;
  revision: number;
}

export interface SeparateOperation {
  on: boolean;
  /** The names kept here by hand. */
  names: string[];
  /** Whether the person may change it (the workspace's owners). */
  canEdit: boolean;
  /**
   * Connections here signed in with an account another workspace also uses: they reach what that account reaches,
   * whatever this setting says. Each should be connected again with this operation's own account.
   */
  sharedSignIns: { id: string; label: string; workspaces: string[] }[];
}

export interface GitHubRepository {
  /** `owner/name`, as GitHub spells it. */
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  /** Last push (or update), ISO; null when GitHub didn't say. */
  updatedAt: string | null;
}

// People and follow-through

export interface MemberStatus {
  text: string;
  emoji: string | null;
  /** ISO; null = until changed. */
  until: string | null;
}

export interface PendingReturn {
  messageId: string;
  agentId: string;
  channelId: string;
  channelKind: "channel" | "dm" | "task" | "file";
  /** A channel's name; null for a DM or a task's conversation. */
  channelName: string | null;
  /** Null: the conversation's main timeline. */
  threadId: string | null;
  /** When it comes (ISO). */
  at: string;
  /** The agent's words for it, in the people's language (1 to 80 characters). */
  about: string;
  /** The run that set it, and its reply once posted: where "Ver a mensagem" lands. */
  runId: string;
  replyMessageId: string | null;
  /**
   * Its wake found what the agent asked there still unanswered, and it waits for the answer (ADR 0131 §1: `refs.held`).
   * A wake that is only late (a queue backlog, a retry) isn't held.
   */
  held: boolean;
  canCancel: boolean;
}

export interface CanceledReturn {
  messageId: string;
  agentId: string;
  channelId: string;
  channelKind: "channel" | "dm" | "task" | "file";
  channelName: string | null;
  threadId: string | null;
  at: string;
  about: string;
  canceledAt: string;
  /** A person, the agent itself, or null: its time found it couldn't come (the agent or the person left). */
  canceledBy: { kind: "person"; userId: string; name: string } | { kind: "agent"; agentId: string } | null;
}

export interface TeamCheck {
  id: string;
  tool: string;
  /** What it touched, as people read it (`ana@acme.com`, `acme/app#212`). */
  targets: string[];
  matches: {
    agentId: string | null;
    agentName: string | null;
    channelId: string | null;
    channelName: string | null;
    summary: string | null;
    at: string;
  }[];
}

// Wiki

/** Who wrote a version: a person, or an agent (and the person who asked it). */
export interface WikiAuthor {
  type: "person" | "agent";
  id: string;
  /** For agents: "por Theo, a pedido de Walter". */
  onBehalfOf?: string | null;
}

/** Who sees a restricted wiki page besides owners: roles (`OrgRole` ids) and people. */
export interface WikiAudience {
  roleIds: string[];
  userIds: string[];
}

/** A wiki folder's audience: `audience` null = every member, `agentIds` null = every agent. */
export interface WikiFolderAudience {
  folder: string;
  audience: WikiAudience | null;
  agentIds: string[] | null;
  editors: WikiAudience | null;
  agentEditorIds: string[] | null;
}

export interface WikiPageSummary {
  id: string;
  /** URL key ("processos/onboarding"); changes when the page is renamed. */
  slug: string;
  title: string;
  /** "Processos/Vendas" ("" = the root). */
  folder: string;
  tags: string[];
  /** Bumped on every save. */
  version?: number;
  /** Only admins edit it. */
  locked?: boolean;
  /** "Fixadas": at the top of the wiki for everyone. */
  pinned?: boolean;
  /** "Sempre no contexto dos agentes": in every run of an agent that reads it (at most 3 per workspace). */
  agentContext?: boolean;
  /** Limited to these roles and people (owners always read it); null or missing = every member. */
  audience?: WikiAudience | null;
  /** Limited to these agents; null or missing = every agent. */
  agentIds?: string[] | null;
  /** Who edits among those who see it and hold `edit_wiki`; null or missing = all of them. */
  editors?: WikiAudience | null;
  /** The agents that edit it, among those that read it; null or missing = all of them. */
  agentEditorIds?: string[] | null;
  /** The folder whose audience it follows. */
  audienceFolder?: string | null;
  /** The start of the text, plain, for cards. */
  excerpt?: string;
  /** An imported page: `obsidian`, `github` or `files` (`WikiImportSource`). */
  sourceType?: string | null;
  /** An imported page: the name of what was imported (the vault, the repository, the folder). */
  sourceName?: string | null;
  /** The import that brought it (null for pages imported before imports had ids). */
  importId?: string | null;
  updatedAt: string;
  updatedBy: WikiAuthor;
  /** In the trash since then (the trash's list). */
  deletedAt?: string | null;
}

/** Agents that used pages (in their context or reading them), last 7 days. */
export interface WikiAgentReads {
  total: number;
  agents: { agentId: string; count: number }[];
}

/** Where an import's notes came from: an Obsidian vault, a GitHub link, or Markdown files. */
export type WikiImportSource = "obsidian" | "github" | "files";

export interface WikiImportInput {
  source: { type: WikiImportSource; name: string };
  notes: WikiImportNote[];
  folder?: string;
  onConflict: "keep_both" | "skip";
  /** The same for every batch and retry of one import. */
  importId?: string;
}

export type WikiBacklink =
  | { kind: "page"; slug: string; title: string; excerpt?: string }
  | {
      kind: "message";
      channelId: string;
      messageId: string;
      channelName: string;
      /** In a direct conversation: who it is with (a DM's name is an internal key). */
      dm?: { type: "agent" | "person"; id: string } | null;
      excerpt: string;
      at: string;
    }
  | { kind: "issue"; number: number; title: string };

export interface WikiVersion {
  version: number;
  at: string;
  author: WikiAuthor;
  note: string | null;
  /** A note the server wrote ("created the page"), translated as `wiki.note.{noteCode}`. */
  noteCode?: string;
  noteParams?: Record<string, string>;
}

/** `PUT …/wiki/pages/{slug}`: `baseVersion` is the version edited (409 `version_conflict` if it moved). */
export interface WikiUpdateInput {
  body: string;
  baseVersion: number;
  title?: string;
  folder?: string;
  tags?: string[];
  note?: string;
}

export interface WikiImportNote {
  /** The note's name (the file name without `.md`). */
  title: string;
  /** Its folder in the vault (`Clientes/Varejo`). */
  folder?: string;
  body: string;
  tags?: string[];
  /** Frontmatter aliases: `[[Alias]]` links reach the page. */
  aliases?: string[];
  /** Attachments it embeds (`![[file.png]]`), already in the Drive: file name → artifact id. */
  attachments?: Record<string, string>;
}

// Media and files

export interface ArtifactSharing {
  mode: "conversation" | "people" | "everyone";
  userIds: string[];
  roleIds: string[];
}

export interface GifMedia {
  kind: "gif";
  provider: "giphy";
  id: string;
  /** The provider's title (outside text: never read by a model without `untrustedBlock`). */
  title: string;
  width: number;
  height: number;
}

/** One version, as the apps draw it. */
export interface StrategyVersion {
  id: string;
  headline: string;
  parts: { label: string; value: string }[];
  /** Why it took the last one's place. */
  why: string;
  /** Who decided it. */
  by: string | null;
  since: string;
  /** When another took its place, and that one's reason. */
  until: string | null;
  endedBecause: string;
}

/** A client's (or subject's) strategy: the one in force and the ones before it, the newest first. */
export interface StrategyView {
  /** The subject, as compared (`normalizeSubject`), with the conversation it is kept in. */
  key: string;
  about: string;
  current: StrategyVersion | null;
  history: StrategyVersion[];
}

export interface StrategyChange {
  about: string;
  headline: string;
  why: string;
  by: string | null;
  /** The one before, with the day it started to hold; null: the first. */
  previous: { headline: string; since: string } | null;
  /** Each part as it was and as it is: null where it didn't exist. */
  parts: { label: string; before: string | null; after: string | null }[];
}

export interface ArtifactFileContent {
  kind: "file";
  name: string;
  contentType: string;
  /** Bytes. */
  size: number;
  sha256: string;
  text?: string;
  /** A picture's own size (pixels), when the server read it: its box has its proportions before it loads. */
  width?: number;
  height?: number;
}

export interface Choices {
  id: string;
  answer: {
    userId: string;
    picks: number[];
    messageId: string | null;
    at: string;
    others?: (string | null)[];
  } | null;
}

export interface UnreadFile {
  artifactId: string;
  /** Replies I haven't read: every one where I follow the conversation, else only those that mention me. */
  unread: number;
  mentions: number;
}

export interface MediaGenerationFact {
  id: string;
  kind: "image" | "video";
  model: string;
  prompt: string;
  quality: string | null;
  aspect: string | null;
  seconds: number | null;
  credits: number;
  agentId: string | null;
  createdAt: string;
}

// Issues and agendas

export interface CalendarActor {
  type: "person" | "agent";
  id: string;
}

export interface CalendarEvent<Rule, Recurrence> {
  id: string;
  title: string;
  description: string;
  start: string;
  end: string;
  allDay: boolean;
  timezone: string;
  recurrence: Recurrence;
  participants: CalendarActor[];
  /** Each invited person's answer. */
  rsvp: (CalendarActor & { status: "needs_action" | "accepted" | "declined" })[];
  channelId: string | null;
  issueId: string | null;
  createdBy: CalendarActor;
  /** Structured recurrence (`freq` once = a single event); day and time come from the event. */
  rule?: Rule | null;
  location?: string | null;
  /** All-day events: `YYYY-MM-DD`, the end inclusive. */
  startDate?: string | null;
  endDate?: string | null;
  /** An occurrence of a series: the series' id and this occurrence's original start. */
  seriesId?: string | null;
  occurrenceStart?: string | null;
  /** Days left out of the series (`YYYY-MM-DD`). */
  exdates?: string[];
}

/** An agent's suggested slot; a person confirms before anyone is invited. */
export interface CalendarProposal {
  id: string;
  agentId: string;
  /** Who asked: they confirm it (or who configures the workspace). Absent on an older server. */
  requesterUserId?: string;
  title: string;
  start: string;
  end: string;
  participants: CalendarActor[];
  /** "livre para todos". */
  note: string | null;
  status: "pending" | "confirmed" | "dismissed";
}

/** What a task that comes back repeats on (docs/adr/doug-0222-agenda.md): never by the hour. */
export interface TaskRepeat {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  interval?: number;
  /** "MO" to "SU". */
  byWeekday?: string[];
  byMonthDay?: number[];
  timezone: string;
  start?: string;
}

export interface AgendaTask {
  id: string;
  number: number;
  title: string;
  status: "todo" | "in_progress" | "done";
  priority: "low" | "normal" | "high";
  /** The task's deadline. */
  dueDate: string | null;
  /** When I mean to do it: mine alone. */
  day: string | null;
  at: string | null;
  minutes: number | null;
  project: { id: string; name: string; color: string } | null;
  repeat: TaskRepeat | null;
  blocked: boolean;
  assignees: CalendarActor[];
  /** Made by me and only mine: its deadline goes along with my plan while both are the same day. */
  own: boolean;
  doneAt: string | null;
}

/** A task of mine an agent has. */
export interface AgendaTeamItem {
  id: string;
  number: number;
  title: string;
  agentId: string;
  status: "todo" | "in_progress" | "in_review";
  /** `review`: ready for me to look; null: nothing started yet. */
  state: "review" | IssueWork["state"] | null;
  runId: string | null;
  since: string;
}

export interface Agenda<Proposal = CalendarProposal> {
  events: AgendaEvent[];
  tasks: AgendaTask[];
  /** What I finished since the first day read. */
  done: AgendaTask[];
  team: AgendaTeamItem[];
  proposals: Proposal[];
  /** `connected`: a calendar outside DougBot is read. `syncing`: it is being read now, ask again shortly. */
  calendar: { connected: boolean; syncing: boolean };
}

export interface AgendaTaskInput {
  title: string;
  day?: string | null;
  at?: string | null;
  minutes?: number | null;
  priority?: AgendaTask["priority"];
  projectId?: string | null;
  repeat?: TaskRepeat | null;
}

export interface AgendaEvent {
  id: string;
  provider: "internal" | "google_calendar" | "microsoft_teams";
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  /** All-day: the local days, inclusive. */
  startDate: string | null;
  endDate: string | null;
  location: string | null;
  /** How many go besides the person. */
  others: number;
  /** A call whose link `agendaMeetingLink` opens. */
  call: "google_meet" | "microsoft_teams" | null;
}

export interface AgendaMove {
  issueId: string;
  /** The day the person means to do it; null: back to the deadline's day, or to none. */
  day: string | null;
  /** The time of that day (ISO 8601); null: any time. */
  at: string | null;
  minutes?: number | null;
}

export interface IssueWork {
  agentId: string;
  runId: string | null;
  state: "running" | "waiting_approval" | "waiting_input" | "stalled";
  /** When the live run started, or when the work stopped (stalled). */
  since: string;
  /**
   * The run's last tool calls, oldest first (safe labels only: built-in details, no connector inputs). A permission
   * check also says when its command was refused or still waits on a person (`outcome`).
   */
  steps: { tool: string; detail?: string; at: string; outcome?: "refused" | "waiting" }[];
  /** Stalled: how the last run ended, when it did not finish on its own. */
  reason?: "failed" | "canceled" | "budget";
  /** Stalled, and a person cleared it (`clearStalled`): it isn't said on the board, only on the task's own page. */
  cleared?: true;
}

export interface TeamAgendaTask {
  id: string;
  number: number;
  title: string;
  status: "todo" | "in_progress" | "in_review";
  priority: "low" | "normal" | "high";
  /** `YYYY-MM-DD`; before `from` when it is late; null when it has no date. */
  dueDate: string | null;
  assignee: { type: "person" | "agent"; id: string };
  project: { name: string; color: string } | null;
  blocked: boolean;
}

export interface IssueProjectRef {
  id: string;
  name: string;
  color: string;
  archived: boolean;
}

// Routines and skills

/** A connector's event (ADR 0130): "Quando chegar um e-mail no MillionSend", from an inbox or all of them. */
export interface RoutineConnectorTrigger {
  type: "connector";
  connectionId: string;
  event: "millionsend.email.received";
  /** Null: every inbox of the team. */
  inboxId: string | null;
  /** `to`: the inbox's address ("Quando chegar um e-mail em vendas@…"). */
  filter: Pick<RoutineEmailFilter, "from" | "subject"> & { to?: string };
  /** `error`: the service refused the webhook (`lastError`); saving the routine again retries. */
  status: "active" | "error";
  lastError: string | null;
}

/**
 * "Quando o webhook for chamado" (ADR 0106): a call to the routine's own address starts it. `url` only for who may
 * manage it (null for everyone else); `signed`: calls must carry a signature of their body.
 */
export interface RoutineWebhookTrigger<Method> {
  type: "webhook";
  url: string | null;
  signed: boolean;
  /** The HTTP methods its address answers (POST by default; GET passes its query string as the run's data). */
  methods: Method[];
}

/** "Quando chegar um email" (ADR 0038): new mail in a folder of a connected mailbox, optionally filtered. */
export interface RoutineEmailTrigger {
  type: "email";
  accountId: string;
  folder: string;
  filter: RoutineEmailFilter;
  /** The mailbox needs reconnecting (or the watch failed): the routine shows "Precisa reconectar". */
  status?: "active" | "needs_reconnect" | "error";
}

export interface RoutineUsagePause {
  source: "plan" | "budget";
  resetsAt: string | null;
  limit?: boolean;
  plan?: string | null;
  extraOff: boolean;
  extraUsedUp?: boolean;
}

/** Fields shared by the engine and apps. Older servers may omit the extensions below. */
export interface RoutineSummary<BrainKind, BrainEffortSetting> {
  reviewId?: string;
  reviewAi?: boolean;
  id: string;
  name: string;
  agentId: string;
  /** What it does; null when the viewer may not see it (only its outcomes). */
  prompt: string | null;
  active: boolean;
  /** Null when paused or event-driven. */
  nextRunAt: string | null;
  createdAt: string;
  access: "read" | "act";
  report: "always" | "when_new";
  /** Connected-app actions its runs do without asking: the job its creator set it up for. Absent from older servers. */
  ownActions?: string[];
  /** An event routine's least minutes between runs (null: none). Absent from older servers. */
  cooldownMinutes?: number | null;
  /** A coded reason (`RoutinePausedReason`); anything else is shown as a plain pause. */
  pausedReason: string | null;
  failuresInRow: number;
  state: RoutineState;
  /** Its run waits for this computer since `since` (state `waiting_computer`). */
  waitingFor: { machineId: string; machineName: string; since: string } | null;
  /**
   * Its run waits on its plan or budget (state `usage_paused`, ADR 0118): paused near the limit, or stopped at it
   * (`limit`: nothing to continue). It picks up at `resetsAt` (null: not known yet); `plan` is the plan's name. `extraOff`: the plan's window is used up and the agent's long work never uses paid
   * extra usage (a plan lent to it, the team's right hand), so Continuar agora is refused; `extraUsedUp`: the same with
   * no extra usage left.
   * Who may press it: `canManage`.
   */
  usagePause?: RoutineUsagePause | null;
  /** Who thinks for it, and on which computer (`machineName` null for the API). */
  brain: {
    kind: BrainKind;
    machineName: string | null;
    /** True when the routine runs with an AI of its own (`routines.brain`). */
    own?: boolean;
    /** The routine's own model when `own` is true (or ronda's model), else null. */
    model?: string | null;
    /** The routine's own effort when `own` is true, else null. */
    effort?: BrainEffortSetting | null;
  };
  /**
   * The last 7 days: `ok` counts runs that reported; `skipped` slots that didn't run (replaced ones too);
   * `total` their sum, without the runs a person stopped.
   */
  health: { ok: number; silent: number; failed: number; skipped: number; missed: number; total: number };
  /** The viewer sees its prompt, records and reports (else only outcomes, without text). */
  canSeeDetails: boolean;
  /** The viewer may change, pause, run, stop or delete it. */
  canManage: boolean;
  /** Its creator, whose reach it has (kept on edit); null once they left. Absent from older servers. */
  createdByUserId?: string | null;
  lastRun: RoutineRun | null;
  /** The last runs, newest first (at most 14): the row's pixel strip and the horizon. */
  recentRuns: RoutineRun[];
  /** The last 7 days: tokens on a plan (Claude Code, Codex), cost on the API. */
  usage: { runs: number; tokens: number; costNanoUsd: number; billedTo: "api" | "plan" | "mixed" };
  /** Actions prepared for its runs that may still run (waiting for a person, or approved ahead), soonest first. */
  ahead?: RoutineAhead[];
  /**
   * A widget's routine (ADR 0135, target `widget`): the widget's title and board, to tag the row and open the widget
   * (its schedule and instructions are changed there). Absent for any other routine and from older servers.
   */
  widget?: { id: string; dashboardId: string; title: string } | null;
}

export interface RoutineRun {
  id: string;
  at: string;
  status: RoutineRunStatus;
  /** Why it ended this way (`stopped`, `previous_running`, `budget_exceeded`…): the app says it. */
  code: string | null;
  /** Values for the code's words (`stopped`: `by`, the person who stopped it). */
  codeParams?: Record<string, string>;
  /** The agent's own words for this run; '' when the viewer may not see text. */
  summary: string;
  /** Recent runs only: cost as a share (0–1) of the priciest recent run; never money. */
  weight?: number;
  /** The brain that ran it (`claude_code`, `codex`, `model`). */
  brain: string | null;
  /** The agent's message people saw ("Abrir na conversa"). */
  link: { channelId: string; threadId: string | null; messageId: string } | null;
  /** Waiting for this approval ("Esperando sua aprovação"). */
  approvalId?: string | null;
  finishedAt: string | null;
}

export interface RoutineAhead {
  /** The approval. */
  id: string;
  tool: string;
  scope: string;
  title: string;
  params: Record<string, unknown>;
  status: "pending" | "approved";
  /** When its run does it by itself. */
  runAt: string;
  /** You may withdraw it. */
  canCancel: boolean;
}

export type RunSkillInputKind = "text" | "url" | "email" | "path" | "date";

export interface RunSkillInputVar {
  name: string;
  label: string;
  example: string;
  kind: RunSkillInputKind;
}

export type RunSkillStepKind = "app" | "shell" | "file" | "browser" | "computer" | "delegate" | "ai";

export interface RunSkillStep {
  id: string;
  kind: RunSkillStepKind;
  summary: string;
  tool?: string;
  app?: string;
  appLabel?: string;
  read: boolean;
  deterministic: boolean;
  /** True for `ask_agent` consultation, false for `tell_agent` delegation (kept separate). */
  consult?: boolean;
  tries?: number;
  input?: Record<string, unknown>;
  command?: string;
  prompt?: string;
  dependsOn: string[];
}

export interface RoutineEmailFilter {
  /** Addresses or `@domain`s. */
  from?: string[];
  /** Subject contains. */
  subject?: string;
  /** Body contains. */
  text?: string;
}

export type RoutineState =
  | "active"
  | "paused"
  | "running"
  | "waiting_computer"
  | "waiting_person"
  | "usage_paused"
  | "failing"
  | "needs_webhook";

export type RoutinePausedReason =
  /** Its own run said its goal was met. */
  | "completed"
  | "creator_left"
  | "creator_no_access"
  | "agent_archived"
  | "agent_not_in_channel"
  | "audience"
  | "failing";

export type RoutineRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "reported"
  | "silent"
  | "failed"
  | "canceled"
  | "superseded"
  | "missed"
  | "skipped";

export interface SkillAgentChange {
  id: string;
  agentId: string;
  at: string;
  before: string;
  after: string;
  undone: boolean;
}

export interface SkillChoice {
  /** Its folder from the repository's root: what `importPicked` sends back. */
  path: string;
  name: string;
  description: string;
  /** A skill of this name is installed (it becomes a new version of it) or was removed (it comes back, on for nobody). */
  replaces?: "installed" | "removed";
}

// Queues and imports

export type QueuePurpose =
  | { kind: "person"; userId: string | null }
  | { kind: "agent"; agentId: string | null }
  | { kind: "routine" }
  | { kind: "work" };

export interface UsageQueueRow {
  runId: string;
  kind: "conversation" | "routine" | "work";
  channelId: string;
  threadId: string | null;
  channelKind: string;
  /** The channel's name (a DM has none). */
  channelName: string | null;
  /** What it answers: where "Ver conversa" goes. */
  messageId: string;
  /** Who asked (people's ids): the trigger's author, then whoever joined it, in order. */
  askers: string[];
  /** When it first paused, ISO. */
  since: string;
  /** What was posted after it in its conversation: how many messages, and by whom. */
  after: { count: number; names: string[] };
  /** In line, or answering right now (the line reached it). */
  state: "queued" | "answering";
  /** The routine's or the work's title. */
  title: string | null;
  /** The viewer may say not to run it (`mayStopRun`). */
  mayStop: boolean;
}

export type WikiBulkTarget =
  | { ids: string[] }
  | { folder: string }
  | { importId: string }
  /** An import made before imports had ids: every page from that vault without one. */
  | { source: { type: string; name: string } };

export interface BundleAgent {
  key: string;
  name: string;
  handle: string;
  role: string;
  instructions: string;
  /** A model id of our catalog, else null (the workspace's suggestion). */
  model: string | null;
  appearance: { color?: string; eyes?: string; accessory?: string };
  /** Keys in `skills` this agent had on. */
  skills: string[];
}

export interface BundleChannel {
  key: string;
  name: string;
  topic: string;
  agents: { key: string; autoReply: boolean }[];
}

/**
 * Everything an import can create, in one shape for every source (ADR 0055).
 * The app parses another product's files into it where the person is (their
 * browser); `POST …/imports` plans it (`dryRun`) and applies the picked items;
 * `GET …/export` returns this workspace as one. Keys are the source's own ids:
 * they only link items to each other and tell a re-import what it created.
 * Never carries keys, tokens or passwords.
 */
export interface MigrationBundle<Rule> {
  format: (typeof IMPORT_FORMATS)[number];
  version: 1;
  source: {
    /** The app it came from: an import source id ("openmausbot", "openclaw"…), or "dougbot" from our export ("agenteschat" before doug-0207). */
    app: string;
    /** Stable id of the package or workspace in that app; with `app`, which earlier import an item belongs to. */
    ref: string;
    /** For the header ("Equipe de vendas", "~/.openclaw"). */
    name: string;
    files: string[];
  };
  agents: BundleAgent[];
  skills: BundleSkill[];
  channels: BundleChannel[];
  routines: BundleRoutine<Rule>[];
  notes: BundleNote[];
  /** What the person does afterwards: connect an app, add a key, sign in. */
  todo: BundleTodo[];
  /** What doesn't come along, as labels only. */
  leftOut: { kind: string; label: string }[];
}

export interface BundleSkill {
  key: string;
  /** The whole SKILL.md: frontmatter with `name` and `description`, then the body. */
  markdown: string;
}

export interface BundleRoutine<Rule> {
  key: string;
  name: string;
  /** Key of the agent that runs it. */
  agent: string;
  prompt: string;
  /** Key of a channel in the bundle; null posts in the importer's DM with the agent. */
  channel: string | null;
  trigger: { cron: string; timezone: string | null } | { rule: Rule } | { at: string };
}

export interface BundleNote {
  key: string;
  /** Key of the agent it belongs to; null for the whole workspace. */
  agent: string | null;
  kind: (typeof NOTE_KINDS)[number];
  title?: string;
  content: string;
}

export interface BundleTodo {
  kind: "connection" | "app" | "secret" | "model" | "file";
  label: string;
  url?: string;
  /** Keys of the agents it matters to. */
  agents: string[];
}

export type ImportItemKind = (typeof IMPORT_KINDS)[number];

export type ImportSkipReason = (typeof IMPORT_SKIP_REASONS)[number];

export interface ImportItemResult {
  kind: ImportItemKind;
  key: string;
  label: string;
  action: "create" | "update" | "unchanged" | "skip";
  /**
   * Why it is skipped. On a create or update, a note: `model_not_in_catalog` (the workspace's
   * default model instead), `exists` (a public channel with that name: the agents join it).
   */
  reason?: ImportSkipReason;
  /** Fields cut to fit our limits. */
  trimmed?: string[];
  /** The @handle an agent gets (or got) when it isn't the bundle's: that one was taken, or is an id. */
  renamedTo?: string;
  /** The row created or updated (after an apply). */
  targetId?: string;
}

export interface ImportInput<Rule> {
  bundle: MigrationBundle<Rule>;
  dryRun: boolean;
  /**
   * `kind:key` of the items to apply; default every item (items left out aren't in the plan). One
   * apply creates or updates at most 200 (`import.too_many_items`): apply a big import in chunks,
   * in the plan's order (each call is safe to repeat).
   */
  pick?: string[];
}

export interface ImportPlan {
  items: ImportItemResult[];
}

// Threads

export type ThreadChange =
  | "created"
  | "title"
  | "context"
  | "moved"
  | "returned"
  | "closed"
  | "reopened"
  | "archived"
  | "unarchived"
  | "deleted";

export type ThreadState = "open" | "closed" | "archived";

export type ThreadTab = "all" | "working" | "missions" | "closed" | "archived";

export type ThreadWait = "approval" | "input" | "computer" | "queued";

export interface ThreadTaskSummary {
  id: string;
  number: number;
  title: string;
  status: "todo" | "in_progress" | "in_review" | "done" | "canceled";
}

export interface ThreadMissionSummary {
  id: string;
  /** The mission's agent (the row's avatar). */
  agentId: string;
  status: "proposed" | "active" | "paused" | "done" | "canceled" | "awaiting_close";
  planDone: number;
  planTotal: number;
  /**
   * Plan items waiting for people, pending decisions and pending reviews; command cards and a
   * mission waiting to be concluded (`awaiting_close`, counted once) for whoever answers them.
   */
  waitingYou: number;
}

export type ThreadActor = { type: "person" | "agent" | "app"; id: string | null };

export interface ThreadInfo<Kind, PreviewMeta, PreviewMediaKind> {
  /** The root message id (what replies carry as `threadId`). */
  id: string;
  channelId: string;
  channelName: string;
  channelKind: Kind;
  /** Null: no title of its own (show `rootText`). Written by a person, or by a model (`threads.assess`). */
  title: string | null;
  /** The root message's text, on one line (≤ 200 chars). */
  rootText: string;
  rootAuthor: ThreadActor;
  state: ThreadState;
  /**
   * When "Responder" opened it (its first reply from the thread panel): replies from then on live in
   * the panel and the channel shows one line. Null: the channel shows its replies in the timeline.
   */
  openedByReplyAt: string | null;
  createdBy: string | null;
  closedBy: string | null;
  closedAt: string | null;
  archivedBy: string | null;
  archivedAt: string | null;
  context: ThreadContext | null;
  replyCount: number;
  lastActivityAt: string;
  /**
   * `meta`: what the app needs to show a server-written body in the reader's language (null: plain). `mediaKind`: what
   * a message with no words of its own was (`previewMediaKind`).
   */
  lastMessage: {
    author: ThreadActor;
    excerpt: string;
    meta: PreviewMeta | null;
    mediaKind: PreviewMediaKind | null;
    createdAt: string;
  } | null;
  /** Distinct authors of the root and the replies: people and agents. */
  participants: ThreadActor[];
  /**
   * An agent run here is queued or running, or one handed work by a run here (`tell_agent`, `ask_agent`, one hop)
   * is: what works for this thread from two agents' DM counts here (ADR 0084 addendum of 2026-11-13).
   */
  working: boolean;
  /** An agent asked something here and the actor took part, or an approval here waits for the actor's decision. */
  needsYou: boolean;
  /**
   * What the work here waits on when nothing of it runs (and nothing waits on the actor): someone's approval, someone's
   * answer, its computer, or a place in line (`queued`). Null: it works, or nothing is on.
   */
  wait: ThreadWait | null;
  /** Since when the chip's state holds: what waits on the actor, the work (since it started or was handed off), the wait. */
  since: string | null;
  /** The agent of the run at it longest (working, else the one waiting): the chip's orbit takes its tones. */
  worker: string | null;
  /**
   * The soonest return still to come here (a `follow_up` an agent set, `pendingReturns`), not yet past its time: the
   * chip's "Retorno às 00:32" when nothing else is on. Null: none.
   */
  laterAt: string | null;
  /**
   * Open, and a cheap model judged its matter done after its last message
   * (`threads.assess`): the app offers to close it. Cleared by a new message,
   * closing or reopening; never closes anything by itself.
   */
  suggestedResolved: boolean;
  /** Whether the actor may close, archive, rename or change the context. */
  canManage: boolean;
  /**
   * The actor follows it: notified of its replies, which count as unread in
   * the channel. By default whoever started it or wrote in it; `PUT`/`DELETE
   * …/threads/{id}/follow` choose explicitly.
   */
  following: boolean;
  /**
   * Replies I haven't read in a thread I follow (0 otherwise), at most `MAX_THREAD_UNREAD`: not mine, after my read
   * of the thread (`markThreadRead`; reading its channel doesn't count, replies aren't shown there).
   */
  unread: number;
  /** The thread's mission (ADR 0029), in short: details at `GET …/threads/{id}/mission`. */
  mission: ThreadMissionSummary | null;
  /** The task this thread is the conversation of (ADR 0145, doug-0018), when the actor sees that task. */
  task: ThreadTaskSummary | null;
  createdAt: string;
}

export interface ThreadContext {
  /** The server can read this range directly, including its moved messages. */
  direct?: boolean;
  channelId: string;
  firstMessageId: string;
  lastMessageId: string;
  excludedMessageIds: string[];
  /** The range left the channel and lives in the thread (a stub stays in the channel). */
  moved: boolean;
  /** Messages in the range now (deleted and excluded ones don't count). */
  count: number;
}

export interface UnreadTask {
  issueId: string;
  /** Replies I haven't read: every one where I follow the conversation, else only those that mention me. */
  unread: number;
  mentions: number;
}

export interface ThreadStartMeta {
  title: string;
  contextChannelId: string;
  firstMessageId: string;
  lastMessageId: string;
  count: number;
  moved: boolean;
  movedCount: number;
}

// Missions and models

export interface MissionCommandRule {
  id: string;
  /** `Bash(swift build *)`. */
  rule: string;
  /** Who allowed it (user id). */
  by: string | null;
  createdAt: string;
}

/** `awaiting_close`: every plan item is done and nothing runs; the owner (or a decider) concludes it. */
export type MissionStatus = ThreadMissionSummary["status"];
export type MissionRole = "owner" | "decide" | "comment" | "none";
export type PlanItemStatus = "todo" | "doing" | "waiting_you" | "done" | "dropped";

export interface PlanItem {
  id: string;
  title: string;
  status: PlanItemStatus;
  note?: string;
}

/** Who programs a mission: Claude Code, Codex or the agent itself with its own tools. */
export type MissionExecutor = "claude" | "codex" | "agent";

/** The AI picked to program a mission, as whoever reads the mission sees it (docs/adr/doug-0217-dev-area.md). */
export interface MissionAi<BrainKind> {
  brain: BrainKind;
  /** The plan's or the API's model; null: the plan's own default. */
  model: string | null;
  /** The API model's maker, or the coding plan's; null: the plan says it. */
  provider: string | null;
}

/**
 * What the agent found before proposing a mission (ADR 0037 round 2), shown on the plan card:
 * `read` = code or files it read (icon: search), `data` = numbers from analytics, logs or errors
 * (icon: chart), `decision` = the one open question left for the person (icon: help; at most one).
 * `refs`: files with lines (`ReviewPrompt.swift:41`), links or ids it cites.
 */
export interface MissionFinding {
  kind: "read" | "data" | "decision";
  text: string;
  refs?: string[];
}

/** What a colleague does for the lead, and what it hands back (docs/adr/doug-0217-dev-area.md). */
export type TeammateJob = "reproduce" | "build" | "test" | "review" | "risks" | "design";
export interface MissionTeammate {
  agentId: string;
  job: TeammateJob;
  /** Its written opinion, or code the lead reviews and applies. */
  delivers: "advice" | "code";
  note?: string;
}

export interface Mission<BrainKind> {
  id: string;
  /** The home thread (root message id). */
  threadId: string;
  channelId: string;
  agentId: string;
  ownerId: string | null;
  /** "claude" | "codex" | "agent". */
  executor: string;
  /** The AI the person picked to program it; none: the executor alone says who does. */
  ai?: MissionAi<BrainKind> | null;
  title: string;
  goal: string;
  /** What the agent found before proposing it (read only); empty when a person started it and planning found nothing yet. */
  findings: MissionFinding[];
  /** The `decision` finding's text: the one question left for the person (null: none). */
  openQuestion: string | null;
  status: MissionStatus;
  repoDir: string;
  /** The agents who help the lead; absent on a server from before DEV had teams. */
  team?: MissionTeammate[];
  resumeTasks: boolean;
  /** Autonomia: when the mission stops to ask a person before a command. */
  commandApproval: CommandApproval;
  plan: {
    version: number;
    done: number;
    total: number;
    waiting: number;
    /** Items in progress now. */
    doing: number;
    /** The latest plan in order (at most 40), for the strip. */
    items: Pick<PlanItem, "id" | "title" | "status">[];
  };
  pending: {
    decisions: number;
    provisional: number;
    reviews: number;
    suggestions: number;
    /** Requests to join (0 unless you can answer them). */
    joinRequests: number;
    /** Command cards waiting for an answer (0 unless you can answer them). */
    commands: number;
    /** Delivery cards waiting for you to conclude (0 unless you can answer them). */
    deliveries?: number;
  };
  /** You asked to join and nobody answered yet. */
  joinRequested: boolean;
  runningTasks: number;
  machine: {
    id: string;
    name: string;
    online: boolean;
    lentBy: string | null;
    /** Who can program on that computer (the plan card switches before Start). */
    executors: MissionExecutor[];
  } | null;
  /** Handed over without a computer: the owner sets one. */
  needsComputer: boolean;
  /** Your role in it. */
  role: MissionRole;
  /** You may start work, decide, review, pause and stop. */
  canAct: boolean;
  /** You may close it and change who takes part. */
  canManage: boolean;
  createdAt: string;
  startedAt: string | null;
  pausedAt: string | null;
  closedAt: string | null;
  closeReason: string | null;
  wikiPageId: string | null;
  /** ADR 0044: the mission's own branch in its copy of the project (null until it is prepared). */
  branch?: string | null;
  /** The branch it started from ("a partir de main"). */
  baseBranch?: string | null;
  baseSha?: string | null;
  /** Its copy of the project: being prepared, ready, failed (`worktreeError`), or removed at close. */
  worktreeState?: MissionWorktreeState;
  /** Why preparing failed (the last lines of the output). */
  worktreeError?: string | null;
  /** Why it is `failed` (`branch_missing`: the branch is gone, trying again starts over); null otherwise. */
  worktreeFailReason?: MissionSetupMeta["reason"] | null;
  /** The GitHub repository of its folder (`owner/name`), once the DEV area read it. */
  repo?: string | null;
  /** Its branch's pull request, as last read from GitHub. */
  pull?: {
    number: number;
    title: string;
    url: string;
    state: "open" | "closed" | "merged";
    draft: boolean;
    checks: "none" | "running" | "passed" | "failed";
    /** Whether GitHub would merge it, as last read. */
    merge?: "ready" | "conflict" | "behind" | "blocked" | "checking";
  } | null;
}

export type MissionWorktreeState = "none" | "preparing" | "ready" | "failed" | "removed";

/** `meta.missionSetup`: preparing the mission's copy of the project failed ("Tentar de novo"). */
export interface MissionSetupMeta {
  state: "failed";
  /** `branch_missing`: the mission's branch is gone from the computer; trying again starts over from the base. */
  reason: "setup" | "ensure" | "branch_missing";
  error: string;
  branch?: string;
  /** The thread's mission is used when absent. */
  missionId?: string;
}

export type MissionListStatus = "open" | "closed" | "waiting_you" | MissionStatus;

/** `GET …/missions` filters (the server's; the Missões tab sends them). */
export interface MissionListQuery {
  status?: MissionListStatus;
  channelId?: string;
  agentId?: string;
  /** Words of the title or the goal. */
  q?: string;
  limit?: number;
}

/** "Pedir para participar": answered by the owner and those who decide. */
export interface MissionJoinRequest {
  id: string;
  missionId: string;
  userId: string;
  name: string;
  status: "pending" | "accepted" | "declined";
  role: MissionParticipantRole | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

/** Why an agent can't run a mission for you. */
export type MissionIneligibleReason = "no_computer" | "exec_off" | "runner_outdated" | "not_in_audience";

/** An agent for "Nova missão": whether it can run a mission for you, and why not. */
export interface MissionEligibleAgent {
  agentId: string;
  handle: string;
  name: string;
  /** Older servers only listed eligible agents (absent = eligible). */
  eligible?: boolean;
  reason?: MissionIneligibleReason | null;
  /** You can choose its computer (an admin or its owner). */
  canManage?: boolean;
  machine: { id: string; name: string; online: boolean } | null;
  ready: boolean;
  /** Who can program on its computer ("Quem programa"), and the default. */
  executors: MissionExecutor[];
  defaultExecutor: MissionExecutor | null;
  /** The autonomy its new missions start with ("Usar como padrão"); absent on older servers. */
  commandApproval?: CommandApproval;
}

/** "Configurações da missão": what the dialog reads besides the mission itself. */
export interface MissionSettings {
  missionId: string;
  rules: MissionCommandRule[];
  /** "Nesta missão: N liberados automaticamente · N perguntados · N bloqueados". */
  stats: { auto: number; asked: number; blocked: number };
  /** "Próximas missões do <agente>". */
  agentDefault: { commandApproval: CommandApproval; canSet: boolean; ownerId: string | null };
}

/** Autonomia ("Pergunta sempre", "Só o que é arriscado", "Não pergunta"): every command, only the risky ones (low-risk ones allowed automatically), or never (but the blocked ones). */
export type CommandApproval = "always" | "low_risk_auto" | "never";

export interface MissionDecision {
  id: string;
  missionId: string;
  taskId: string | null;
  messageId: string | null;
  question: string;
  options: string[];
  recommendation: string | null;
  why: string | null;
  impact: string | null;
  blocking: boolean;
  status: "pending" | "provisional" | "taken";
  chosen: string | null;
  chosenBy: string | null;
  chosenAt: string | null;
  opinions: { userId: string; option: string; at: string }[];
  createdAt: string;
}

export interface MissionReview {
  id: string;
  missionId: string;
  taskId: string | null;
  messageId: string | null;
  title: string;
  summary: string;
  prUrl: string | null;
  artifactIds: string[];
  status: "pending" | "approved" | "changes_requested";
  note: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export type MissionParticipantRole = "decide" | "comment";

export type MachineTaskStatus = "queued" | "running" | "interrupted" | "done" | "failed" | "canceled";

/** A background task on a connected computer (one session of a mission's executor). */
export interface MachineTask {
  id: string;
  agentId: string;
  machineId: string;
  channelId: string;
  threadId: string | null;
  missionId: string | null;
  title: string;
  executor: string;
  status: MachineTaskStatus;
  exitCode: number | null;
  seconds: number | null;
  lastLine: string | null;
  files: string[];
  /** A pull request it opened (detected by the server). */
  prUrl?: string | null;
  branch: string | null;
  cwd: string | null;
  resumedFromId: string | null;
  resumedTaskId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  lastEventAt: string | null;
  createdAt: string;
  /** ADR 0044 (missions): writes in the mission's copy, only reads, or prepares the copy. */
  mode?: "write" | "read" | "setup" | null;
  /** The commits it started from and ended at ("O que mudou" per session). */
  startSha?: string | null;
  endSha?: string | null;
}

/**
 * The end of a mission (`complete_mission`, or `auto` when every plan item
 * is done and nothing runs): what was delivered, what to check (per-person
 * checks), Concluir missão / Pedir ajustes.
 */
export interface MissionDelivery {
  id: string;
  missionId: string;
  taskId: string | null;
  messageId: string | null;
  auto: boolean;
  summary: string;
  artifactIds: string[];
  paths: string[];
  checklist: { id: string; text: string; checkedBy: string[] }[];
  status: "pending" | "accepted" | "changes_requested" | "superseded";
  note: string | null;
  saveToWiki: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

/** `meta.missionCommand`: the executor asks to run a command off its allow list (the command card). */
export interface MissionCommandMeta {
  id: string;
  missionId: string;
  taskId: string;
  tool: string;
  command: string;
}

/** A command the executor asked to run, and what became of it. */
export interface MissionCommand extends MissionCommandMeta {
  state: "pending" | "allowed" | "denied" | "expired";
  /** "Aprovar sempre": the rules it adds (`Bash(swift *)`). */
  rules: string[];
  decidedBy: string | null;
  decidedAt: string | null;
  always: boolean;
  /** "Aprovar sempre para o agente" is offered: the kind of command it keeps (`gh issue create`). Older servers leave it out. */
  agentKind?: string | null;
  /** The person chose it. */
  forAgent?: boolean;
  createdAt: string;
  expiresAt: string;
}

/** A mission command card's answer: `always` for the rest of the mission, `agent` that kind for the agent for good. */
export type MissionCommandDecision = "allow" | "deny" | "always" | "agent";

export interface BrainModelOption {
  /** What is stored and passed to the CLI (`--model opus`, `-m gpt-…`). */
  value: string;
  label: string;
  /** The model id behind an alias (Claude Code's `opus` → `claude-opus-5-6`). */
  modelId?: string;
  recommended?: boolean;
  /** Its context window in tokens: which context limits are worth offering with it. */
  contextWindow?: number;
  /**
   * Cursor (ADR 0114): its CLI said the person's plan includes it. Other models Cursor bills at API prices; absent
   * when the CLI didn't say.
   */
  inPlan?: boolean;
  /** OpenCode (ADR 0132): a model of OpenCode's free tier (no key, no cost). */
  free?: boolean;
}

export type SimulationStepStatus =
  | "selected"
  | "skipped_ceiling"
  | "skipped_limited"
  | "skipped_paused"
  | "skipped_offline"
  | "skipped_blocked_paid_api"
  | "skipped_policy"
  | "available_backup";

export type AgentSetupReason =
  /** Neither an admin nor its owner. */
  | "not_allowed"
  /** Its API model or key: only admins change them. */
  | "admins_only"
  /** The plan thinks only for its owner's agents, chosen by that owner (`params.owner`: whose, when not the caller's). */
  | "account_owner"
  /** That account's sign-in thinks for one agent, another one (`params.agent`). */
  | "account_single"
  /** It works on another computer (`params.computer`), or on none. */
  | "other_computer"
  /** It keeps its own plan, which lacks the model (`params.plan`, `params.model`). */
  | "model_missing"
  | "failed";

// Decisions and notifications

export interface RightHandApprovals {
  enabled: boolean;
  /** Creating agents other agents propose (no apps, open channels). */
  newAgents: boolean;
  /** Model on the same AI account, budget and open channels of an existing agent. */
  agentChanges: boolean;
  /** What it may add to one agent's budget in a month. */
  budgetCapNanoUsd: number;
  guidance: string;
  /** Three decisions undone in a week stopped it. */
  pausedAt: string | null;
  rightHand: { id: string; name: string } | null;
  /** What the person may decide themselves now: a kind they can't is greyed. */
  mayDecide: { newAgents: boolean; agentChanges: boolean };
  caps: { decisionsPerDay: number; newAgentsPerDay: number; monthNanoUsd: number };
  used: { decisionsToday: number; newAgentsToday: number; monthNanoUsd: number };
}

export interface CardDelegate {
  agentId: string;
  forUserId: string;
  state: "deciding" | "approved" | "passed" | "outside" | "own" | "limit" | "undone";
  reason?: string;
  decisionId?: string;
  at: string;
  undoUntil?: string;
  undoneByUserId?: string;
}

export interface RoutineAlertReply {
  text: string;
  at: string;
  messageId: string;
  channelId: string;
}

export interface AlertMessageRef {
  routineId?: string;
  key: string;
  title: string;
  routineName?: string;
}

export interface RunFailure {
  key: string;
  agentId: string;
  channelId: string;
  threadId?: string;
  messageId: string;
  label?: string;
}

// Governance and safety

export type DomainPolicyMode = "off" | "denylist" | "allowlist";

export type DlpMode = "off" | "audit" | "approve" | "block" | "redact";

export type DlpScope = "outbound" | "all_tools";

export type DlpDetectorId = "cpf" | "cnpj" | "creditCard" | "email" | "phoneBr" | "pixKey" | "customTerm";

export type CodeExecApprovalScope = "all" | "host_and_risky";

export type MandatoryApprovalCategory =
  | "external_send"
  | "delete"
  | "deploy"
  | "code_exec"
  | "browser_act"
  | "financial";

export interface DlpDetectorsConfig {
  cpf: boolean;
  cnpj: boolean;
  creditCard: boolean;
  email: boolean;
  phoneBr: boolean;
  pixKey: boolean;
}

export interface DlpFinding {
  detector: DlpDetectorId;
  count: number;
  /** At most `DLP_SAMPLES_PER_DETECTOR` distinct samples, each masked by `maskDlpSample`: never the raw value. */
  samplesMasked: string[];
}

export interface DlpTestResult {
  matched: boolean;
  findings: DlpFinding[];
  /** The text as `redact` would send it. */
  redacted: string;
}

export interface AiSourcesPolicyConfig {
  allowSubscriptions: boolean;
  allowFreeModels: boolean;
  blockPaidApis: boolean;
}

export interface GovernanceStats {
  totalGuardrailEvents: number;
  dlpDetections: number;
  dlpBlocks: number;
  dlpRedactions: number;
  domainBlocks: number;
  outboundBlocks: number;
  promptInjections: number;
  policyRefusals: number;
  usageCaps: number;
  approvalsDenied: number;
}

export interface GovernanceEvent {
  id: string;
  at: string;
  kind: string;
  action: string;
  actorName: string | null;
  actorType: string;
  /** One line in English from the server; the apps say it in the person's words from `kind`. */
  summary: string;
  outcome: string | null;
  refusal: string | null;
}

/**
 * How the person sees the sidebar's agents and what they pinned (`view` in the same `sidebar_items` row): the AGENTES
 * order, whether a manager shows the agents that don't talk to them, and the pinned agents, channels and people (agent,
 * channel and user ids, in order). `pins: null` means never saved: the apps pin the person's own agents then.
 */
export interface SidebarView {
  agentSort: AgentSort;
  showAllAgents: boolean;
  pins: SidebarPins | null;
  /** Agents hidden from my AGENTES (Ctrl+K still finds them), agent ids. */
  hiddenAgents: string[];
  /**
   * The person's own categories of conversations in the lab's sidebar (docs/adr/doug-0045-simple-mode.md, addendum
   * 2026-11-26), in their order: each a name and its conversations as `a:<agent id>`, `p:<user id>` or `c:<channel
   * id>`, one category per conversation.
   */
  folders: SidebarFolder[];
  /**
   * The pages the person keeps on the rail beside the conversations, in their order (docs/adr/doug-0045-simple-mode.md,
   * addendum 2026-12-08): page ids the apps know (`RAIL_PAGES` in packages/client/src/lib/rail-pages.ts), the rest
   * under "…". `null` until the person chooses: the apps' default.
   */
  rail: string[] | null;
  /**
   * The pinned conversations in the person's own order, whatever their kind (docs/adr/doug-0045-simple-mode.md,
   * addendum 2026-12-08, "the pinned faces, moved by hand"): keys as a category's (`a:<agent id>`, `p:<user id>`,
   * `c:<channel id>`), only of what `pins` holds. A pin with no place here stands before the ones that have one, in
   * the kinds' order (agents, people, groups), which is the whole order while this is empty.
   */
  pinOrder: string[];
  /**
   * The person's categories and the team's sectors on Todas in the person's own order
   * (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-25): `lab:folder:<category id>` or `group:<sector id>`. One
   * with no place here stands after the others; empty, the categories come before the sectors.
   */
  partOrder: string[];
  /** The rail with its pages' names and counts, or the icons alone (docs/adr/doug-0227-sidebar-choices.md). */
  railLook: RailLook;
  railSide: RailSide;
  chatSide: RailSide;
  avatarSize: (typeof SIDEBAR_AVATAR_SIZES)[number];
  /** Until a custom layout is saved the width belongs to this device. */
  chatWidth: number | null;
  /** Each of the person's WhatsApp numbers as a part of the conversations, and what is unread there among the unread. */
  whatsapp: boolean;
}

export interface SidebarFolder {
  id: string;
  name: string;
  items: string[];
}

export interface BlockedPerson {
  userId: string;
  name: string;
  blockedAt: string;
}

// Tasks and usage

export interface HiddenTasks {
  /** Tasks still on. */
  total: number;
  /** Of them, running now. */
  working: number;
  /** Per agent: its tasks still on. */
  byAgent: Record<string, number>;
}

export interface TaskNow {
  /** The tool's name (`browser_do`, `run_code`, `github_create_pull_request`…). */
  tool: string;
  /** A short label: the command, the issue, the file (built-in tools only). */
  detail: string | null;
  /** The app, for a connector's tool. */
  connector: string | null;
  /** The service it works in, for its logo (`ToolDefinition.service`), and a custom server's own icon. */
  service: string | null;
  serviceIcon: string | null;
  at: string;
}

export interface UsageModelShare {
  model: string;
  provider: string;
  /** Its tokens came from a plan; `costUsd`, when shown, is the list price, not a charge. */
  plan: boolean;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Null: not shown to this viewer, or the model has no known price. */
  costUsd: number | null;
  /** US$ per million tokens, when known and money is shown. */
  price: { input: number; output: number } | null;
}

// Task manager and computer queues

export type AgentWorkState = "you" | "working" | "approval" | "answer" | "computer" | "outage" | "queued" | "later";

export interface QuotaWait {
  until?: string;
}

export interface AgentWork {
  state: AgentWorkState;
  /** With `you`: what it waits on the viewer for. */
  ask: "approval" | "answer" | null;
  /** Working: since the hand-off, else the run's start. Waiting or in line: since the wait began. ISO. */
  since: string;
  runId: string;
  /** Where it shows, when the viewer reads that conversation; null otherwise (and for a routine's work). */
  channelId: string | null;
  channelKind: "channel" | "dm" | "task" | "file" | null;
  /** A channel's name; null for a DM or a task's conversation. */
  channelName: string | null;
  /** Null: the conversation's main timeline. */
  threadId: string | null;
  /** The reply of the run that handed it off, once posted: where a click lands. */
  messageId: string | null;
  /** The agent that handed it off, when the viewer reads where. */
  forAgentId: string | null;
  /** A routine's work (or work a routine handed off): it holds no conversation. */
  routine: boolean;
  /** How many runs it has on, whatever the viewer reads of them. */
  count: number;
  /** With `later`: when it comes back to that conversation. */
  at?: string;
  /** With `outage`: it waits on a spent AI quota (docs/adr/doug-0122), with when it renews if the provider said. */
  quota?: QuotaWait;
}

export type AgentPresence = "online" | "busy" | "away" | "out" | "offline";

export type AgentStatusKind =
  | "task"
  | "routine"
  | "mission"
  | "channel"
  | "browsing"
  | "coding"
  | "files"
  | "wiki"
  | "planning"
  | "data"
  | "mail"
  | "connector"
  | "computer"
  | "waiting_approval"
  | "waiting_answer"
  | "waiting_computer"
  /** In line for room on a shared computer (`computer-queue.ts`). */
  | "queued_computer"
  | "waiting_plan"
  | "waiting_budget"
  | "provider_down"
  /** Out of office (§12): its plan hit its limit, back at `until` (null: the plan didn't say when). */
  | "out_of_plan"
  /** Out of office (§12): its monthly budget is spent, back at `until` (the next month). */
  | "out_of_budget"
  /** Long work in the background (ADR 0121): `subject` its title (only where everyone may read it), `count` how many. */
  | "work";

export interface AgentStatusLine {
  by: "self" | "auto" | "wait";
  text: string | null;
  kind: AgentStatusKind | null;
  subject: string | null;
  emoji: string | null;
  until: string | null;
  /** With `provider_down`: it waits on a spent AI quota instead, with when it renews if known. */
  quota?: QuotaWait;
  /** Since when (a work's start). */
  since?: string;
  /** How many background works it is on (with `kind` `work`), or conversations wait for it (out of office). */
  count?: number;
  /** A second work's title, for "Em 2 trabalhos: A e B". */
  second?: string | null;
  /** One work that waits: on what (`approval`, `answer`, `plan`, `computer`, `line`). */
  wait?: "approval" | "answer" | "plan" | "computer" | "line";
}

export interface AgentStatusView {
  agentId: string;
  presence: AgentPresence;
  status: AgentStatusLine | null;
  /** Its last run's end (or now while one is going), ISO; null = it never worked. */
  activeAt: string | null;
  /**
   * Something of its own is thinking now (a run, or long work at work): the apps draw it at work whatever they read of
   * its AI, which for the right hand is each viewer's own.
   */
  working: boolean;
  /** For one viewer (`agentStatuses`): its most important work and where it shows (`agent-work.ts`); null: none. */
  work?: AgentWork | null;
}

export type WorkStatus = "queued" | "live" | "done" | "failed" | "canceled";

export interface WorkView<Step = { id: string; text: string; state: "todo" | "doing" | "done" }> {
  id: string;
  agentId: string;
  channelId: string;
  title: string;
  status: WorkStatus;
  /** While live, what its run does: works, waits on a person, its plan or its computer, or waits in line. */
  state: "working" | "waiting_approval" | "waiting_input" | "paused" | "waiting_computer" | "queued" | null;
  how: "agent" | "auto";
  anchorMessageId: string;
  /** Where its updates are (the anchor's thread, or the thread the ask was in). */
  threadId: string | null;
  homeThreadId: string | null;
  runId: string | null;
  requestedByUserId: string | null;
  startedAt: string;
  finishedAt: string | null;
  nextUpdateAt: string | null;
  /** When the agent expects to be done; null: it didn't say. */
  estimateAt: string | null;
  lastUpdate: { text: string; at: string; seq: number } | null;
  /** Waiting on an answer: what its run asked (the first if it asked several), and the message that holds the card. */
  question: { text: string; messageId: string | null; requestedForUserId: string | null } | null;
  plan: Step[];
  issue: { id: string; number: number } | null;
  resultMessageId: string | null;
  /** Queued: its place in its agent's line (1 = next). */
  queuePosition: number | null;
  /** Paused on usage: when it goes on, when known. */
  pausedUntil: string | null;
  /** Stopped by a person: who. */
  canceledByUserId: string | null;
  /** The right hand that made that stop at their word. */
  canceledByAgentId: string | null;
  errorCode: string | null;
  /** True while paused after a computer drop and scheduled to resume automatically when it returns. */
  retrying?: boolean;
}

export interface WorkingStep {
  text: string;
  state: "todo" | "doing" | "done";
  detail: string | null;
}

export interface WorkingRun {
  runId: string;
  agentId: string;
  channelId: string;
  channelKind: "channel" | "dm";
  /** Null for a DM. */
  channelName: string | null;
  /** Null: the main timeline (DMs are flat). */
  threadId: string | null;
  status: "queued" | "running" | "waiting_approval" | "waiting_input";
  startedAt: string | null;
  createdAt: string;
  /** What it works on, in a few words: the thread's title, never the words of its first message (null: say where). */
  label: string | null;
  /** Messages sent to it while it works that it hasn't read yet. */
  pendingMessageIds: string[];
  /** A routine's work in the background: it holds no conversation (people's messages never go to it). */
  background: boolean;
  /**
   * Long work (ADR 0121): what it is, its plan's progress and steps (the agent's own words, with what each found or
   * uses) and since when. Null: a conversation's run.
   */
  work: {
    id: string;
    title: string;
    plan: { done: number; total: number } | null;
    steps: WorkingStep[];
    since: string;
  } | null;
  /** Work another agent handed it (`tell_agent`, `ask_agent`): that agent. Its place is where it was handed off. */
  forAgentId: string | null;
  /** The reply that handed it off, once posted (null for the agent's own work). */
  anchorMessageId: string | null;
}

export interface QueueWhere {
  channelId: string;
  threadId: string | null;
  /** Two agents' private conversation, said only to who may see that work. */
  agents: boolean;
}

export interface QueueAccess {
  /** It sees this run in the task manager (`seesRunSql`): the row opens it. */
  canOpen: boolean;
  /** It may stop it (who asked, the agent's owner, an admin; the server checks again). */
  canStop: boolean;
}

interface QueueTurn extends QueueAccess {
  runId: string;
  agentId: string;
  purpose: QueuePurpose;
  where: QueueWhere;
}

export interface QueueWorking extends QueueTurn {
  /** When this turn asked the computer (ISO). */
  startedAt: string;
  /** Its start plus the agent's typical computer turn, never sooner than 30 s from now; null with no basis. */
  estimatedEndAt: string | null;
  /** Past its agent's typical turn: there is no honest end to give (`estimatedEndAt` is null). */
  overdue: boolean;
}

export interface QueueWaiting extends QueueTurn {
  /** A person waits on it: it goes first. */
  people: boolean;
  /** 1 = next. */
  position: number;
  estimatedStartAt: string | null;
  /** Who it waits for: for the head, the running turn expected to end first; behind it, the agents ahead in line. */
  after: string[];
}

export interface ComputerQueue {
  machineId: string;
  name: string;
  working: QueueWorking[];
  waiting: QueueWaiting[];
  /**
   * The computer turned a waiting turn away for memory (`roomRefused`). False with a line that only waits for the
   * pacing between agents' asks (`ROOM_ASK_SPACING_MS`): it starts in seconds, so it gets no start estimates either,
   * which assume each turn waits for one on the computer to end.
   */
  full: boolean;
}

export interface QueuePosition {
  machineId: string;
  position: number;
  of: number;
  people: boolean;
  /** When it should start, from the line's estimates; null with no basis. */
  estimatedStartAt: string | null;
}

export interface UsageSummary {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Null: no money for this viewer, no model had a price, or some model had none (the apps show tokens only). */
  costUsd: number | null;
  /** The amount is list price, not a charge (a plan paid for the tokens). */
  estimated: boolean;
  calls: number;
  models: UsageModelShare[];
}

export type TaskStatus = "queued" | "running" | "waiting_approval" | "waiting_input";

export interface TaskWait {
  /** The wait's code: `usage_pause`, `plan_limit`, `budget`, `busy`, `work_queue`, or what keeps its computer away. */
  code: string;
  /** Runs with the same key wait on the same plan or budget (`usageWaitKey`). */
  key: string | null;
  /** The plan in words ("Claude"); null for a budget. */
  plan: string | null;
  /** A plan wait on one model's refusal (its own limit, the region it needs, switched off): the model's name, and which. */
  model: string | null;
  scope: "model" | "region" | "off" | "inactive" | null;
  /** That model is one "Automático" picked: the apps name "Automático", never it (`model` says the same). */
  auto?: true;
  /** Long work paused near a limit (`usage_pause`): how far along, and the plan's window. */
  percent: number | null;
  window: string | null;
  /** When the limit resets; null when unknown. */
  resetsAt: string | null;
  /** When it began waiting on its plan or budget (`usageWait.since`, across its re-parks); null when unknown. */
  since: string | null;
  /** The caller may press Continuar agora (`mayContinuePause`; the server checks again). */
  canContinue: boolean;
}

export interface TaskDelegation {
  /** The agent that asked. */
  agentId: string;
  /** What started the chain: a person, a routine, or an agent on its own. */
  origin: { kind: "person"; userId: string; name: string } | { kind: "routine"; name: string } | { kind: "agent" };
  /**
   * Where it was handed off (`anchorsSql`), when the caller reads that conversation: its thread and the reply that
   * handed it, once posted. Null: they don't, or nobody does (a routine's room).
   */
  from: {
    channelId: string;
    channelKind: "channel" | "dm" | "task" | "file";
    channelName: string | null;
    threadId: string | null;
    messageId: string | null;
    /** The thread's title (≤ 80, plain text), never a message's words (`labelOf`); null without one. */
    label: string | null;
  } | null;
}

export interface TaskBase {
  runId: string;
  agentId: string;
  channelId: string;
  channelKind: "channel" | "dm";
  /** Null for a DM (and a routine's room). */
  channelName: string | null;
  /** A conversation only agents are in: nobody can open it, its steps say what happens there. */
  betweenAgents: boolean;
  /** Null: the main timeline. */
  threadId: string | null;
  startedAt: string | null;
  /** What it works on: the long work's title, else the thread's, never its first message's words (≤ 80, plain text). */
  label: string | null;
  /** A routine's background run. */
  background: boolean;
  /** The routine behind it, for a background run. */
  routine: { id: string; name: string } | null;
  /** Absent when the task has made no model call. */
  usage?: UsageSummary;
}

export interface ManagedTask extends TaskBase {
  status: TaskStatus;
  createdAt: string;
  /** Long work (ADR 0121): its plan's progress. */
  plan: { done: number; total: number } | null;
  /** Expected finish of the long work, when the agent supplied one. */
  estimateAt?: string | null;
  /** Who asked: a person's name, or null (another agent, a routine, an event). */
  requester: { userId: string; name: string } | null;
  /** Another agent asked it, in their private conversation. */
  delegation: TaskDelegation | null;
  /**
   * What the latest agent to ask it asked, one line (`consultSubject`): what its row is called by. Null unless the caller
   * reads where it was handed off (`delegation.from`): the question's words come from a conversation they may not read.
   */
  subject: string | null;
  /** What it asked of other agents and is still on or not started, all the way down: they stop with it in one action. */
  helpers: number;
  /** The brain it thinks with (`model`, `claude_code`, `codex`, `cursor`); null before its first turn. */
  brain: string | null;
  /** The agent's computer, for a computer brain or computer tools. */
  machine: { id: string; name: string } | null;
  now: TaskNow | null;
  /** Tool calls so far. */
  steps: number;
  /** Messages sent to it while it works that it hasn't read yet. */
  pendingMessageIds: string[];
  /** The caller may stop it (`mayStopRun`: who asked, the agent's owner, an admin; the server checks again). */
  canStop: boolean;
  /**
   * What a `waiting_input` run waits on when it isn't a person: its computer with no room for the turn
   * (`computer_busy`), its computer away (`computer_offline`), its plan's limit (`plan`) or the agent's budget
   * (`budget`). Null: it waits on a person's answer, or it isn't waiting.
   */
  held: "computer_busy" | "computer_offline" | "plan" | "budget" | null;
  /**
   * Its place in its computer's line for room (`computer_busy`, ADR 0032 "Calm waits"), as the line's own view gives
   * it (`computerQueue`). `people`: a person waits on it (it goes before agents' work).
   */
  line: QueuePosition | null;
  /** Why a `waiting_input` run waits on no person's answer yet; null for any other run. */
  wait: TaskWait | null;
  /**
   * How it stands for the caller, as an agent's line says it (`workStateOf`, ADR 0084 addendum): waiting on them, at
   * work, a wait on someone or something else, or in line, and since when by the lists' clock (work another agent
   * handed it from the hand-off, a wait from its own start, a card's when it waits on a person). Null: it waits on its
   * plan or budget (`held` says which).
   */
  work: {
    state: AgentWorkState;
    since: string;
    /** The card it waits on, when it waits on a person (the oldest): its message, where its row opens. */
    card: string | null;
    /** With `outage`: it waits on a spent AI quota, with when it renews if known (`AgentWork.quota`). */
    quota?: { until?: string };
  } | null;
}

export interface EndedTask extends TaskBase {
  status: "done" | "failed" | "canceled";
  finishedAt: string;
  /** Stopped by a person: who, and the agent that stopped it at their word (the right hand). */
  stoppedBy: { userId: string; name: string; agentId?: string } | null;
}

export interface TaskManagerView {
  tasks: ManagedTask[];
  ended: EndedTask[];
  hidden: HiddenTasks;
  /** The workspace's computers with turns running or waiting: counts only (everyone sees the line, not its content). */
  computers: ComputerSummary[];
  /** Per agent with work in the last hour: tool calls per minute, `ACTIVITY_MINUTES` points, oldest first. */
  activity: Record<string, number[]>;
  /** "Retornos": the returns agents set that are still to come, where the caller reads (`pendingReturns`). */
  followUps: PendingReturn[];
  /** The returns canceled since `since` ("Terminadas hoje"), the latest first. */
  canceledFollowUps: CanceledReturn[];
  /**
   * The caller's tasks done since `since`, all of them (`ended` stops at `TASK_MANAGER_ENDED_MAX`). Only when asked
   * (`doneToday: true`): a count over every finished run, which callers polling for the tasks alone never show.
   */
  doneToday?: number;
}

export interface ComputerSummary {
  id: string;
  name: string;
  /** Turns running on it now (people's and agents'), counted across the workspace. */
  working: number;
  /** Turns waiting for room (the line), counted across the workspace. */
  inLine: number;
}

export interface Reminder {
  id: string;
  message: string;
  /** When it fires; null once done. */
  at: string | null;
  timezone: string;
  /** When, in English ("tomorrow, Oct 16, at 09:00 (…)"): show `at` in the app's words instead. */
  description: string;
  forUserId: string;
  channelId: string;
  threadId: string | null;
  done: boolean;
}

// Mail

export interface MailImapInput {
  preset: string;
  address: string;
  password: string;
  label?: string;
  username?: string;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
}

export interface MailPolicy {
  /** Folders it may read; empty = all. */
  folders: string[];
  /** Only mail from these addresses or `@domain`s; empty = anyone. */
  senders: string[];
  /** Only mail from the last N days; null = no limit. */
  windowDays: number | null;
  /** Only send to these addresses or `@domain`s; empty = anyone (always asking). */
  allowedRecipients: string[];
  dailySendCap: number;
  /** Sends without asking (only with `allowedRecipients`). */
  sendWithoutAsking: boolean;
  /** The only address this agent sends from (one of the mailbox's); null = automatic (replies from where the email arrived). */
  fromAddress: string | null;
}

export interface AgentInbox {
  /** Whether this server gives agents mailboxes (`AGENT_MAIL_DOMAIN`). */
  available: boolean;
  domain: string | null;
  /** Whether replies can go out (the server's email sender delivers). */
  sends: boolean;
  /** A free address to offer when there is no mailbox yet. */
  suggested: string | null;
  /** The workspace's part every new address here ends with (`acme` in `rosa.acme@…`); null with a mailbox or off. */
  workspacePart: string | null;
  mailbox: {
    accountId: string;
    address: string;
    unread: number;
    /** The routine that wakes the agent on each message; null when there is none (deleted, or never made). */
    routine: { id: string; active: boolean } | null;
  } | null;
}

// Data access and browsing

export type DataSourceKind = "connection" | "database";

export type DataClassification = "publica" | "interna" | "confidencial" | "sensivel";

export interface DataDictionaryTerm {
  term: string;
  meaning: string;
}

export interface DataCatalogEntry {
  kind: DataSourceKind;
  sourceId: string;
  /** The business domain ("Financeiro", "Contratos"). */
  domain: string;
  /** The person responsible for the source (a member's id), or nobody yet. */
  ownerUserId: string | null;
  classification: DataClassification | null;
  /** What the source is and what it holds, in the business's words. */
  description: string;
  dictionary: DataDictionaryTerm[];
  /** How long the source keeps its data, in days (documented; the source applies it). */
  retentionDays: number | null;
  updatedAt: string;
  updatedByUserId: string | null;
}

export interface DataSource {
  kind: DataSourceKind;
  sourceId: string;
  /** The connection's or database's name, as people named it. */
  label: string;
  /** The connector's id (`github`, `gmail`) or the database's provider (`postgres`, `supabase`). */
  service: string;
  entry: DataCatalogEntry | null;
}

export interface DatabaseTable {
  schema: string;
  name: string;
  kind: string;
  rowsEstimate: number;
}

export interface DatabasePolicy {
  /** `schema.table` (`identPath`: quoted where needed, names kept exact); empty = every table. */
  tables: string[];
  /** `schema.table.column`, never read. */
  hiddenColumns: string[];
  /** Queries per day (UTC); null = no cap. */
  dailyQueryCap: number | null;
  /** Each query is cancelled past this. */
  timeoutSeconds: number;
  /** Whole-server connections: the only databases it may read (exact names); absent or empty = every one. */
  databases?: string[];
}

export type BrowserUnavailableReason =
  | "no_machine"
  | "machine_removed"
  | "outdated"
  | "switched_off"
  | "not_installed"
  | "not_reported";

// Computers and plan usage

export interface Hold {
  id: string;
  agentId: string;
  machineId: string;
  /** In the agent's words, for people. */
  what: string;
  why: string;
  kind: "program" | "browser" | "time";
  since: string;
  /** When it ends at the latest; null: when its program stops (or its browser closes). */
  until: string | null;
}

export interface PromptCache {
  /** Fresh input tokens, outside the cache. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** `inputTokens + cacheReadTokens + cacheWriteTokens`. */
  totalPromptTokens: number;
  /** `cacheReadTokens / totalPromptTokens`, 0–1; null with no prompt tokens at all. */
  cacheHitRate: number | null;
}

export interface OrgCostBreakdown {
  /** Estimated API-equivalent USD value of subscription (`billedTo = "plan"`) usage this month; null when no subscription model had a price. */
  apiEquivalentUsd: number | null;
  /** Total tokens consumed under subscriptions (`billedTo = "plan"`). */
  subscriptionTokens: number;
  /** Total calls under subscriptions (`billedTo = "plan"`). */
  subscriptionCalls: number;
  /** Actual workspace spend in USD (`paidApiUsd + paidCreditsUsd`). */
  paidActualUsd: number;
  /** Actual spend on the workspace's own API keys (`billedTo = "org"`). */
  paidApiUsd: number;
  /** Actual spend on credits/wallet and house AI (`billedTo = "wallet" | "house"`). */
  paidCreditsUsd: number;
  /** Platform-billed USD (`billedTo = "platform"`), present when > 0. */
  platformUsd?: number;
  /** Total tokens consumed on paid calls (`billedTo !== "plan"` and `costNanoUsd > 0`). */
  paidTokens: number;
  /** Total paid calls (`billedTo !== "plan"` and `costNanoUsd > 0`). */
  paidCalls: number;
  /** Total tokens consumed on zero-cost / free-tier models (`billedTo !== "plan"` and `costNanoUsd === 0`). */
  freeModelsTokens: number;
  /** Total calls on zero-cost / free-tier models (`billedTo !== "plan"` and `costNanoUsd === 0`). */
  freeModelsCalls: number;
}

export type MachineAccountKind = "claude_code" | "codex" | "cursor" | "opencode" | "grok" | "antigravity" | "devin";

export type PlanServes = "everyone" | "owner";

/** A plan's usage window: how much of it is used (0–100) and when it resets. */
export interface PlanWindow {
  kind: "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "monthly" | "other";
  /** `other`: the provider's name for it ("Extra usage", a model's name). */
  label?: string;
  usedPercent: number;
  resetsAt?: string;
}

/** A plan's usage limits, as the CLI on its computer said them (`at`); no token is ever read. */
export interface PlanUsage {
  windows: PlanWindow[];
  /** The plan refused a request for its limit (until a window resets). */
  limited?: boolean;
  source: "turn" | "probe";
  at: string;
  /**
   * Models at a limit of their own, by model id: until `until` (absent: unknown), `region` the model needs, or `off`
   * the plan refused it for the key. The usage views list them, one line each, as the quota per model.
   */
  models?: Record<string, { at: string; until?: string; region?: true; off?: true; inactive?: true }>;
  /** On a plan whose models have their own limits: the model that last answered with this key. */
  answered?: string;
}

export interface PlanWindowParts extends PlanWindow {
  /** Each agent's estimated part of `usedPercent`, biggest first; null for a window of unknown length (no estimate). */
  agents: { agentId: string; name: string; percent: number }[] | null;
}

export interface PlanAccountInfo {
  key: string;
  machineId: string;
  machineName: string;
  kind: MachineAccountKind;
  /** Null: the computer's own sign-in ("Conta deste computador"). */
  accountId: string | null;
  /** Null for the computer's own sign-in (the app names it). */
  label: string | null;
  plan: string | null;
  /** A key account's coding plan (`zai`, `kimi`…). */
  provider: string | null;
  /** Whose it is: its owner, or the person who connected the computer for its own sign-in. */
  ownerName: string | null;
  /** The viewer owns it. */
  mine: boolean;
  /** Its owner's eyes only. */
  email: string | null;
  signedOut: boolean;
  /** Who it thinks for (ADR 0059 §3); null for the computer's own sign-in, which thinks for its pairer's agents. */
  serves: PlanServes | null;
  /**
   * The same seat signed in on one computer by anyone in the workspace (its maker, plan and email, opaque): logins with
   * one `seat` are one account, whoever connected them. Per computer, as "Quem usa" changes a computer's logins
   * (`sameLogins`). Null where that isn't known (a key, or no email yet).
   */
  seat: string | null;
}

/**
 * What a plan's use was for: work one agent handed another (the run a consultation started), a routine's run (in the
 * background, no long work behind it), or the rest, people's conversations (calls with no run too: the router).
 */
export type PlanUseKind = "handoffs" | "people" | "routines";

export interface PlanAccountUsage extends PlanAccountInfo {
  /**
   * The plan's windows as last reported, each with the agents' parts, and the models at a limit of their own that
   * still hold (`models`: the quota per model, which the windows can't show); null: not known yet.
   */
  usage: (Omit<PlanUsage, "windows"> & { windows: PlanWindowParts[] }) | null;
  /** This month per agent, biggest first; `now`: the agent thinks with this account today. */
  agents: { agentId: string; name: string; tokens: number; now: boolean }[];
  monthTokens: number;
  /**
   * This month's tokens by what they were for, with each kind's estimated part of the window the agents' list splits
   * (the week, else the first with parts; null: none has parts). Kinds with neither are left out.
   */
  kinds: { kind: PlanUseKind; tokens: number; percent: number | null }[];
  /**
   * Handoffs between agents led the week with at least 30 points: the agent that took most of that handed work,
   * for the viewer to ask directly. Null otherwise, or when the viewer may not talk to it.
   */
  hint: { kind: "handoffs"; agentId: string } | null;
  /** `view_usage` only: what the month's tokens would cost through the API; null when no model has a price. */
  equivalentUsd?: number | null;
}

export interface ApiAgentUsage {
  agentId: string;
  name: string;
  /** API tokens this month. */
  tokens: number;
  /** This month's spend over its budget. */
  budgetPercent: number;
  /** `view_usage` only. */
  costUsd?: number;
  budgetUsd?: number;
  budgetIsDefault?: boolean;
}

export interface OrgPlanUsageView {
  /** `YYYY-MM` (UTC). */
  month: string;
  /** The viewer sees money (`view_usage`). */
  money: boolean;
  /** Every plan account worth showing, by computer: the accounts added there, and a computer's own sign-in agents used this month or think with now. */
  accounts: PlanAccountUsage[];
  /** The agents that spent through the API this month. */
  api: ApiAgentUsage[];
  /** The month's prompt cache across every agent, plan and API alike. */
  cache: PromptCache;
  /** The same per agent the viewer sees, the biggest prompt first. */
  cacheByAgent: ({ agentId: string; name: string } & PromptCache)[];
  /** The same per model, the biggest prompt first. */
  cacheByModel: ({ model: string } & PromptCache)[];
  /** `view_usage` only: 4-way separation of API-equivalent subscription value, subscription tokens, actual paid spend, and free models. */
  costBreakdown?: OrgCostBreakdown;
}

export interface AgentUsageSource {
  /** An account's key, `plan:<kind>` (plan rows from before accounts were recorded) or `api`. */
  key: string;
  type: "plan" | "api";
  kind: MachineAccountKind | null;
  /** Null: the API, an account no longer there (`removed`), or plan usage from before accounts were recorded. */
  account: PlanAccountInfo | null;
  /** A plan account that was removed (or its computer). */
  removed: boolean;
  tokens: number;
  /** Share of the agent's month, 0–100. */
  share: number;
  /** The last day it was used this month (`YYYY-MM-DD`). */
  lastDay: string | null;
  /** The account it thinks with now. */
  now: boolean;
  /** `view_usage` only. Plan: what it would cost through the API (null: no price); API: what it cost. */
  equivalentUsd?: number | null;
  costUsd?: number;
  /** API: this month's spend over the agent's budget. */
  budgetPercent?: number;
}

export interface AgentPlanUsageView {
  month: string;
  money: boolean;
  tokens: number;
  /** `view_usage` only: its plan tokens priced at API rates (null: no price). */
  equivalentUsd?: number | null;
  /** Now first, then the biggest. */
  sources: AgentUsageSource[];
  /** Every day of the month so far (UTC): tokens per source key. */
  days: { date: string; tokens: Record<string, number> }[];
  /** The account it thinks with now, with its windows and every agent's part; null on the API. */
  current: PlanAccountUsage | null;
  /** Its month's prompt cache. */
  cache: PromptCache;
  /** The same per model, the biggest prompt first. */
  cacheByModel: ({ model: string } & PromptCache)[];
}

export interface DeviceJoinRequest {
  id: string;
  linkId: string;
  name: string;
  hostname: string;
  os: string;
  arch: string;
  ip: string;
  location: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface ConnectLink {
  id: string;
  /** `ABCD-EFGH`. */
  code: string;
  expiresAt: string;
  commands: { unix: string; windows: string };
}

// Portal, voice and integrations

export interface PortalAgentWork {
  agentId: string;
  state: "working" | "queued";
  place: number | null;
}

export interface PortalContact {
  id: string;
  name: string;
  email: string | null;
  /** Digits only, country code first. */
  whatsapp: string | null;
}

export interface LiveSpeakerAsk {
  moment?: "person" | "after" | "during";
  /** The agent talking now and its words so far (`during`), or the one that just finished (`after`). */
  speaking?: { agentId: string; text?: string } | null;
  /** Agents that may not take the word now (the room's limits, kept by the host's app). */
  skip?: string[];
}

export interface IntegrationApp {
  id: string;
  name: string;
  color: string;
  channels: { channelId: string; canPost: boolean }[];
  /** The live token's last four characters; null once revoked. */
  tokenHint: string | null;
  tokenCreatedAt: string | null;
  webhookUrl: string | null;
  webhookLastAt: string | null;
  /** `http_<status>`, `network` or `address_refused`; null when the last delivery went through. */
  webhookLastError: string | null;
  createdByUserId: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface IntegrationAppInput {
  name: string;
  color?: string;
  channels: { channelId: string; canPost: boolean }[];
  /** An https address that gets agents' replies; null or absent: the app polls. */
  webhookUrl?: string | null;
}
export * from "./studio-api";

interface RoutineAlertActions {
  primaryAction?: string;
  secondaryAction?: string;
  whereLabel?: string;
}

export interface RoutineAlertCardDiff extends RoutineAlertActions {
  kind: "diff";
  before: { title: string; detail?: string };
  after: { title: string; detail?: string };
}

export interface RoutineAlertCardConversation extends RoutineAlertActions {
  kind: "conversation";
  from: string;
  channel?: string;
  incoming?: string;
  draft: string;
  time?: string;
}

export interface RoutineAlertCardBudget extends RoutineAlertActions {
  kind: "budget";
  current: string;
  proposed: string;
  note?: string;
  series?: number[];
  seriesLabel?: string;
}

export interface RoutineAlertCardChoices extends RoutineAlertActions {
  kind: "choices";
  options: { label: string; detail?: string; recommended?: boolean }[];
}

export interface RoutineAlertCardChecklist extends RoutineAlertActions {
  kind: "checklist";
  items: { label: string; detail?: string; tag?: string }[];
}

export interface RoutineAlertCardRelease extends RoutineAlertActions {
  kind: "release";
  branch: string;
  summary?: string;
  checks?: { label: string; tone?: "ok" | "warn" | "bad" }[];
}

export interface RoutineAlertCardAccess extends RoutineAlertActions {
  kind: "access";
  target: string;
  scopes?: string[];
}

export interface RoutineAlertCardMedia extends RoutineAlertActions {
  kind: "media";
  items: { title: string; channel?: string; when?: string; preview?: string }[];
}

/** Structured, sanitized visual card payload for ready-to-decide routine alerts (doug-0165 addendum). */
export type RoutineAlertCard =
  | RoutineAlertCardDiff
  | RoutineAlertCardConversation
  | RoutineAlertCardBudget
  | RoutineAlertCardChoices
  | RoutineAlertCardChecklist
  | RoutineAlertCardRelease
  | RoutineAlertCardAccess
  | RoutineAlertCardMedia;

export interface NotificationActor {
  type: "user" | "agent";
  id: string;
}

export interface NotificationSource<ScreenKind> {
  channelId?: string;
  threadId?: string;
  messageId?: string;
  dmId?: string;
  issueId?: string;
  issueNumber?: number;
  topicId?: string;
  approvalId?: string;
  questionId?: string;
  missionId?: string;
  routineId?: string;
  /** A computer connected to the organization (ADR 0036). */
  machineId?: string;
  /** An agent's browser handoff (ADR 0040). */
  handoffId?: string;
  /** Which of the agent's screens it is on, when not its browser (ADR 0058). */
  screen?: ScreenKind;
  /** `change_request`: the proposed change to decide (ADR 0137). */
  proposalId?: string;
  /** `change_request` of a right hand's catalog card (`messageId`): the action's id. */
  action?: string;
  /** `agent_unreached`: the routine's creator, whom the agent's owner may let talk to `agentId`. */
  userId?: string;
  /** The agent held on agentes.chat Cloud (`org_standing` to `agent_hold`, its name in `label`); a widget's agent. */
  agentId?: string;
  /** A board (ADR 0135): `widget_alert`, `widget_failed`, `dashboard_proposal`. */
  dashboardId?: string;
  /** A widget (ADR 0135): `widget_alert`, `widget_failed`. */
  widgetId?: string;
  /** A skill of the library (`skill_update`). */
  skillId?: string;
  /** A plan's account (`plan_lent`); a WhatsApp number (`whatsapp_needs_person`, `whatsapp_message`). */
  accountId?: string;
  /** A WhatsApp conversation of `accountId` (`whatsapp_needs_person`, `whatsapp_message`). */
  chatId?: string;
  /**
   * `device.join_request`: the computer asking to join (`POST …/devices/requests/{id}/approve`);
   * `device.access_request`: the agent's request to use a device (`POST …/devices/access-requests/{id}/decide`).
   */
  requestId?: string;
  /** A phone reached through a connected computer (bring your own devices). */
  phoneId?: string;
  /** `device.in_use`, `device.waiting`, `device.access_request`: the agent's run on the device. */
  runId?: string;
  /** `company_request`: the company's request on the installation's page (`GET …/companies/{id}`). */
  companyRequestId?: string;
  /** A message in a live file's conversation (ADR 0199): the file, which the apps open with it at `messageId`. */
  artifactId?: string;
  /** A kanban/CRM board and card (doug-0088): the apps open the board or the specific card. */
  boardId?: string;
  cardId?: string;
  /** `routine_alert`: validated external https URL when `ref.kind === "url"` (doug-0165 addendum). */
  url?: string;
  /** `routine_alert`: human label of the referenced destination (e.g. "Calendário de marketing"). */
  refLabel?: string;
  /** Channel name, thread title, issue title, topic title, mission or routine name, widget or board title. */
  label?: string;
}

export interface NotificationLatest<PreviewMeta, PreviewMediaKind, ApprovalOrigin> {
  /** Snippet of the latest message, comment, question or summary (plain text, ≤ 280 chars); an approval's why. */
  text?: string;
  /** A message with only a GIF or a sticker (ADR 0091), or a voice message (ADR 0100): which one, so the apps say it in the person's language. */
  media?: PreviewMediaKind;
  /** A body the server wrote (`previewMeta`): `text` is its English, the apps say it in the reader's language. */
  meta?: PreviewMeta;
  /** `routine_alert`: when what the routine found must be dealt with (ISO 8601), only when it has a deadline. */
  dueAt?: string;
  /** `routine_alert`: structured ready-to-decide Vidro card payload (doug-0165 addendum). */
  card?: RoutineAlertCard;
  /** `routine_alert`: the person's latest reply sent to the agent's DM (preserved across re-reports). */
  reply?: RoutineAlertReply;
  /** `routine_alert`: optional specialist agent responsible for acting on the person's decision. */
  executorAgentId?: string;
  title?: string;
  emojis?: string[];
  quote?: string;
  statusFrom?: string;
  statusTo?: string;
  /** `org_standing`: the billing hold put on (`payment`, `unpaid`, `ended`; ADR 0079), in place of `text`. */
  billingHold?: string;
  steps?: { done: number; total: number; failedAt?: number };
  suggestions?: string[];
  expiresAt?: string;
  /**
   * `routine_paused`: why it paused itself; `routine_failed`: its failed run's code (coded reasons the app
   * translates).
   */
  reason?: string;
  /**
   * `widget_failed` with `missing_credential`: why its agent has no AI (`AgentAi.reason`, coded), kept apart from
   * `text`, which the island, the push and the phone show as it is.
   */
  detail?: string;
  /** `approval`: asked while nobody watched, by a routine (its name) or an unattended run (ADR 0053 §8). */
  origin?: ApprovalOrigin;
  /** `org_standing` to `agent_hold`: the hold's kind, `network` or `operator`, never its reason. */
  holdKind?: string;
  /** `org_standing` on agentes.chat Cloud: the apps read `text` as the restriction does, with how to contest it. */
  cloud?: boolean;
  /**
   * `join_request`: who asked, by name (they aren't members, so no actors), the first `MAX_NAMES` in the order they
   * asked: a merged row names whoever its time is from, and `count` says how many asked in all.
   */
  names?: string[];
  /** `join_request` from a member's suggestion (ADR 0090): who suggested, so a row of one says so. */
  suggestedBy?: string;
  /**
   * `ai_governance` `assessment_new_many`: the agents it told of (their names in `names`), so none is told of again
   * one by one (docs/adr/doug-0152-auditable-ai-governance.md).
   */
  agentIds?: string[];
  /** `wallet_credits`: the credits the wallet had left when it was told. */
  credits?: number;
  /** `computer_disk_full`: the share of the disk in use (0 to 1) and the GB left. */
  diskUse?: number;
  diskFreeGb?: number;
  /** `app_created`: how many of each kind (`agent`, `routine`, `skill`, `memory`, `channel`), summed as rows merge. */
  created?: Record<string, number>;
  /** `run_failed`: every run it stands for (`joinRunFailure`), one per agent and conversation. */
  failures?: RunFailure[];
  /** `run_failed` on a computer brain: the plan's name its cause may name ("the Claude account was disconnected"). */
  plan?: string;
  /** `plan_model_dropped`: the model the agent's turns run now. */
  nowModel?: string;
  /** `usage_limit`: the share of the person's limit used. */
  percent?: number;
  /** `usage_limit` to who decides: the limit, what "Aumentar" raises it to, where it comes from, this month's requests. */
  limitUsd?: number;
  /** `usage_cap`: the token limit reached (`limitUsd` holds the USD cap when monetary). */
  limitTokens?: number;
  raiseToUsd?: number;
  limitFrom?: string;
  runs?: number;
  /** `usage_limit`: the share of the requests made with the agent in `title`. */
  share?: number;
  /** `whatsapp_message` in a group: who wrote it, by the name their phone gives. */
  sender?: string;
  /** A reminder of what was left unread (`remindUnread`): how many things still wait on the person, this one included. */
  still?: number;
}

export interface NotificationView<NotificationKind, NotificationSource, NotificationLatest> {
  id: string;
  kind: NotificationKind;
  /** Goes into "Esperando você": it blocks an agent or a decision. */
  waiting: boolean;
  /** Most recent first, at most 10. */
  actors: NotificationActor[];
  /** Events merged into it (replies, comments, reactions). */
  count: number;
  source: NotificationSource;
  latest: NotificationLatest;
  readAt: string | null;
  doneAt: string | null;
  snoozedUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WaitingItem<NotificationKind, NotificationSource> {
  /** The inbox row: the apps act on it (done, snooze) and open it as they open any notification. */
  id: string;
  kind: NotificationKind;
  /** Who asks: the agent or the person; null when the wait has no one behind it (a workspace's notice). */
  asker: NotificationActor | null;
  /** Where it was asked and what it opens (the inbox's own shape, read by every opener). */
  source: NotificationSource;
  /** What is asked, in one line. */
  question: string;
  /** `routine_alert` (doug-0165): why it matters, in the agent's words, and its deadline when it has one. */
  detail?: string;
  dueAt?: string;
  card?: RoutineAlertCard;
  reply?: RoutineAlertReply;
  since: string;
}

/** Live conversation events (ADR 0010). A null thread addresses the main timeline.
 * The apps also describe older servers that always supplied the thread on a draft. */
export type ThreadEvent<Kind extends string, Thread = string | null> = {
  type: Kind;
  channelId: string;
  threadId: Thread;
};
export type MessageEvent<Kind extends string> = ThreadEvent<Kind> & { messageId: string };
export type RunEvent<Kind extends string, Thread = string | null, RunId = string> = ThreadEvent<Kind, Thread> & {
  agentId: string;
  runId: RunId;
};

/** Large posts travel by id. The run and author still clear the draft and typing indicator. */
export type MessageCreated<Message> = {
  type: "message.created";
  channelId: string;
  messageId: string;
  message?: Message;
  threadId?: string | null;
  agentRunId?: string | null;
  authorUserId?: string | null;
};

/** The client also reads older servers that sent null in optional tool fields. */
export type AgentToolEvent<Thread = string | null, Empty = never> = RunEvent<"agent.tool", Thread> & {
  /** Null ends the call. */
  tool: string | null;
  connector?: string | Empty;
  service?: string | Empty;
  serviceIcon?: string | Empty;
  /** Short label for a built-in tool. */
  detail?: string | Empty;
  toolUseId?: string;
  /** Words just before the call, in one line. */
  said?: string | Empty;
  /** Secrets masked before publication. */
  code?: { language: string; source: string } | Empty;
  command?: string | Empty;
  failed?: boolean;
  /** Summary and counts only. Never the actual output. */
  result?: string | Empty;
  outcome?: { code: string; count: number; of?: number; n?: number } | Empty;
  /** Arguments refused before the tool ran. */
  slip?: boolean;
  /** Waiting on a person. */
  held?: boolean;
  autoApproved?: { by: string | null; reads: boolean } | Empty;
  /** The refusal and its code. */
  why?: string | Empty;
  refusal?: string | Empty;
  /** Without a toolUseId this identifies the answer to an earlier permission prompt. */
  requestId?: string | Empty;
};

export type RunWait = {
  /** A provider outage, possibly a spent quota. */
  outage?: true;
  quota?: { until?: string };
  /** Waiting for room on a computer or for it to come back. */
  computer?: "queued" | "away" | "line";
  usage?: "plan" | "budget";
  errorCode?: string;
  errorParams?: Record<string, string>;
};

type RunEnd = RunWait & {
  status: "done" | "failed" | "waiting_approval" | "waiting_input" | "canceled";
  /** The run ended without an answer. */
  passed?: true;
};
export type FinishedRun<Thread = string | null> = RunEvent<"run.finished", Thread> & RunEnd & { error?: string };
export type HandledMessage = RunEnd & {
  type: "message.handled";
  channelId: string;
  messageId: string;
  agentId: string;
  runId: string;
  /** A refusal before the first turn, e.g. no_ai. */
  reason?: string;
};

type Consultation = {
  consultedAgentId: string;
  consultationId?: string;
  parentConsultationId?: string | null;
  /** Work handed off without a question (ADR 0095). */
  kind?: "note";
};
export type AgentReasoningEvent<Thread = string | null> = RunEvent<"agent.reasoning", Thread> & {
  text: string;
  reset?: true;
};
export type RunReadEvent = RunEvent<"agent.run.read"> & { messageIds: string[] };
export type AgentToolOutputEvent = RunEvent<"agent.tool.output"> & {
  toolUseId?: string;
  stream: "stdout" | "stderr";
  text: string;
};
export type AgentPlanEvent<Thread = string | null> = RunEvent<"agent.plan", Thread> & {
  plan: { text: string; state: "done" | "now" | "next" }[];
};

/** A step from a computer brain with no corresponding agent.tool call. */
export type AgentStepEvent<Thread = string | null, Empty = never> = RunEvent<"agent.step", Thread> & {
  tool: string;
  said?: string | Empty;
};

export type ConversationEvent<Thread = string | null, Empty = never> =
  | AgentToolEvent<Thread, Empty>
  | AgentStepEvent<Thread, Empty>
  | AgentPlanEvent<Thread>
  | AgentToolOutputEvent
  | (RunEvent<"agent.consulting"> & Consultation)
  | (RunEvent<"agent.consulted"> & Consultation & { status: "answered" | "expired" | "failed" })
  /** Reload a question or hand-off whose wait changed. */
  | { type: "agent.consultation"; channelId: string; threadId: string | null; runId: string; consultationId: string }
  | (RunEvent<"agent.browser.waiting", Thread> & {
      wait: {
        profileId: string;
        name: string;
        holder: { type: "agent"; agentId: string; since: string } | { type: "person"; userId: string; since: string };
      } | null;
    })
  | (RunEvent<"agent.retrying", Thread> & { retry: { attempt: number; delayMs: number | null; at: string } | null })
  | RunEvent<"agent.typing", Thread>
  | AgentReasoningEvent<Thread>
  /** A key starts an empty stretch. Replace its suffix from at, or attach only cards at -1. */
  | (RunEvent<"agent.draft", Thread> & { key: string; at: number; text: string; cards?: AnswerCard[] })
  /** Received by a computer during a turn. A read receipt follows once it confirms. */
  | (RunEvent<"agent.run.delivered"> & { messageIds: string[] })
  /** Unread messages moved to a new run when this one ended. */
  | (RunEvent<"agent.run.redispatched"> & { newRunId: string; messageIds: string[] })
  | (RunEvent<"agent.run.released"> & { messageId: string })
  | RunEvent<"agent.passed">
  | (RunEvent<"agent.run.wait_message"> & {
      messageId: string;
      waitKind: string;
      outcome: "resolved" | "woke" | "held";
    })
  | { type: "user.typing"; channelId: string; threadId: string | null; userId: string; ttlMs: number; kind?: "voice" }
  | { type: "message.routing"; channelId: string; messageId: string; step: "plan" }
  | {
      type: "channel.member_added" | "channel.member_removed" | "channel.member_updated";
      channelId: string;
      member: { type: "person" | "agent"; id: string; autoReply?: boolean };
    }
  | {
      type: "message.pinned";
      channelId: string;
      messageId: string;
      threadId: string | null;
      pinnedByUserId: string;
      pinnedAt: string;
    }
  | { type: "message.unpinned"; channelId: string; messageId: string }
  | {
      type: "conversation.session";
      channelId: string;
      sessionId: string;
      change: "started" | "summarized" | "renamed";
      startedByUserId?: string;
    }
  | { type: "channel.read"; channelId: string; userId: string; lastReadAt: string };

export type AuditOutcome = "done" | "failed" | "refused" | "pending";

/**
 * One row of the org's audit log (`GET …/audit`, admins): an agent's tool call
 * (`action: "tool.call"`, with an `outcome`) or a change (`approval.approved`,
 * `routine.created`…; `outcome` null).
 */
export interface AuditRow {
  id: string;
  at: string;
  /**
   * Who acted: `person` only for what someone did by hand; work a job, a sync or a routine did for them is `system`,
   * `routine` or `agent` with `onBehalfOf` (docs/adr/doug-0152-auditable-ai-governance.md).
   */
  actor: { type: AuditActorType; id: string | null; name: string | null };
  action: string;
  target: { type: string; id: string | null };
  /**
   * A tool call's: `kind`, `connector`, `title` (the call in words), `behind` (`person`, `routine`,
   * `unattended`), `routine` ({ id, name }), `input` (secrets masked), `reason`, `approvalId`, `secretRequestId`.
   */
  details: Record<string, unknown>;
  runId: string | null;
  channelId: string | null;
  channel: { id: string; name: string; kind: "channel" | "dm" | "task" | "file" } | null;
  onBehalfOf: { id: string; name: string | null } | null;
  outcome: AuditOutcome | null;
  /** The approval the call waited for or ran after, as it stands now. */
  approval: { id: string; status: string; decidedBy: { id: string; name: string | null } | null } | null;
  /** The secret the call waited for (`request_secret`), as it stands now. */
  secret: { id: string; status: "pending" | "delivered" | "declined" | "expired" | "canceled" } | null;
  /** Its place in the workspace's hash chain and its hash; null on rows from before the chain. */
  seq: number | null;
  hash: string | null;
  /** The bulk operation it belongs to. */
  operationId: string | null;
  /** An `audit.operation` line: what it was and how many rows it holds (`AuditQuery.operation` opens them). */
  operation: { kind: string; summary: string; count: number } | null;
  /** What set it off. */
  cause: AuditCause | null;
  /** Corrections appended later that cover this row. */
  annotations: { id: string; at: string; note: string; key: string | null }[];
}

export type AuditActorType = "person" | "agent" | "system" | "routine";

export interface AuditCause {
  type: "message" | "approval" | "routine" | "run" | "job" | "sync" | "request";
  id: string | null;
}

export type ChainBreakWhy = "missing" | "prev_hash" | "hash";

export interface AuditIntegrity {
  ok: boolean;
  /** Rows checked. */
  checked: number;
  /** Where the walk began: 1 for the whole chain, later for a recent stretch (`recent`). */
  fromSeq: number;
  headSeq: number;
  headHash: string | null;
  firstBreak?: { seq: number; why: ChainBreakWhy };
  /** Each checkpoint in range: whether its signature holds and the chain still has its hash at its place. */
  checkpoints: { seq: number; ok: boolean; signedAt: string }[];
  /** Rows not chained yet (written by an older process; the next tick chains them). */
  unchained: number;
  /** The key checkpoints are checked with (PEM), when this server has one. */
  publicKey: string | null;
}

export interface AuditQuery {
  actorType?: AuditActorType;
  /** An agent's or a person's id. */
  actorId?: string;
  /** An agent's id: what it did, and what people applied from its cards (`details.via`). */
  via?: string;
  /** Any of these endings (`refused` and `failed` together: what went wrong). */
  outcome?: AuditOutcome[];
  /** Only calls whose approval or secret request nobody has answered yet. */
  waiting?: boolean;
  /** `tool`: agents' tool calls only; `change`: everything else. */
  kind?: "tool" | "change";
  /**
   * Words to look for (trimmed, at most `AUDIT_QUERY_MAX` characters, taken literally: `%` and `_` are no wildcards)
   * in the action, the target's id and the details a reader is shown: the title, the reason, the gateway's refusal
   * and the connector. A row matches only on what this reader sees of it (`matchesShown`), so a hidden title, someone
   * else's own connection or a masked secret never answers a search.
   */
  q?: string;
  /** Rows at or after this moment (an ISO date or timestamp); ignored when it isn't one. */
  from?: string;
  /** Rows at or before this moment; a bare date (`YYYY-MM-DD`) takes that whole day (UTC). Ignored when invalid. */
  to?: string;
  /** Only what guardrails stopped or changed: refusals, guardrail rules, denied approvals and the workspace's brakes. */
  guardrailsOnly?: boolean;
  /** Only workspace, agent, access, connector and governance configuration changes (excludes tool calls and chatter). */
  configOnly?: boolean;
  /**
   * A bulk operation's id (docs/adr/doug-0152-auditable-ai-governance.md): its rows, unfolded. Without it, an operation
   * reads as its one `audit.operation` line.
   */
  operation?: string;
}

// WhatsApp

export type WhatsAppStatus = "pending" | "qr" | "connected" | "disconnected" | "logged_out";

/** What carries a WhatsApp number: the server's gateway (`evolution`) or Meta's Cloud API (`meta`). */
export type WhatsAppProvider = "evolution" | "meta";

/** Server-side filters for a number's conversation list (`GET …/accounts/{id}/chats`). */
export type WhatsAppChatFilter =
  | "all"
  | "suggestions"
  | "needs_person"
  | "unread"
  | "awaiting_reply"
  | "ignored"
  | "groups"
  | "clients";

/** How the number's agent acts when `agentOn`: replies on its own (`auto`) or prepares suggestions (`suggest`). */
export type WhatsAppAgentMode = "auto" | "suggest";

/** A reply prepared by an agent inside a conversation for a person to review, edit, and click to send. */
export interface WhatsAppChatSuggestion {
  id: string;
  agentId: string | null;
  messages: string[];
  forMessageId: string | null;
  action: "reply" | "handoff";
  note: string;
  voice?: boolean;
  createdAt: string;
}

/** Media gallery tabs for a conversation (`GET …/chats/{chatId}/media`). */
export type WhatsAppMediaTab = "media" | "docs" | "links";

/** What a number answers by rule, with no AI behind it. */
export interface WhatsAppAutoReplyConfig {
  enabled: boolean;
  /** A message no rule answers goes on to the number's agent. */
  aiFallback: boolean;
  /** An IANA zone: the one the hours below are read in. */
  timezone: string;
  /** Minutes one conversation waits between two away messages. */
  cooldownMin: number;
  /** What the agent writes goes out without stock AI phrases. */
  humanize: boolean;
  /** Every voice message received is put into words, whoever answers. */
  alwaysTranscribe: boolean;
  welcome: { enabled: boolean; text: string };
  /** The hours the number is open (`HH:MM`, an end before the start runs past midnight), days 0 (Sunday) to 6. */
  away: { enabled: boolean; start: string; end: string; days: number[]; text: string };
  /** `words`: what starts the reply, separated by commas. */
  keywords: { id: string; words: string; reply: string; enabled: boolean }[];
}

/** Where a number's Pix charges are paid to. */
export interface WhatsAppPixConfig {
  key: string;
  merchantName: string;
  city: string;
}

/** One line of a conversation's checklist. */
export interface WhatsAppChatChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

/** What is known of a conversation's contact as a deal (outside text, shown as text). */
export interface WhatsAppChatDossier {
  summary?: string;
  pain?: string;
  urgency?: "low" | "normal" | "high";
  nextStep?: string;
  dealValue?: number | null;
  origin?: string | null;
  updatedAt?: string;
}

/** The Pix charge carried by a message. */
export interface WhatsAppMessagePix {
  brCode: string;
  /** In reais; 0: whoever pays types it. */
  amount: number;
  description: string;
  txid: string;
  key: string;
}

/** A text people of the workspace send often, found by its shortcut. */
export interface WhatsAppQuickReply {
  id: string;
  /** Null: every number of the workspace. */
  accountId: string | null;
  /** With no slash. */
  shortcut: string;
  title: string;
  /** `{nome}` and `{cliente}` are filled in as it is sent. */
  body: string;
  createdBy: string | null;
  createdAt: string;
}

export interface WhatsAppAccount {
  id: string;
  label: string;
  status: WhatsAppStatus;
  /** The number's digits once connected. */
  phone: string | null;
  /** The name the phone shows for itself (outside text). */
  pushName: string;
  /** A `data:image/png` address to show now; null when there is none. */
  qr: string | null;
  /** User ids who read and answer its conversations. */
  people: string[];
  /** The agent that answers it; null: only people. */
  agentId: string | null;
  /** How the agent carries itself on this number (Markdown); null for someone who can't change the number. */
  instructions: string | null;
  /** The agent answers this number's conversations now. */
  agentOn: boolean;
  /** How the agent acts when `agentOn`: replies on its own (`auto`) or prepares suggestions (`suggest`). Absent on older servers. */
  agentMode?: WhatsAppAgentMode;
  /** How the agent talks here. */
  agentStyle: WhatsAppAgentStyle;
  /** The number answers with an AI of its own (`brain` calls); false: with its agent's. Absent on older servers. */
  ownAi?: boolean;
  /**
   * The team talks with the workspace's Doug on this number (docs/adr/doug-0043-doug-on-whatsapp.md). Absent on older
   * servers: the choice isn't offered there.
   */
  teamDoug?: boolean;
  /**
   * An agent may write first from this number when a person asks (docs/adr/doug-0004-whatsapp-bridge.md, addendum
   * 2026-12-20). Absent on older servers: the choice isn't offered there.
   */
  agentsStartChats?: boolean;
  /** What carries the number: the gateway (`evolution`) or Meta's Cloud API (`meta`). Absent on older servers. */
  provider?: WhatsAppProvider;
  /** Rule-based replies for this number; null when off. Absent on older servers. */
  autoReply?: WhatsAppAutoReplyConfig | null;
  /** Where this number's Pix charges are paid to; null when unset. Absent on older servers. */
  pixConfig?: WhatsAppPixConfig | null;
  /** The board its conversations become cards on; null when unset. Absent on older servers. */
  kanbanBoardId?: string | null;
  /** Unread messages across this number's conversations; 0 when the viewer isn't on its list. */
  unreadCount?: number;
  /** The conversations those unread messages are in. Absent on older servers. */
  unreadChats?: number;
  /** Conversations waiting for a person on this number. */
  needsPersonCount?: number;
  /** Conversations with a pending reply suggestion on this number. Absent on older servers. */
  suggestionsCount?: number;
  ignoredCount?: number;
  /** The person is on its list. */
  mine: boolean;
  /** The person may change or remove it. */
  manage: boolean;
  /** True when this number belongs to another workspace and is shared here for the Doug (`doug-0172`). */
  shared?: boolean;
  sharedFromOrgId?: string | null;
  sharedFromOrgName?: string | null;
  sharedOrgIds?: string[];
  createdAt: string;
}

export type WhatsAppPace = "fast" | "natural" | "slow";

export interface WhatsAppAgentStyle {
  /** Seconds it waits after a message before reading the conversation (3 to 300). */
  waitSeconds: number;
  pace: WhatsAppPace;
  /** The most messages one answer is split in (1 to 3). */
  messages: number;
  /** Minutes it stays quiet in a conversation after a person wrote there (5 to 1440). */
  quietMinutes: number;
  /** It sends voice notes: always to a voice message, now and then on its own. Absent on older servers. */
  voiceNotes?: boolean;
  /** The voice it speaks in (`voices`); null: the default one. */
  voice?: string | null;
}

export interface WhatsAppOverview {
  /** WhatsApp is on: always on current servers (Meta's Cloud API needs no gateway); older ones only with a gateway. */
  on: boolean;
  /**
   * Numbers may be connected by QR code (the server has a gateway). False: only Meta's Cloud API, as on an install with
   * no Docker. Absent on older servers, where `on` meant this.
   */
  qr?: boolean;
  /** The person may connect numbers. */
  manage: boolean;
  accounts: WhatsAppAccount[];
}

export interface WhatsAppChat<Status extends string = WhatsAppMessageStatus> {
  id: string;
  phone: string | null;
  /** Outside text; empty until WhatsApp tells one. */
  name: string;
  group: boolean;
  ignored?: boolean;
  lastAt: string | null;
  lastText: string;
  lastKind: string;
  lastFromMe: boolean;
  /** While the latest message is ours: how far it got (the list's ticks). Absent on older servers. */
  lastStatus?: Status | null;
  unread: number;
  /**
   * Where the number's agent stands here: `on` (it answers), `quiet` (a person wrote here less than an hour ago),
   * `off` (someone turned it off here), `person` (it left the conversation to a person). null: no agent answers it.
   */
  agent: WhatsAppChatAgent | null;
  /** While `quiet`: when it answers again. */
  agentQuietUntil: string | null;
  /** While `person`: why, in the agent's words (a model's: text only), or `limit` or `failed`. */
  agentNote: string;
  /** Its profile photo may be loaded (`whatsappPhotoUrl`); false: draw its initials. Absent on older servers. */
  photo?: boolean;
  /** The contact is this member of the workspace (user id): their messages go to their conversation with the agent. */
  member?: string | null;
  /** The contact is this client of the approval portal: the agent's answers read their own work. */
  client?: string | null;
  /** Linked internal CRM contact id (doug-0088), if any. Absent on older servers. */
  crmContactId?: string | null;
  /** Internal labels kept by the number's people; the contact never sees them. Absent on older servers. */
  tags?: string[];
  /** Internal notes kept by the number's people. Absent on older servers. */
  notes?: string;
  /** Internal checklist kept on the conversation. Absent on older servers. */
  checklist?: WhatsAppChatChecklistItem[];
  /** Structured dossier of the contact as a deal. Absent on older servers. */
  dossier?: WhatsAppChatDossier | null;
  /** Linked card on the number's Kanban board; null when none. Absent on older servers. */
  kanbanCardId?: string | null;
  /** Nothing answers on its own here until then; null when not paused. Absent on older servers. */
  pausedUntil?: string | null;
  /** The latest message is the contact's. Absent on older servers. */
  awaitingReply?: boolean;
  /**
   * The agent left it to a person and nobody wrote or gave it back since, whether or not the agent is still on (`agent`
   * says where it stands now). Absent on older servers.
   */
  needsPerson?: boolean;
  /** Reply prepared by an agent inside the conversation for a person to review and click to send. Absent on older servers. */
  suggestion?: WhatsAppChatSuggestion | null;
  /** For a group on a shared Doug number: which workspace currently owns this group (`doug-0172`). */
  workspaceOrgId?: string | null;
  workspaceName?: string | null;
}

export type WhatsAppChatAgent = "on" | "quiet" | "off" | "person";

export type WhatsAppMessageStatus = "received" | "sent" | "delivered" | "read" | "failed";

/** One person mentioned with @ in a WhatsApp message, resolved with their known name. */
export interface WhatsAppMessageMention {
  jid: string;
  phone: string | null;
  name: string;
  isMe: boolean;
}

/** A file attachment that previously passed through any conversation on this WhatsApp number. */
export interface WhatsAppAccountFile {
  messageId: string;
  chatId: string;
  chatName: string;
  kind: "image" | "video" | "audio" | "document";
  fileName: string | null;
  mimeType: string;
  caption: string;
  at: string;
}

export interface WhatsAppMessage<Status extends string = WhatsAppMessageStatus> {
  id: string;
  chatId: string;
  fromMe: boolean;
  senderName: string;
  senderPhone: string | null;
  kind: string;
  /** Outside text. */
  body: string;
  replyToId: string | null;
  media: { mimeType: string; fileName: string | null; seconds: number | null } | null;
  /** A voice message's bars as WhatsApp draws them, each 0 to 100; null for anything else (or an older server). */
  wave?: number[] | null;
  /** Its file can be loaded (`whatsappFileUrl`). */
  file: boolean;
  status: Status;
  /** While `failed`: why the provider refused or did not deliver it. */
  errorText?: string | null;
  /** The auto-reply rule that produced this message, when sent by rule. */
  autoRule?: "keyword" | "away" | "welcome" | null;
  /** The Pix charge carried by this message, if any. */
  pix?: WhatsAppMessagePix | null;
  /** Who wrote it in the app; null: from the phone. */
  sentByUserId: string | null;
  /** The agent that wrote it. */
  sentByAgentId: string | null;
  at: string;
  /** The message it answers, as the bubble quotes it. Absent on older servers. */
  quote?: WhatsAppQuote | null;
  /** Reactions on it, each emoji once, the most given first; `mine`: the number gave it. Absent on older servers. */
  reactions?: { emoji: string; count: number; mine: boolean }[];
  /** People mentioned with @ in this message. Absent on older servers. */
  mentions?: WhatsAppMessageMention[];
  /** A photo's or a video's size, to draw its box before it loads. Absent on older servers. */
  size?: { width: number; height: number } | null;
  /** A picture for it loads from `whatsappThumbUrl` (a video's first frame). Absent on older servers. */
  thumb?: boolean;
}

export interface WhatsAppQuote {
  id: string;
  fromMe: boolean;
  senderName: string;
  senderPhone: string | null;
  kind: string;
  /** Outside text. */
  body: string;
}

/** A WhatsApp group's autopilot (docs/adr/doug-0161-whatsapp-group-autopilot.md). */
export type WhatsAppGroupAutopilotMode = "off" | "suggest" | "reply_only" | "autopilot";
export type WhatsAppGroupTriggerMode = "mention" | "session" | "always";
export type WhatsAppGroupSenderPolicy = "team_only" | "allowlist" | "anyone";

export interface WhatsAppGroupConfig {
  chatId: string;
  accountId: string;
  /** False: the group follows the number's default (its agent answers when called, without tools). */
  configured: boolean;
  autopilotMode: WhatsAppGroupAutopilotMode;
  triggerMode: WhatsAppGroupTriggerMode;
  senderPolicy: WhatsAppGroupSenderPolicy;
  allowedSenderJids: string[];
  agentId: string | null;
  linkedChannelId: string | null;
  instructions: string;
  quietMinutes: number | null;
  updatedAt: string | null;
  canEdit: boolean;
}

export type WhatsAppGroupConfigInput = Partial<
  Pick<
    WhatsAppGroupConfig,
    "autopilotMode" | "triggerMode" | "senderPolicy" | "allowedSenderJids" | "agentId" | "quietMinutes"
  > & { instructions: string | null }
>;

export interface WhatsAppGroupInfo {
  supported: boolean;
  subject: string;
  description: string;
  participants: {
    jid: string;
    lid: string | null;
    phone: string | null;
    /** Contact or profile name known on this number. Absent on older servers. */
    name?: string;
    isAdmin: boolean;
    isSuperAdmin: boolean;
    member: { userId: string; name: string } | null;
  }[];
  config: WhatsAppGroupConfig;
}

export interface PlanReading extends PlanUsage {
  /** Stuck at its limit: when the server last asked its computer to read it again. */
  checkedAt?: string;
}

// Plan accounts, agent settings and the reserve queue

export type BrainKind = "model" | MachineAccountKind;

export type BrainUnavailable =
  | "no_computer"
  | "exec_off"
  | "runner_old"
  | "tool_off"
  | "not_installed"
  /** Its runner hasn't said which CLIs it has yet. */
  | "not_reported"
  /** Its runner doesn't run this CLI on the computer's system (Cursor on Windows, for one). */
  | "system"
  /** It is there and can't start: the computer's row has its error (`Machine.cliErrors`). */
  | "cant_start";

export interface BrainOption {
  kind: BrainKind;
  available: boolean;
  reason?: BrainUnavailable;
  models: BrainModelOption[];
  defaultModel: string | null;
}

export interface BrainComputer {
  machineId: string;
  name: string;
  online: boolean;
  paused?: boolean;
}
export interface BrainMachine extends BrainComputer {
  options: BrainOption[];
}

export type AgentFallbackMode = "inherit" | "custom" | "pinned";

export type FallbackSlotKind = "api" | MachineAccountKind;

export interface AgentFallbackSlot {
  id: string;
  position: number;
  kind: FallbackSlotKind;
  provider: string | null;
  credentialId: string | null;
  credentialLabel: string | null;
  machineId: string | null;
  machineName: string | null;
  machineAccountId: string | null;
  accountLabel: string | null;
  model: string | null;
  effort: BrainEffortSetting | null;
  ready: boolean;
  unavailableReason: string | null;
}

export type MachineAccountRole = "queue" | "isolated" | "paused";

export type AccountRunOrigin = "chat" | "routine" | "handoff";

export interface MachineAccountPolicy {
  maxWindowPercent?: number | null;
  allowedOrigins?: AccountRunOrigin[] | null;
  allowedModels?: string[] | null;
  allowedAgentIds?: string[] | null;
}

export interface ContextBrainSetting {
  brain: BrainKind;
  model: string | null;
  account: string | null;
  effort: BrainEffortSetting | null;
  credentialId?: string | null;
}

export interface AgentBrainChainStep {
  accountId: string;
  model?: string | null;
  effort?: BrainEffortSetting | null;
}

export interface AgentBrainChain {
  mode: "queue" | "pinned" | "custom";
  followPrimary?: boolean;
  steps?: AgentBrainChainStep[];
  end?: "stop" | "api";
  apiFallback?: { model: string; credentialId?: string | null } | null;
}

export interface RightHandWorkspaceAi {
  /** `model`: an API key; else the plan's brain. */
  brain: BrainKind;
  /** The plan's owner; null on a key. */
  ownerId: string | null;
  /** It thinks for the caller: a key, a plan its owner lets serve everyone ("Atende outras pessoas"), or theirs. */
  servesYou: boolean;
  /** On a key: the workspace's key it thinks with, by its provider and name; null with none (the server's may serve). */
  key?: { provider: string; label: string } | null;
}
export interface AgentBrain {
  agentId: string;
  /**
   * The team's right hand only (ADR 0137 §11): `mine`, the viewer's own AI for their DM with it (`brain` `model`: none,
   * it thinks with the workspace's); `workspace`, what every DM thinks with while its person has none.
   */
  scope?: BrainScope;
  /** With `mine`: the workspace's AI (`model`: an API key), and whether it thinks for the viewer. */
  workspaceAi?: RightHandWorkspaceAi;
  brain: BrainKind;
  /** As stored; null = the brain's default. */
  model: string | null;
  effectiveModel: string | null;
  computer: BrainComputer | null;
  options: BrainOption[];
  /** Every computer the caller may give the agent, with what each offers ("Vai para o Mac mini"). */
  machines: BrainMachine[];
  canEdit: boolean;
  /** ADR 0041: the account on the agent's computer it thinks with; null = "Conta deste computador". */
  account: string | null;
  /** "Só esta conta" (ADR 0041 §6): at its plan's limit it waits for `account`. Off: the run goes on with the next
   * account of the order (`accountChain`). Absent: an older server, which never moves.
   */
  accountPinned?: boolean;
  /** Per-agent multi-LLM fallback mode (`inherit` | `custom` | `pinned`). */
  fallbackMode?: AgentFallbackMode;
  /** Ordered per-agent multi-LLM fallback slots (`#2..#8`). */
  fallbacks?: AgentFallbackSlot[];
  /** How much it thinks before answering; `auto` = picked per task; null = the brain's default. */
  effort: BrainEffortSetting | null;
  /** How fast it answers in conversations; kept whatever it thinks with, applied only where `speedFits`. */
  speed: BrainSpeed;
  /** The most context it reads, in tokens (200K, 400K or 1M), any brain; null = its model's window. */
  contextTokens?: number | null;
  /** Whether pre-turn / CLI auto-compaction runs; absent on older servers (defaults to true). */
  autoCompact?: boolean;
  /**
   * The accounts on its computer that serve it (every one that serves the workspace, those only for its owner's
   * agents) and the one it thinks with (ADR 0059 §3); "Conta deste computador" isn't listed.
   */
  accounts: MachineAccount[];
  /** The viewer may add an account there: it is a computer where they add accounts. */
  canManageAccounts: boolean;
  /** False while the app on the computer is too old for accounts (nothing about them shows). */
  accountsSupported: boolean;
  /** The viewer's own accounts are the agent's: they own it, or nobody does. */
  canUsePlans: boolean;
  /** The viewer may connect a plan of theirs for it (`mayConnectPlans`); absent on older servers: `canUsePlans`. */
  canConnectPlans?: boolean;
  /**
   * True since plans serve the whole workspace (ADR 0059 §3): `accounts` has every plan on its computer that serves
   * everyone, and the viewer may give it any of them. Absent on older servers.
   */
  canUseOthersPlans?: boolean;
  /** "Conta deste computador" can think for it: whoever connected the computer owns the agent. */
  ownSignIn: boolean;
  /** "Conta deste computador"'s plan usage, by brain (absent: not known). */
  ownUsage: Partial<Record<MachineAccountKind, PlanReading>>;
  /** Its Autonomia (its new missions' autonomy), copied with its setup (ADR 0094); absent on older servers. */
  autonomy?: CommandApproval;
  /** API models the workspace's keys can't answer with at all: offered nowhere (absent: none known, an older server). */
  lackedModels?: string[];
  /** The workspace's live API keys, id and provider only: what its owner may move it onto (absent: an older server). */
  keys?: { id: string; provider: string; label?: string }[];
  routineBrain?: ContextBrainSetting | null;
  handoffBrain?: ContextBrainSetting | null;
  brainChain?: AgentBrainChain | null;
}

export type BrainScope = "mine" | "workspace";

export type BrainEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type BrainEffortSetting = BrainEffort | "auto";

export type BrainSpeed = "standard" | "fast";

export interface MachineAccount {
  id: string;
  kind: MachineAccountKind;
  label: string;
  /** Only for its owner. */
  email: string | null;
  /** `pro`, `max`, `ultra`, `team`… from what the CLI says (`planWordOf` names it). */
  plan: string | null;
  status: "active" | "signed_out";
  /** False: the computer's last look at its sign-in said nothing for sure; `status` is the last known (older servers leave it out). */
  statusKnown?: boolean;
  /** Whose it is (the person who signed it in); null: nobody's. */
  ownerId: string | null;
  ownerName: string | null;
  /** The viewer owns it: only they rename it or pick it for an agent. */
  mine: boolean;
  /** Names of the agents that think with it (one at most, unless `shared`). */
  usedBy: string[];
  /** Their ids, in the same order (absent: an older server). */
  usedByIds?: string[];
  /** Its plan's usage limits; null: not known yet. */
  usage: PlanReading | null;
  /** A key account's coding plan (`zai`, `kimi`, `minimax`, `opencode`); null: the CLI's own sign-in. */
  provider: string | null;
  /** The last 4 of a key account's key (its owner only). */
  keyHint: string | null;
  /** It thinks for every agent its owner gives it on that computer, with no new sign-in (absent: an older server). */
  shared?: boolean;
  /** Claude's organization it is signed in to (opaque), its owner's eyes only; null or absent: not known. */
  providerOrgId?: string | null;
  /** Who it thinks for (ADR 0059 §3): everyone in the workspace, or only its owner (absent: an older server). */
  serves?: PlanServes;
  /**
   * Its place in its owner's order of use, from 1 (ADR 0041 §6, one order with ADR doug-0003's stand-ins): from 90%
   * an agent's account gives way to the first placed one with room, of any brain; at a plan's limit a run goes on with
   * the next of its CLI, the placed ones first. Null: no place (absent: an older server).
   */
  useOrder?: number | null;
  /** How hard it thinks while it stands in for another account, its owner's eyes only; null: automatic (absent: an older server). */
  standInEffort?: BrainEffort | null;
  /** Explicit model run while standing in for another account, its owner's eyes only; null: automatic. */
  standInModel?: string | null;
  /** Role in the owner's account pool (`queue`, `isolated`, or `paused`). */
  accountRole?: MachineAccountRole;
  /** Per-account guardrails (`maxWindowPercent`, `allowedOrigins`, `allowedModels`, `allowedAgentIds`), owner-only. */
  policy?: MachineAccountPolicy | null;
  /**
   * A run at another account's limit may go on with it: Claude Code's or Codex's own sign-in (never a key), shared
   * between agents and signed in (absent: an older server).
   */
  movable?: boolean;
}

export interface AiLimit<Kind extends string = MachineAccountKind> {
  /** The episode: dismissing it hides this one only. */
  id: string;
  accountId: string;
  machineId: string;
  kind: Kind;
  provider: string | null;
  label: string;
  plan: string | null;
  /** Its email, to its owner only (absent: an older server). */
  email?: string | null;
  /** When it resets; null when the plan didn't say. */
  until: string | null;
  since: string;
  /** The viewer's own account: only then is the backup theirs to set. */
  mine: boolean;
  agents: { id: string; name: string }[];
  /** Another of the viewer's accounts on that computer with room: "Usar … como backup" in one click. */
  backup: {
    accountId: string;
    label: string;
    plan: string | null;
    kind: Kind;
    provider: string | null;
  } | null;
}

export interface AiAccounts {
  accounts: (MachineAccount & { machineId: string; computer: string })[];
  computers: AiComputer[];
}

type SupportedBrains = Pick<Record<MachineAccountKind, boolean>, "claude_code" | "codex"> &
  Partial<Record<MachineAccountKind, boolean>>;
export interface AiComputer extends BrainComputer {
  mine: boolean;
  canAdd: boolean;
  keys: boolean;
  shares?: SupportedBrains & { key: boolean };
  off?: Partial<Record<MachineAccountKind, BrainUnavailable>>;
  brains: SupportedBrains;
  own?: Partial<Record<MachineAccountKind, { plan?: string; usage?: PlanReading; account?: string }>>;
}

export interface AiCockpitAgent {
  agentId: string;
  name: string;
  handle: string;
  role: string;
  rightHand: boolean;
  canEdit: boolean;
  canUsePlans: boolean;
  /** The viewer may give it an account of theirs that serves the workspace; absent on older servers. */
  canConnectPlans?: boolean;
  ownSignIn: boolean;
  brain: BrainKind;
  model: string | null;
  effectiveModel: string | null;
  apiModel: string;
  credentialId: string | null;
  computer: BrainComputer | null;
  options: BrainOption[];
  account: string | null;
  accountPinned: boolean;
  effort: BrainEffortSetting | null;
  speed: BrainSpeed;
  contextTokens: number | null;
  routineBrain: ContextBrainSetting | null;
  handoffBrain: ContextBrainSetting | null;
  brainChain: AgentBrainChain | null;
  routineCount: number;
  routineOverrideCount: number;
}

export interface AiCockpit extends AiAccounts {
  keys: { id: string; provider: string; label: string }[];
  lackedModels: string[];
  agents: AiCockpitAgent[];
  machines: BrainMachine[];
}

export type SimulationContext = AccountRunOrigin;

export type SimulationOutcome = "ready" | "stand_in" | "waiting" | "blocked";

export type SimulationSource = "subscription" | "free_model" | "paid_api" | "house_ai" | "none";

export interface SimulationChainStep {
  slotIndex: number;
  kind: "account" | "own_signin" | "api" | "house_ai";
  accountId: string | null;
  accountLabel: string;
  accountKind: BrainKind | "house_ai";
  machineName: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  usedPercent: number | null;
  ceilingPercent: number | null;
  status: SimulationStepStatus;
  reason?: string;
}

export interface AiCockpitSimulateResult {
  agentId: string;
  agentName: string;
  context: SimulationContext;
  outcome: SimulationOutcome;
  source: SimulationSource;
  accountId: string | null;
  accountLabel: string | null;
  accountKind: BrainKind | "house_ai" | null;
  machineName: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  chainSteps: SimulationChainStep[];
  reason: string;
}

// Routing, live announcements and persisted receipts (ADR 0074).
export type ConnectIntent = "claude" | "chatgpt" | "api_key" | "any" | "task";
export type RouterRule = "reply" | "only_agent" | "follow_up" | "coordinator" | "default" | "alone" | "lead";
export type DecidedBy =
  | { step: "jev" }
  | { step: "model"; model: string; provider: string }
  /** The author's own plan: `ownerId` is the author. */
  | { step: "plan"; brand: "claude" | "chatgpt"; ownerId: string }
  /**
   * `default`: nobody was picked, so the agent the person talks with, or the best placed one, answered (ADR 0074,
   * R5). `alone`: nobody was picked and the person is alone here with two or more agents, so the best placed one
   * answered (ADR 0137 §5). `coordinator` is only read: decisions stored before ADR 0137 retired the team's coordinator (ADR 0093).
   */
  | { step: "rule"; rule: RouterRule };

export type RoutingAudience = {
  seenBy: string[];
  pickedBy: string[];
  blocked?: string[];
  /** Mentioned as part of the task, with no run expected. */
  referenced?: string[];
  decidedBy?: DecidedBy;
};

export type RoutedMessage = RoutingAudience & {
  type: "message.routed";
  channelId: string;
  messageId: string;
  /** Each new, steered or resumed run. */
  runs?: { agentId: string; runId: string }[];
  strategy: "mention" | "dm" | "router" | "none";
  reason?: string;
  intent?: ConnectIntent;
  provider?: string;
  autoOpen?: boolean;
};

export type AgentReceipt = RunWait & {
  agentId: string;
  runId?: string;
  status: RunEnd["status"] | "queued" | "running";
  reason?: string;
  passed?: true;
};

export interface MessageReceipts extends RoutingAudience {
  handled: AgentReceipt[];
  noAi?: boolean;
  /** It arrived during a billing hold. */
  kept?: boolean;
  platformCap?: boolean;
  reason?: "mention_needed";
}

export interface ChatMessage {
  id: string;
  channelId: string;
  threadId: string | null;
  author: { type: "person" | "agent" | "app"; id: string | null };
  body: string;
  mentionedAgentIds: string[];
  agentRunId: string | null;
  meta?: Record<string, unknown>;
  clientId?: string | null;
  pinned?: boolean;
  createdAt: string;
}
export interface ReactionCount {
  /** `+1` / `-1` on agent replies are feedback for the agent. */
  reaction: string;
  /** People and agents together. */
  count: number;
  /** People who reacted. */
  userIds: string[];
  /** Agents who reacted instead of replying (the `react` tool). Older payloads may lack it. */
  agentIds?: string[];
}
export interface MemoryUpdate {
  action: "remembered" | "forgot" | "updated" | "proposed";
  itemId: string;
  text: string;
  previousText?: string | null;
  requestedByUserId: string;
  /** Undo: `POST …/memories/{itemId}/revert`. Absent for proposals. */
  undo?: { method: "POST"; path: string };
  /** For `proposed`: the proposal to decide inline (a card of several: the first). */
  proposalId?: string;
  /** For `proposed`: every proposal on the card, one per agent and kind of change. */
  proposalIds?: string[];
  canDecide?: boolean;
}
