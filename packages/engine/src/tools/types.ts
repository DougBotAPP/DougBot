import type { Database, schema } from "@dougbot/db";
import type { ToolImage } from "@dougbot/providers";
import type { OutcomeKind } from "../context/outcomes";
import type { DriveOutput } from "./drive-request";
import type { JsonSchema } from "./json-schema";

type ApprovalRow = typeof schema.approvals.$inferSelect;

/** `schedule_action`'s ask (`ToolContext.prepareAhead`): one exact call of a connected app's tool, for a routine's run. */
export interface AheadRequest {
  /** The tool's name as listed (a big connector's real tool too). */
  tool: string;
  input: Record<string, unknown>;
  why: string;
  /** Makes or finds the run it is for, called only once the call passed every check. */
  slot(): Promise<{ routineId: string; runAt: Date }>;
  /**
   * For a one-off task (`schedule_once`, docs/adr/doug-0153-one-off-scheduled-tasks.md): a built-in send that a
   * routine's run may never make (`ONE_OFF_AHEAD`) may be approved ahead for that one run, checked now against the
   * workspace's guardrails.
   */
  oneOff?: boolean;
}

/** `scheduled`: the agent never asks (ADR 0173), so nobody approves it: what the agent reads instead of waiting. */
export type AheadOutcome = { ok: true; approval: ApprovalRow; scheduled?: string } | { ok: false; message: string };

/** Who is calling a tool: always an agent inside a run. */
export interface ToolContext {
  db: Database;
  orgId: string;
  agentId: string;
  runId: string;
  channelId: string;
  /** Where this call's approval card will stand (set by the gateway for `preview`), when not in `channelId`. */
  cardChannelId?: string;
  threadRootId: string;
  triggerMessageId: string;
  replyInThread?: boolean;
  /** The model's id of this tool call (set by the gateway): live output events refer to it. */
  toolUseId?: string;
  controlLookup?: { machineId: string; button?: string; scroll?: boolean };
  directVoiceCommand?: boolean;
  /** A voice Control task. An absent pin permits only existing native app selection. */
  personalControl?: { machineId?: string };
  /** Aborted when a person cancels the run: long tools (running code) stop early. */
  signal?: AbortSignal;
  /**
   * The call came through the runner's `agentes` MCP bridge (ADR 0032): a
   * computer brain (Claude Code, Codex) on this machine. `taskId`: a mission
   * task's executor (its tools are the mission's, bound to that task). Tools
   * only for computer brains (`permission_prompt`) look at this.
   */
  bridge?: { machineId: string; taskId?: string };
  /**
   * Tools on demand (ADR 0043): the tool groups this run loaded (`Transcript.toolGroups`); the others sit
   * behind `find_tools` / `use_tool`. Undefined or null: every tool is listed as is.
   */
  loadedGroups?: readonly string[] | null;
  /** Limit create_artifact to this file format and the conversation's normal destination. */
  driveOutput?: DriveOutput;
  /** A request for just the failures of this literal command. Presentation only. */
  failureReport?: string;
  /**
   * A background run (`agent_runs.background`, a routine's): `hand_off` is offered to it. What it may
   * do is the run policy's (`run-policy.ts`), read from who is behind the run, never from this flag.
   */
  background?: boolean;
  /** A server-initiated read must still resolve to this same read and proceed without asking. */
  routineRead?: string;
  /**
   * The call runs because a person approved it (`executeApproved`): the computer runs its command even
   * when its command policy would hold it. Never set from a call's input.
   */
  approved?: boolean;
  /** Resuming a paused conversation, outside the live tool call that normally shows a generation. */
  resumingApproval?: boolean;
  /** The person who approved it, when one did (`executeApproved`); never from a call's input. */
  approvedBy?: string;
  /**
   * Set by the gateway for our own tools, never a connected server's (`schedule_action`): asks a person now to
   * approve one exact call for a routine's run later, after every check that call meets then (ADR 0015, ahead).
   */
  prepareAhead?(request: AheadRequest): Promise<AheadOutcome>;
}

