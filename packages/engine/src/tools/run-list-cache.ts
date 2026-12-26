import { pgSafeJson } from "../format";
import { waitOf } from "../run-tools";
import { bareName, directoryCall, directoryRole, resolveDirectoryTool } from "./directory";
import { type InvokeResult, isSensitive } from "./gateway";
import type { ToolContext, ToolDefinition } from "./types";

/**
 * Safety TTL for the run-scoped `listRunTools` cache across consecutive turns of one `executeRun` invocation.
 * Short enough that external changes not tracked by per-process cache invalidations (e.g. a WhatsApp account
 * status flip, a browser tab link, or a direct DB update) are picked up promptly even during uninterrupted read loops.
 */
export const RUN_TOOL_LIST_CACHE_TTL_MS = 15_000;

/**
 * Strictly verified allowlist of built-in pure-read tools whose successful execution never mutates any table or
 * runtime state consulted by `ToolSource.tools()` or `ToolGateway.list()`.
 *
 * Fail-safe (fail-open) rule: ANY tool not in this set — including `find_tools`, any connector/MCP/API/mail/database
 * tool, any browser/desktop/device tool, any mutating built-in tool, any unknown/custom/future tool, or any call that
 * returned an error, approval, question, secret request, or wait — invalidates the run-scoped cache immediately so the
 * next turn calls `listRunTools()` fresh.
 */
export const SAFE_READ_ONLY_BUILTINS: ReadonlySet<string> = new Set([
  // Context, memory, conversation, strategy, history, and product help reads
  "search_context",
  "get_summary",
  "read_conversation",
  "expand",
  "show_strategy",
  "product_help",
  "history_search",
  "history_read",
  // Drive, artifact, and live-file reads
  "list_artifacts",
  "read_artifact",
  "drive_folders",
  "trace_change",
  "read_document",
  "read_spreadsheet",
  "read_presentation",
  "read_canvas",
  // Wiki, issues, boards, CRM, dashboards, portal, reviews, and audio bank reads
  "search_wiki",
  "read_wiki_page",
  "list_issues",
  "list_boards",
  "read_board",
  "get_board_card",
  "search_board_cards",
  "crm_search_contacts",
  "crm_search_companies",
  "list_dashboards",
  "portal_board",
  "portal_work",
  "find_reviews",
  "read_review",
  "search_audio_bank",
  // Calendar, schedule, routines, and meeting reads (excludes `meeting_list_upcoming` which can sync meetings)
  "list_events",
  "find_free_time",
  "list_routines",
  "list_reminders",
  "meeting_search_history",
  "meeting_status",
  "meeting_read_live",
  // Skill reads (`load_skill` bumps `use_count`/`last_used_at` only; neither alters listed tool availability)
  "load_skill",
  "read_skill_file",
  // Public web & directory reads
  "web_search",
  "web_fetch",
  "web_map",
  "web_crawl",
  "image_search",
  "place_search",
  "people_search",
  // Computer / sandbox / T3 / local-app read-only inspection tools
  "read_file",
  "list_files",
  "list_tasks",
  "task_status",
  "computer_status",
  "t3_status",
  "t3_capabilities",
  "t3_read_thread",
  "read_app",
  "query_app_data",
  // WhatsApp read-only queries (excludes `whatsapp_open_file` which may materialize a Drive file)
  "whatsapp_conversations",
  "whatsapp_read",
  "whatsapp_search",
  "whatsapp_ad_leads",
  "whatsapp_group_info",
  // Team, usage, catalog, and Vault metadata reads
  "find_agent",
  "get_my_usage",
  "team_usage",
  "team_status",
  "inspect_ai",
  "apps_catalog",
  "vault_list",
]);

export interface RunToolListKeyInput {
  ctx: Pick<
    ToolContext,
    | "orgId"
    | "agentId"
    | "runId"
    | "channelId"
    | "threadRootId"
    | "replyInThread"
    | "triggerMessageId"
    | "background"
    | "directVoiceCommand"
    | "personalControl"
    | "bridge"
    | "loadedGroups"
  >;
  cliPure: boolean;
  planKind: string;
  planMissionId?: string | null;
  planMachineId?: string | null;
  planSessionId?: string | null;
  planAccountId?: string | null;
  planModel?: string | null;
  workId?: string | null;
  runBrain?: string | null;
  runBrainSessionId?: string | null;
  stageCount?: number;
  pendingStage?: string | null;
  answerCatalog?: boolean;
  readAnswer?: boolean;
  availabilityVersion: number;
}

/**
 * Deterministic composite key for the run-scoped `listRunTools` cache. Any change in run context, loaded tool groups,
 * brain/plan/session/account/model/stage/work mode, or org tool-availability version yields a different key and
 * forces an immediate fresh `listRunTools()` read.
 */
export function runToolListKey(input: RunToolListKeyInput): string {
  const { ctx } = input;
  const groups =
    ctx.loadedGroups == null ? (ctx.loadedGroups === null ? "null" : "undef") : JSON.stringify(ctx.loadedGroups);
  return JSON.stringify([
    ctx.orgId,
    ctx.agentId,
    ctx.runId,
    ctx.channelId,
    ctx.threadRootId,
    ctx.replyInThread === true,
    ctx.triggerMessageId,
    ctx.background === true,
    ctx.directVoiceCommand === true,
    ctx.personalControl ? (ctx.personalControl.machineId ?? "*") : null,
    ctx.bridge ? [ctx.bridge.machineId, ctx.bridge.taskId ?? null] : null,
    groups,
    input.cliPure,
    input.planKind,
    input.planMissionId ?? null,
    input.planMachineId ?? null,
    input.planSessionId ?? null,
    input.planAccountId ?? null,
    input.planModel ?? null,
    input.workId ?? null,
    input.runBrain ?? null,
    input.runBrainSessionId ?? null,
    input.stageCount ?? 0,
    input.pendingStage ?? null,
    input.answerCatalog === true,
    input.readAnswer === true,
    input.availabilityVersion,
  ]);
}

