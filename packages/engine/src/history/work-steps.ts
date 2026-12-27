import { and, asc, type Executor, eq, inArray, schema, sql } from "@dougbot/db";
import type { AgentsDmReads } from "../agents-dm-reads";
import { UUID } from "../authority";
import { promptPoll, redactCredentials, scrubSignIns, toolCommand, toolDetail } from "../tool-detail";
import { neutralizeUntrusted } from "../untrusted";

/**
 * Formats captured work steps from `agent_run_steps` for `history_read` (`includeWorkSteps`) and replacement-session
 * handoffs (docs/adr/doug-0092-history-recall-and-session-handoff.md). Reads only persisted steps in PostgreSQL (never
 * spawns an old provider CLI process), pairs `tool_call` and `tool_result` by `toolUseId`, caps at 40 steps per run,
 * redacts credentials, omits external/untrusted payloads (`outside: true`), and never exposes raw reasoning or full
 * tool result bodies.
 */

const { agentRuns, agentRunSteps } = schema;

/** Maximum number of captured tool/error steps formatted per run before appending `(later steps left out)`. */
export const WORK_STEPS_PER_RUN_LIMIT = 40;

const COMMAND_MAX = 200;
const DETAIL_MAX = 120;
const ERROR_LINE_MAX = 200;

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

function safeClean(text: string): string {
  return neutralizeUntrusted(scrubSignIns(redactCredentials(text), "••••").text);
}

function extractCommand(name: string, data: Record<string, unknown>, withCode = false): string | null {
  if (data.personal === true) return null;
  if (typeof data.command === "string" && data.command.trim()) return data.command;
  const input =
    data.input && typeof data.input === "object" && !Array.isArray(data.input)
      ? (data.input as Record<string, unknown>)
      : undefined;
  const viaPrompt = toolCommand(name, input);
  if (viaPrompt) return viaPrompt;
  if (withCode && name === "run_code" && typeof input?.code === "string" && input.code.trim()) return input.code;
  if (name === "Bash" || name === "commandExecution" || name === "shell" || name === "exec") {
    const cmd = input?.command ?? input?.cmd;
    if (typeof cmd === "string" && cmd.trim()) return cmd;
  }
  return null;
}

