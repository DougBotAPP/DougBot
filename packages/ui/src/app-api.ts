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

// Media and files

export interface GifMedia {
  kind: "gif";
  provider: "giphy";
  id: string;
  /** The provider's title (outside text: never read by a model without `untrustedBlock`). */
  title: string;
  width: number;
  height: number;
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

export type ImportSkipReason =
  | "exists"
  | "model_not_in_catalog"
  | "invalid_skill"
  | "schedule_unsupported"
  | "schedule_in_past"
  | "secret_like"
  | "agent_not_picked"
  /** A routine whose channel isn't coming (unpicked, or a private channel with that name exists). */
  | "channel_not_picked"
  | "invalid"
  | "failed"
  /** A note on a created routine: its agent already had the most active routines, so it arrived paused. */
  | "too_many_routines";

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

export interface ThreadContext {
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