function isSafeReadOnlyBuiltin(tool: ToolDefinition | undefined): boolean {
  if (!tool) return false;
  if (tool.connectionId || tool.connector) return false;
  if (tool.sensitive || tool.whyAsks || isSensitive(tool)) return false;
  return SAFE_READ_ONLY_BUILTINS.has(tool.name);
}

/**
 * Fail-safe check: returns `true` ONLY when a completed tool call is provably a non-error, built-in pure read that
 * cannot alter listed tool availability. Every other call (mutations, `find_tools`, connectors/MCP, browser/desktop,
 * unknown/custom tools, errors, permission/auth failures, approvals, questions, secrets, or waits) returns `false`
 * so the run-scoped tool-list cache invalidates immediately.
 */
export function isCachePreservingToolCall(
  call: { name: string; input: unknown },
  outcome: InvokeResult,
  turnTools: readonly ToolDefinition[],
): boolean {
  if (outcome.type !== "result") return false;
  if (outcome.ran) return false;
  if (outcome.output.isError === true) return false;
  if (waitOf(outcome.output.data)) return false;
  const data = outcome.output.data;
  if (data && ("toolOff" in data || "approval" in data || "permission" in data || "refusal" in data)) return false;
  // Leave MCP-prefixed harness names fail-open.
  if (call.name.startsWith("mcp__agentes__")) return false;
  const name = bareName(call.name);
  const listed = turnTools.find((t) => t.name === name);
  if (!listed) return false;
  const role = directoryRole(listed);
  if (!role) return isSafeReadOnlyBuiltin(listed);
  // `find_tools` (and `<prefix>_find_tools`) can reload cold/failed connections via `askedApps`: always invalidate.
  if (role.kind === "find") return false;
  // Connector-scoped `<prefix>_use_tool` always targets a connected app: always invalidate.
  if (role.prefix) return false;
  if (!call.input || typeof call.input !== "object" || Array.isArray(call.input)) return false;
  const { named } = directoryCall(pgSafeJson(call.input as Record<string, unknown>));
  if (!named) return false;
  const raw = bareName(named);
  const target = resolveDirectoryTool(role, named) ?? turnTools.find((t) => t.name === raw);
  return isSafeReadOnlyBuiltin(target);
}

export interface RunToolListCache {
  /** Returns a fresh shallow copy of the cached tools for `key`, or `null` on miss/expiry. */
  get(key: string): ToolDefinition[] | null;
  /** Stores an immutable top-level snapshot for `key` while preserving `ToolDefinition` identity for `directoryRole`. */
  set(key: string, tools: readonly ToolDefinition[], cachedAt?: number): void;
  /** Unconditionally clears the cached entry. */
  invalidate(): void;
  /**
   * Evaluates every tool call executed in a turn; invalidates immediately if ANY call is not proven pure-read.
   * Returns `true` when the cache remains valid, `false` when invalidated.
   */
  afterToolCalls(
    calls: readonly { call: { name: string; input: unknown }; outcome: InvokeResult }[],
    turnTools: readonly ToolDefinition[],
  ): boolean;
  /** Hit/miss/invalidation counts for diagnostics and tests. */
  stats(): { hits: number; misses: number; invalidations: number };
}

/**
 * Strictly run-scoped cache for `listRunTools()` across consecutive turns of a single `executeRun` invocation.
 * Never shared across concurrent runs, orgs, or agents. Pass `ttlMs: 0` to disable caching.
 */
export function createRunToolListCache(opts: { ttlMs?: number; now?: () => number } = {}): RunToolListCache {
  const ttlMs = opts.ttlMs ?? RUN_TOOL_LIST_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  let entry: { key: string; tools: readonly ToolDefinition[]; cachedAt: number } | null = null;
  let hits = 0;
  let misses = 0;
  let invalidations = 0;

  const invalidate = () => {
    if (entry !== null) invalidations++;
    entry = null;
  };

  return {
    get(key) {
      if (ttlMs <= 0 || !entry) {
        misses++;
        return null;
      }
      if (entry.key !== key || now() - entry.cachedAt >= ttlMs) {
        entry = null;
        misses++;
        return null;
      }
      hits++;
      // Shallow array copy protects the frozen cached array from caller mutations without breaking `directoryRole` WeakMap identity.
      return entry.tools.slice();
    },
    set(key, tools, cachedAt) {
      if (ttlMs <= 0) return;
      entry = {
        key,
        tools: Object.freeze(tools.slice()),
        cachedAt: cachedAt ?? now(),
      };
    },
    invalidate,
    afterToolCalls(calls, turnTools) {
      for (const item of calls) {
        if (!isCachePreservingToolCall(item.call, item.outcome, turnTools)) {
          invalidate();
          return false;
        }
      }
      return true;
    },
    stats: () => ({ hits, misses, invalidations }),
  };
}