function extractDetail(name: string, data: Record<string, unknown>): string | null {
  if (data.personal === true) return null;
  if (typeof data.detail === "string" && data.detail.trim()) return data.detail;
  const input =
    data.input && typeof data.input === "object" && !Array.isArray(data.input)
      ? (data.input as Record<string, unknown>)
      : undefined;
  const viaTool = toolDetail(name, input);
  if (viaTool) return viaTool;
  if (!input) return null;
  for (const key of ["file_path", "path", "notebook_path", "query", "title", "url"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      // Never include query strings of URLs that might carry tokens.
      if (key === "url") {
        const m = /^https?:\/\/([^/?#\s]+)([^?#\s]*)/i.exec(val.trim());
        if (m) return `${m[1] ?? ""}${m[2] ?? ""}`;
      }
      return val;
    }
  }
  return null;
}

function isOutsideStep(data: Record<string, unknown>): boolean {
  if (data.outside === true || data.external === true) return true;
  const nested = data.data;
  if (nested && typeof nested === "object" && (nested as { outside?: unknown }).outside === true) return true;
  return false;
}

function formatErrorLine(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const firstLine = raw
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return null;
  return clip(safeClean(firstLine), ERROR_LINE_MAX);
}

interface RawStepRow {
  runId: string;
  seq: number;
  kind: "tool_call" | "tool_result" | "error";
  data: Record<string, unknown>;
}

/**
 * How a run's steps are written: `commandMax` the characters of a command kept, `withCode` the code `run_code` ran as
 * its command (a routine's next session reuses the last firing's steps, doug-0068 addendum 2026-12-06).
 */
export interface WorkStepsFormat {
  commandMax?: number;
  withCode?: boolean;
}

/** Formats one run's ordered `tool_call`, `tool_result`, and `error` rows into a `[work steps]` block, or null. */
export function formatRunWorkSteps(rows: readonly RawStepRow[], format: WorkStepsFormat = {}): string | null {
  const commandMax = format.commandMax ?? COMMAND_MAX;
  const resultsByUseId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (row.kind !== "tool_result") continue;
    const useId = typeof row.data.toolUseId === "string" ? row.data.toolUseId : null;
    if (useId) resultsByUseId.set(useId, row.data);
  }

  const consumedUseIds = new Set<string>();
  const formatted: string[] = [];

  for (const row of rows) {
    // One extra entry establishes the omission marker. A retained call can still
    // have its result anywhere in the run, so index all results first.
    if (formatted.length > WORK_STEPS_PER_RUN_LIMIT) break;
    const data = row.data ?? {};
    if (row.kind === "tool_call") {
      const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : "step";
      const input =
        data.input && typeof data.input === "object" && !Array.isArray(data.input)
          ? (data.input as Record<string, unknown>)
          : undefined;
      if (promptPoll(name, input)) continue;
      const useId = typeof data.toolUseId === "string" ? data.toolUseId : null;
      const result = useId ? resultsByUseId.get(useId) : undefined;
      if (useId) consumedUseIds.add(useId);

      const failed = result?.isError === true;
      const status = !result ? "unfinished" : failed ? "failed" : "completed";
      const cmd = extractCommand(name, data, format.withCode);
      const detail = cmd ? null : extractDetail(name, data);
      const head = cmd
        ? `$ ${clip(safeClean(cmd), commandMax)} (${status})`
        : `tool ${clip(safeClean(name), 80)}${detail ? ` ${clip(safeClean(detail), DETAIL_MAX)}` : ""} (${status})`;

      const errorLine =
        failed && result && data.personal !== true && result.personal !== true && !isOutsideStep(result)
          ? formatErrorLine(result.shownContent ?? result.content ?? result.error)
          : null;
      formatted.push(errorLine ? `${head}\n${errorLine}` : head);
      continue;
    }

    if (row.kind === "tool_result") {
      const useId = typeof data.toolUseId === "string" ? data.toolUseId : null;
      if (useId && consumedUseIds.has(useId)) continue;
      const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : "step";
      if (name === "permission_prompt") continue;
      const failed = data.isError === true;
      const status = failed ? "failed" : "completed";
      const head = `tool ${clip(safeClean(name), 80)} (${status})`;
      const errorLine =
        failed && data.personal !== true && !isOutsideStep(data)
          ? formatErrorLine(data.shownContent ?? data.content ?? data.error)
          : null;
      formatted.push(errorLine ? `${head}\n${errorLine}` : head);
      continue;
    }

    if (row.kind === "error") {
      if (data.personal === true || isOutsideStep(data)) continue;
      const reason =
        typeof data.reason === "string" && data.reason.trim()
          ? data.reason.trim()
          : typeof data.code === "string" && data.code.trim()
            ? data.code.trim()
            : "error";
      const head = `error ${clip(safeClean(reason), 80)} (failed)`;
      const errorLine = formatErrorLine(data.message ?? data.detail);
      formatted.push(errorLine ? `${head}\n${errorLine}` : head);
    }
  }

  if (formatted.length === 0) return null;
  const kept = formatted.slice(0, WORK_STEPS_PER_RUN_LIMIT);
  const cut = formatted.length > WORK_STEPS_PER_RUN_LIMIT ? ["(later steps left out)"] : [];
  return ["[work steps]", ...kept, ...cut, "[end work steps]"].join("\n");
}

/**
 * Loads captured work steps in batch for `runIds` that belong to `(orgId, channelId)` and pass `dmReads` when the
 * conversation is an agents-only DM. Returns a map of `runId -> formatted workSteps`.
 */
export async function loadCapturedWorkSteps(
  db: Executor,
  input: {
    orgId: string;
    channelId: string;
    runIds: readonly string[];
    dmReads?: AgentsDmReads | null;
  },
  format: WorkStepsFormat = {},
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(input.runIds.filter((id) => UUID.test(id)))];
  if (uniqueIds.length === 0) return new Map();

  let allowedRunIds = uniqueIds;
  if (input.dmReads) {
    const checks = await Promise.all(uniqueIds.map((id) => input.dmReads?.ofRun(id)));
    allowedRunIds = uniqueIds.filter((_, i) => checks[i] === true);
    if (allowedRunIds.length === 0) return new Map();
  }

  const withCode = format.withCode === true;
  const d = agentRunSteps.data;
  const errorStrSql = (field: "shownContent" | "content" | "error" | "message" | "detail") => {
    const key = sql.raw(`'${field}'`);
    return sql`case
      when jsonb_typeof(${d}->${key}) = 'string' then to_jsonb(left(ltrim(${d}->>${key}, E' \\t\\r\\n'), 4096))
      when jsonb_typeof(${d}->${key}) is not null and jsonb_typeof(${d}->${key}) <> 'null' then 'false'::jsonb
      else null
    end`;
  };
  const notOutsideSql = sql`${d}->'outside' is distinct from 'true'::jsonb and ${d}->'external' is distinct from 'true'::jsonb and ${d}->'data'->'outside' is distinct from 'true'::jsonb`;
  const toolResultErrSql = sql`${d}->'isError' = 'true'::jsonb and ${d}->'personal' is distinct from 'true'::jsonb and ${notOutsideSql}`;
  const errorSafeSql = sql`${d}->'personal' is distinct from 'true'::jsonb and ${notOutsideSql}`;
  const projectedData = sql<Record<string, unknown>>`jsonb_strip_nulls(case ${agentRunSteps.kind}
    when 'tool_call' then jsonb_build_object(
      'toolUseId', ${d}->'toolUseId',
      'name', ${d}->'name',
      'personal', ${d}->'personal',
      'command', ${d}->'command',
      'detail', ${d}->'detail',
      'input', case when jsonb_typeof(${d}->'input') = 'object' then jsonb_build_object(
        'request_id', ${d}->'input'->'request_id',
        'tool_name', ${d}->'input'->'tool_name',
        'command', ${d}->'input'->'command',
        'cmd', ${d}->'input'->'cmd',
        'name', ${d}->'input'->'name',
        'stage', ${d}->'input'->'stage',
        'path', ${d}->'input'->'path',
        'visibility', ${d}->'input'->'visibility',
        'skill_name', ${d}->'input'->'skill_name',
        'title', ${d}->'input'->'title',
        'issue', ${d}->'input'->'issue',
        'language', ${d}->'input'->'language',
        'skill', ${d}->'input'->'skill',
        'url', ${d}->'input'->'url',
        'workspace_root', ${d}->'input'->'workspace_root',
        'pending_request_id', ${d}->'input'->'pending_request_id',
        'thread_id', ${d}->'input'->'thread_id',
        'mode', ${d}->'input'->'mode',
        'query', ${d}->'input'->'query',
        'action', ${d}->'input'->'action',
        'tool', ${d}->'input'->'tool',
        'file_path', ${d}->'input'->'file_path',
        'notebook_path', ${d}->'input'->'notebook_path',
        'code', ${withCode ? sql`case when ${d}->>'name' = 'run_code' then ${d}->'input'->'code' else null end` : sql`null`},
        'input', case when ${d}->>'name' = 'permission_prompt' then ${d}->'input'->'input' else null end
      ) else null end
    )
    when 'tool_result' then jsonb_build_object(
      'toolUseId', ${d}->'toolUseId',
      'name', ${d}->'name',
      'personal', ${d}->'personal',
      'isError', ${d}->'isError',
      'outside', ${d}->'outside',
      'external', ${d}->'external',
      'data', case when ${d}->'data'->'outside' = 'true'::jsonb then '{"outside":true}'::jsonb else null end,
      'shownContent', case when ${toolResultErrSql} then ${errorStrSql("shownContent")} else null end,
      'content', case when ${toolResultErrSql} then ${errorStrSql("content")} else null end,
      'error', case when ${toolResultErrSql} then ${errorStrSql("error")} else null end
    )
    when 'error' then jsonb_build_object(
      'personal', ${d}->'personal',
      'outside', ${d}->'outside',
      'external', ${d}->'external',
      'data', case when ${d}->'data'->'outside' = 'true'::jsonb then '{"outside":true}'::jsonb else null end,
      'reason', ${d}->'reason',
      'code', ${d}->'code',
      'message', case when ${errorSafeSql} then ${errorStrSql("message")} else null end,
      'detail', case when ${errorSafeSql} then ${errorStrSql("detail")} else null end
    )
    else '{}'::jsonb
  end)`;

  const rows = await db
    .select({
      runId: agentRunSteps.runId,
      seq: agentRunSteps.seq,
      kind: agentRunSteps.kind,
      data: projectedData,
    })
    .from(agentRunSteps)
    .innerJoin(
      agentRuns,
      and(
        eq(agentRuns.id, agentRunSteps.runId),
        eq(agentRuns.orgId, input.orgId),
        eq(agentRuns.channelId, input.channelId),
      ),
    )
    .where(
      and(
        eq(agentRunSteps.orgId, input.orgId),
        inArray(agentRunSteps.runId, allowedRunIds),
        inArray(agentRunSteps.kind, ["tool_call", "tool_result", "error"]),
      ),
    )
    .orderBy(asc(agentRunSteps.runId), asc(agentRunSteps.seq));

  const byRun = new Map<string, RawStepRow[]>();
  for (const row of rows) {
    if (row.kind !== "tool_call" && row.kind !== "tool_result" && row.kind !== "error") continue;
    const list = byRun.get(row.runId) ?? [];
    list.push({
      runId: row.runId,
      seq: row.seq,
      kind: row.kind,
      data: (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>,
    });
    byRun.set(row.runId, list);
  }

  const out = new Map<string, string>();
  for (const [runId, runRows] of byRun) {
    const formatted = formatRunWorkSteps(runRows, format);
    if (formatted) out.set(runId, formatted);
  }
  return out;
}