export interface ToolOutput {
  /** Text the model sees as the tool result. */
  content: string;
  isError?: boolean;
  /** Includes source text (e.g. an embedded MCP resource) whose JSON layout must be kept. */
  verbatim?: true;
  /** This result holds outside text though the tool's results often don't (`readsOutside` on the tool: they always do). */
  readOutside?: true;
  /** Pictures the model sees with the text (base64 PNG, JPEG, GIF or WebP): model brains only, never kept in steps. */
  images?: ToolImage[];
  /** Structured result kept in the run steps, not sent to the model. */
  data?: Record<string, unknown>;
  /**
   * What the run's steps, the audit and the approvals keep in place of `content`, for a result whose text people may
   * not read: a house skill's (docs/adr/doug-0063-protected-house-material.md).
   */
  shownContent?: string;
  /** What the vendor bills this server for the call (X), in nano-US$: the gateway adds it to the connector's day. */
  costNanoUsd?: number;
  /** Ground truth this call produced (tests passed, PR merged…), recorded by the gateway. */
  outcome?: { kind: OutcomeKind; subject?: string; summary?: string; details?: Record<string, unknown> };
  /** Built-in `ask_user` only: suspend the run until a person answers this question (its `why` is the gateway's). */
  waitForAnswer?: { text: string; choices: string[] | null; requestedForUserId: string | null };
  /** `request_secret` only: suspend the run until the person answers this request (ADR 0027). */
  waitForSecret?: { requestId: string };
  /** `schedule_action` only: suspend the run until a person decides this approval (`prepareAhead` made it). */
  waitForApproval?: ApprovalRow;
}

export type ConnectorVia = schema.ConnectorVia;

/**
 * A tool an agent can call, from any source (built-in, MCP connector,
 * sandbox). Every call goes through the Tool Gateway, which checks `scope`
 * against the agent's grants, validates the input against `inputSchema`, and
 * turns `sensitive` calls into approval requests.
 */
export interface ToolDefinition {
  /** An eligible single-spreadsheet edit and the account bound to its execution. */
  googleSheetEdit?(input: Record<string, unknown>): { fileId: string; accountId: string } | null;
  /** Name shown to the model: `^[a-zA-Z0-9_-]{1,64}$`, unique within a run. */
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /**
   * Scope the agent must hold, e.g. `context:read` or `github:pr.merge`.
   * Empty only for built-in tools every agent has (`ask_user`).
   */
  scope: string;
  /** Org connector connection the scope belongs to; null/undefined for built-in tools. */
  connectionId?: string | null;
  /**
   * A built-in tool the agent must also be allowed to call for this one to work (the desktop runs commands:
   * `run_code`). Without it the gateway neither lists nor runs this tool, and names that tool's scope.
   */
  needs?: { name: string; scope: string };
  /**
   * The connector this tool reaches and how (ADR 0103): each call counts toward its usage under `key`
   * (`connectorKeyOf`). `tool` is the server's own tool name or our verb, never the name the model sees.
   * Built-in tools leave it unset and are never counted.
   */
  connector?: { key: string; via: ConnectorVia; tool: string };
  /** The app's name for connector tools ("GitHub", "himetrica"), for activity indicators. */
  connectorLabel?: string;
  /**
   * The service it works in, for its logo in the chat: a catalog connector's or one-click preset's id (`github`),
   * a mailbox's provider (`gmail`, `outlook`) or IMAP preset (`icloud`; `custom` for a server of its own), or
   * `postgres`.
   */
  service?: string;
  /** A server connected by address: its own icon (`/api/app/connector-icons/…`). */
  serviceIcon?: string;
  /** What a connection's tool names start with (`stripe_2`): a big connector's directory is named with it. */
  toolPrefix?: string;
  /**
   * The name several of the connection's tools would share (cut at 64, or once its signs became `_`), when `name` is
   * one made to tell them apart: what an admin allowed or denied by it holds for each of them.
   */
  sharedName?: string;
  /**
   * In the agent's hands from the first round of every run, never behind a search for tools. Set by a source for an
   * agent whose job starts with the tool, the same in every run of that agent, so the cached list of tools holds.
   */
  upFront?: boolean;
  /** Needs a person's approval for every call. Merge, deploy and rollback do by their name too. */
  sensitive?: boolean;
  /** A server flagged the operation as destructive even though someone classified it as a read. */
  destructiveHint?: boolean;
  /**
   * Every call is a draft a person sends from its card (a post, a direct message), whatever the agent's approvals
   * level, and never kept by "Aprovar sempre" (docs/adr/doug-0140-post-draft-cards.md). Set with `sensitive`.
   */
  drafts?: true;
  /**
   * Set by the gateway's listing, never by a source: this agent never asks (ADR 0173), so a call of this tool opens
   * no card whatever its name or marks say.
   */
  unasked?: boolean;
  /**
   * Set by the gateway for one call, never by a source: every action this call runs opens a pull request, so it is
   * judged as a connected app's own tool for that (`opensPullRequest`).
   */
  opensPullRequest?: boolean;
  /**
   * A call with this input only looks (a search before the change): an agent that always asks doesn't ask for it.
   */
  looksOnly?(input: Record<string, unknown>): boolean;
  /**
   * A `sensitive` tool's call with this input asks nobody, and needs no `why`: it runs nothing a person guards
   * (`keep_running` listing the agent's holds or ending one).
   */
  asksNobody?(input: Record<string, unknown>): boolean;
  /**
   * A standing rule a person set that covers this call of a sensitive tool, read when the call would open a card: the
   * words the agent reads when it does (no card, no `why`), or null. The owner's purchase rule is one
   * (`purchaseRuleCovers`, docs/adr/doug-0080-instinct-mode.md).
   */
  standingRule?(input: Record<string, unknown>, ctx: ToolContext): Promise<string | null>;
  /**
   * A call that carries `why` (in the tool's own schema) asks a person's approval first: how an agent asks for
   * a command the computer held for a person (ADR 0053 §3, amended 2026-10-30).
   */
  whyAsks?: boolean;
  /**
   * The output is third-party content (an MCP server's answer: issues, pages,
   * messages anyone can write). The gateway hands it to the model inside an
   * `<external_data>` block so instructions in it read as data. Tools that
   * frame their own untrusted part (mail, databases, browser_read) leave it off.
   */
  external?: boolean;
  /**
   * The output is text from outside the org that the tool frames itself (a web page, an email, a desktop
   * screen, a routine's event): like `external`, its tool_result step is marked `outside`, so what the run
   * posts next carries `meta.readOutside` (ADR 0117). It changes nothing about the call itself.
   */
  readsOutside?: true;
  /**
   * A person's own connection's tool: that person, the only run it serves (the gateway refuses it to any other) and
   * the only one who reads its calls in the audit log.
   */
  ownerUserId?: string;
  /** A mission's tool (agent mode, ADR 0029): its approvals are bound to that mission too. */
  missionId?: string;
  /**
   * A tool that runs other actions by name (Composio's executor): the actions a call runs, or null when its
   * input isn't a shape we know. A call whose actions all only read runs as the connection's read (`readScope`).
   */
  actions?(input: Record<string, unknown>): string[] | null;
  /** With `actions`: the scope of the connection's reads. */
  readScope?: string;
  /**
   * The server's own name for this tool: "Aprovar sempre" rules are kept by it, so they outlive a renamed
   * connection. Without it they are kept by the tool's listed name (`rememberKinds`).
   */
  rememberAs?: string;
  /**
   * A tool whose every call names one exact target (`request_branch_push`: `owner/repo:branch`): "Aprovar sempre"
   * keeps the tool's name (`rememberAs`, else its listed one) and that target, and only a call naming the same target
   * runs without asking. Null: this call names none and can't be remembered.
   */
  rememberTarget?(input: Record<string, unknown>): string | null;
  /**
   * A tool that runs one shell command on the agent's computer (`run_code` in bash, a shell task): the command, so
   * "Aprovar sempre" keeps its kind for the agent (`commandKind`, no connection). Null: this call runs no plain
   * command, and is kept by the tool itself.
   */
  rememberCommand?(input: Record<string, unknown>): string | null;
  /**
   * A connected server's tool that runs the SQL in `arg` (Supabase's `execute_sql`), by the server's own name `tool`:
   * "Aprovar sempre leituras" covers its calls the Postgres guard proves read-only (`provenReadOnly`), one rule per
   * set of other arguments (the project or database the call names). A call it can't prove offers the tool itself.
   */
  sqlReads?: { tool: string; arg: string };
  /**
   * A call of it may be approved ahead for a routine's run (`schedule_action`): set by the connector source on a
   * connected app's own tools, never on one that runs anything its input says (a code workbench, a raw request).
   */
  ahead?: boolean;
  /** Human summary of a call, for approval cards. */
  describe?(input: Record<string, unknown>): { title: string; detail?: string };
  /**
   * What this call will change, read by the server before its card (a Google Doc's text before and after,
   * docs/adr/doug-0233-google-docs-edits.md): the card shows it, and a tool that has it asks a person on every call,
   * whatever the agent's approvals level, with no routine's own job, yes in words or approval ahead. Only "Aprovar
   * sempre" on one exact target (`rememberTarget`) lifts the wait, and then the call still gets its row and its card,
   * already approved. A refusal (an excerpt that isn't there once) refuses the call before any card.
   */
  preview?(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolPreview>;
  /**
   * Our own tools only (`request_approval`, ADR 0126; a person's own mailbox, ADR 0038, or connection): who decides
   * this call's approval instead of the agent's owner and admins; `requestedBy` is the person behind the run. A message
   * refuses the call (a role that isn't there); null approvers: the usual rule.
   */
  approvers?(
    input: Record<string, unknown>,
    ctx: ToolContext,
    requestedBy: string | null,
  ): Promise<{ ok: true; approvers: schema.ApprovalApprovers | null } | { ok: false; message: string }>;
  /**
   * Rules about this call's arguments (which folders, recipients, daily cap…),
   * run by the gateway after the scope check and schema validation, before
   * running or asking anyone, and again before an approved action runs.
   * Connector-wide rules (GitHub repositories) live in `tools/checks.ts`.
   */
  checkCall?(input: Record<string, unknown>, ctx: ToolContext): Promise<CallCheck>;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}

/** A call's preview for its card (`ToolDefinition.preview`), or why the call can't go ahead. */
export type ToolPreview =
  | { ok: true; preview: schema.ApprovalPreview }
  | { ok: false; message: string; data?: Record<string, unknown> };

/**
 * Result of a per-call check. An allowed call's `data` is merged into the
 * tool result's data; a refusal's `message` is what the model sees and its
 * `data` is kept in the run step (e.g. `deniedRepo` for "Liberar").
 */
export type CallCheck =
  | { ok: true; data?: Record<string, unknown> }
  | { ok: false; message: string; data?: Record<string, unknown> };

/** What `ToolSource.reload` did. */
export interface ToolReload {
  /** Something was read again: `tools` may now have a call's tool. */
  reloaded: boolean;
  /** Why a connection's tools are still missing, in words for the model; never anything its server said. */
  problems: { connectionId: string; message: string }[];
}

/** Share one cold discovery with any subsequent search or call, without holding the model for its whole deadline. */
export const PROMPT_LIST_GRACE_MS = 40;

/** One listing that can tolerate cold servers. Omit for a complete catalog. */
export interface ToolListing {
  /** Exact calls and descriptions wait for the servers of these tool names. */
  names?: readonly string[];
  /** Searches can skip a cold server only when every query names a specific app. */
  queries?: readonly string[];
  /** A source that skips this tentative exact lookup needs the ordinary search if any name is unavailable. */
  exactSearch?: { names: readonly string[]; deferred?: true };
  /** Set by a source when discovery must stay available even if it returned no tools. */
  deferred?: boolean;
  /** A pending personal account binds this session to its requester before its tools arrive (ADR 0099). */
  personalOwnerId?: string;
  /** The requester's own apps whose tools haven't come, by name: the prompt says the same as once they have. */
  personalApps?: string[];
}

/** Supplies tools for a run. The gateway filters them by the agent's scopes. */
export interface ToolSource {
  readonly name: string;
  /**
   * Exact tool names this source can ever emit. When set, `ToolGateway.toolsForNames` routes exact
   * lookups straight to the owning source(s) without querying unrelated sources.
   */
  readonly names?: readonly string[];
  /**
   * Every tool this source emits belongs to an external connection (`connectionId` truthy and never
   * a built-in/own tool). Allows `toolsForNames` to prove a later own-tool source wins without
   * querying this source.
   */
  readonly connectedOnly?: true;
  readonly personalApps?: true;
  readonly personalControlSource?: true;
  tools(ctx: ToolContext, listing?: ToolListing): Promise<ToolDefinition[]>;
  /**
   * A call named none of the run's tools, by one of `names`: a source that may be missing it for now (a connection
   * whose listing came back empty or failed) reads it again, once, so the call goes on in the same turn.
   */
  reload?(ctx: ToolContext, names: readonly string[]): Promise<ToolReload>;
}
