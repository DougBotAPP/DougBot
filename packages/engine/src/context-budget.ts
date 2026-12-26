import {
  type ContentBlock,
  contextWindowOf,
  contextWindowWithin,
  type ModelMessage,
  type SystemBlock,
  type ToolSpec,
  textOf,
  toolImageChars,
} from "@dougbot/providers";
import { REQUEST_APPROVAL_TOOL } from "./approval-requests";
import { ASK_CHOICES_TOOL, SHOW_BLOCK_TOOL, START_POLL_TOOL } from "./blocks";
import { ASK_PERSON_TOOL, DESKTOP_ASK_PERSON_TOOL } from "./browser/handoff";
import { ASK_AGENT_TOOL } from "./consultations";
import { EXPAND_TOOL } from "./context/tools";
import { cutText, cutTextEnd } from "./format";
import type { Judge } from "./judge";
import { ASK_USER_TOOL } from "./questions";
import { REQUEST_SECRET_TOOL } from "./secrets";
import { LOAD_SKILL_TOOL } from "./skill-tools";
import { REQUEST_PERMISSION_TOOL } from "./tools/permission";

/**
 * Context budget of a run: before each model call the request's size is
 * estimated locally (no network, any provider), and when it wouldn't fit the
 * model's window, old tool results give way to a short placeholder until it
 * does. The latest turn's results, the system prompt and every text the
 * people and the agent wrote stay as they are. The judge (Jev) picks which
 * results go ("does the agent still need this to finish?"), lowest
 * probability first; without an answer in time, the oldest go first. Nothing
 * is summarized: a removed result is one tool call away.
 *
 * The engine saves the compacted messages on the transcript: later turns and
 * resumes send the same history (the prompt cache breaks once, at the
 * compaction, not every turn), and the judge only runs again when the run
 * grows past the budget again. When even removing every old result isn't
 * enough, the call goes as it is (no new failure mode).
 */

/**
 * Characters per token of the estimate. Real tokenizers give ~3.5–4 for prose
 * and ~2.5–3 for code and JSON (what tool results mostly are); 3 errs on the
 * side of compacting a bit early rather than overflowing.
 */
export const CHARS_PER_TOKEN = 3;
/** Per message and per block: role markers, ids, JSON structure. */
const OVERHEAD_CHARS = 16;
/** Kept free besides the output tokens, for the estimate's error and what the provider adds (tool-use prompt). */
export const CONTEXT_MARGIN = 0.05;
/** The judge answers within this, or the oldest results go first. */
export const CONTEXT_BUDGET_TIMEOUT_MS = 1500;
/** Results shorter than this are left alone (a placeholder would save next to nothing). */
export const MIN_REMOVABLE_CHARS = 1000;
/** At most this many results go to the judge (the largest); the rest go last, oldest first. */
const MAX_JUDGED = 40;
/** Start of each result the judge reads. */
const EXCERPT_CHARS = 600;

const REMOVED_PREFIX = "[Result removed to save space:";
/** What a removed tool result says instead. */
export const removedPlaceholder = (chars: number) =>
  `${REMOVED_PREFIX} ${chars} chars. Call the tool again if you need it.]`;

const resultChars = (b: Extract<ContentBlock, { type: "tool_result" }>) =>
  b.content.length + (b.images ?? []).reduce((n, i) => n + toolImageChars(i), 0);

// biome-ignore lint/suspicious/noControlCharactersInRegex: JSON.stringify escapes U+0000-U+001F and lone surrogates
const NEEDS_JSON_ESCAPE = /["\\\u0000-\u001f\ud800-\udfff]/;
const jsonStringLength = (s: string) => (NEEDS_JSON_ESCAPE.test(s) ? JSON.stringify(s).length : s.length + 2);

const schemaLenCache = new WeakMap<object, number>();
const opaqueDataLenCache = new WeakMap<object, number>();
const toolInputCache = new WeakMap<
  object,
  { fullLen: number; cutId?: string; cutObj?: Record<string, unknown>; cutLen?: number }
>();

function schemaChars(schema: Record<string, unknown>): number {
  if (!schema || typeof schema !== "object") return JSON.stringify(schema).length;
  const cached = schemaLenCache.get(schema);
  if (cached !== undefined) return cached;
  const len = JSON.stringify(schema).length;
  schemaLenCache.set(schema, len);
  return len;
}

function opaqueDataChars(data: unknown): number {
  if (typeof data === "string") return jsonStringLength(data);
  if (data && typeof data === "object") {
    const cached = opaqueDataLenCache.get(data);
    if (cached !== undefined) return cached;
    const len = JSON.stringify(data).length;
    opaqueDataLenCache.set(data, len);
    return len;
  }
  return JSON.stringify(data).length;
}

function toolInputEntry(input: Record<string, unknown>) {
  if (!input || typeof input !== "object") return { fullLen: JSON.stringify(input).length };
  let entry = toolInputCache.get(input);
  if (!entry) {
    entry = { fullLen: JSON.stringify(input).length };
    toolInputCache.set(input, entry);
  }
  return entry;
}

function cutToolInput(input: Record<string, unknown>, id: string): { obj: Record<string, unknown>; len: number } {
  const entry = toolInputEntry(input);
  if (entry.cutId === id && entry.cutObj !== undefined && entry.cutLen !== undefined) {
    return { obj: entry.cutObj, len: entry.cutLen };
  }
  const obj = cutStrings(input, id) as Record<string, unknown>;
  const len = JSON.stringify(obj).length;
  entry.cutId = id;
  entry.cutObj = obj;
  entry.cutLen = len;
  if (obj && typeof obj === "object" && obj !== input) toolInputCache.set(obj, { fullLen: len });
  return { obj, len };
}

const blockChars = (b: ContentBlock) =>
  b.type === "text"
    ? b.text.length
    : b.type === "tool_use"
      ? b.name.length + toolInputEntry(b.input).fullLen
      : b.type === "tool_result"
        ? resultChars(b)
        : opaqueDataChars(b.data);

/** Size before rounding to tokens. Compaction needs the exact excess in characters. */
function requestChars(request: {
  system: SystemBlock[];
  messages: ModelMessage[];
  tools?: Pick<ToolSpec, "name" | "description" | "inputSchema">[];
}): number {
  let chars = 0;
  for (const s of request.system) chars += s.text.length;
  for (const m of request.messages) {
    chars += OVERHEAD_CHARS;
    if (typeof m.content === "string") chars += m.content.length;
    else for (const b of m.content) chars += OVERHEAD_CHARS + blockChars(b);
  }
  for (const t of request.tools ?? [])
    chars += OVERHEAD_CHARS + t.name.length + t.description.length + schemaChars(t.inputSchema);
  return chars;
}

export function estimateRequestTokens(request: Parameters<typeof requestChars>[0]): number {
  return Math.ceil(requestChars(request) / CHARS_PER_TOKEN);
}

/**
 * Past this, old results go even when the window has room: every turn resends the whole context (cost). An
 * agent's own limit (`agents.context_tokens`) takes its place: whoever chose 1M chose to pay for it.
 */
export const MAX_CONTEXT_TOKENS = 500_000;

/** Input tokens a request may have: the window minus the output tokens and the margin, at most `maxTokens`. */
export const contextBudgetTokens = (windowTokens: number, maxOutputTokens: number, maxTokens = MAX_CONTEXT_TOKENS) =>
  Math.min(maxTokens, Math.max(0, windowTokens - maxOutputTokens - Math.ceil(windowTokens * CONTEXT_MARGIN)));

/** A tool result that may be removed. `position`: its order in the run (0 = oldest). */
export interface ToolResultCandidate {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  chars: number;
  /** A result already cut for expand keeps its displayed text when its images go. */
  keepChars?: number;
  /** A full result and its short references leave the view together. */
  repeats?: { id: string; chars: number }[];
  excerpt: string;
  position: number;
}

const hasToolResult = (m: ModelMessage) =>
  typeof m.content !== "string" && m.content.some((b) => b.type === "tool_result");

/** Index of the last message that matches, or -1 (`findLastIndex` is past the ES2022 lib). */
const lastIndexOf = (messages: ModelMessage[], match: (m: ModelMessage) => boolean) => {
  for (let i = messages.length - 1; i >= 0; i--) if (match(messages[i] as ModelMessage)) return i;
  return -1;
};

/**
 * The tool results that may give way, oldest first: every one before the
 * latest message with results (the latest turn's), not removed already, and
 * long enough to be worth it.
 */
export function removableToolResults(
  messages: ModelMessage[],
  keepText = cutResultIds(messages),
): ToolResultCandidate[] {
  const latest = lastIndexOf(messages, hasToolResult);
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  // Compaction addresses every result by id. A repeated id could also erase the latest turn.
  const byId = new Map<string, ToolResultCandidate | null>();
  messages.forEach((m, i) => {
    if (typeof m.content === "string") return;
    for (const b of m.content) {
      if (b.type === "tool_use") calls.set(b.id, { name: b.name, input: b.input });
      if (b.type !== "tool_result") continue;
      const id = b.toolUseId;
      const source = repeatOf(b);
      if (source) {
        const first = byId.get(source.id);
        if (first) {
          first.repeats ??= [];
          first.repeats.push({ id, chars: b.content.length });
        }
        continue;
      }
      const keep = keepText.has(id);
      const chars = resultChars(b);
      if (
        byId.has(id) ||
        i >= latest ||
        chars < MIN_REMOVABLE_CHARS ||
        b.content.startsWith(REMOVED_PREFIX) ||
        (keep && !b.images?.length)
      ) {
        byId.set(id, null);
        continue;
      }
      const call = calls.get(id);
      byId.set(id, {
        toolUseId: id,
        name: call?.name ?? "unknown",
        input: call?.input ?? {},
        chars,
        ...(keep ? { keepChars: b.content.length } : {}),
        excerpt: cutText(b.content, EXCERPT_CHARS),
        position: byId.size,
      });
    }
  });
  return [...byId.values()].filter((c) => c !== null);
}

const savedChars = (c: ToolResultCandidate) => {
  const placeholder = removedPlaceholder(c.chars).length;
  return c.chars - (c.keepChars ?? placeholder) + (c.repeats?.reduce((n, r) => n + r.chars - placeholder, 0) ?? 0);
};

/**
 * Which results to remove to save `needChars`: lowest probability first
 * (`scores`, by tool use id; one without a score goes after the scored ones),
 * the oldest first among equals, or simply oldest first without scores.
 */
export function pickRemovals(
  candidates: ToolResultCandidate[],
  needChars: number,
  scores?: Record<string, number> | null,
): string[] {
  const score = (c: ToolResultCandidate) => (scores ? (scores[c.toolUseId] ?? 1) : 0);
  const order = [...candidates].sort((a, b) => score(a) - score(b) || a.position - b.position);
  const picked: string[] = [];
  let saved = 0;
  for (const c of order) {
    if (saved >= needChars) break;
    picked.push(c.toolUseId);
    for (const repeat of c.repeats ?? []) picked.push(repeat.id);
    saved += savedChars(c);
  }
  return picked;
}

/**
 * The messages with those tool results replaced by the placeholder (untouched messages are the same objects). A result
 * in `keepText` (one the view shows cut, `cutResultIds`) loses only its images: `expand` reopens its text whole.
 */
export function compactToolResults(
  messages: ModelMessage[],
  toolUseIds: Set<string>,
  keepText: Set<string> = new Set(),
): ModelMessage[] {
  return messages.map((m) => {
    if (
      typeof m.content === "string" ||
      !m.content.some((b) => b.type === "tool_result" && toolUseIds.has(b.toolUseId))
    )
      return m;
    return {
      ...m,
      content: m.content.map((b) => {
        if (b.type !== "tool_result" || !toolUseIds.has(b.toolUseId)) return b;
        const { images: _images, ...rest } = b;
        if (keepText.has(b.toolUseId)) return rest;
        // The rebuilt view must use the length of the original result, even for a short reference.
        return { ...rest, content: removedPlaceholder(repeatOf(b)?.chars ?? resultChars(b)) };
      }),
    };
  });
}

/** Recent whole tool steps for ordinary results. Oversized logs have a smaller tail. */
export const KEEP_TOOL_STEPS = 4;
/** How many steps at a time the cut moves in a history no cache holds. */
const COLD_STEP_ANCHOR = 4;
/** An older result longer than this reads as its start and end, with the id `expand` reopens it by. */
export const LONG_OLD_RESULT = 1500;
const OLD_RESULT_HEAD = 500;
/** An envelope's closing marker (`untrustedBlock`) stays. */
const OLD_RESULT_TAIL = 100;
/** An older call whose arguments are longer than this has its long strings cut. */
export const LONG_OLD_INPUT = 1500;
const LONG_INPUT_STRING = 300;
const INPUT_STRING_HEAD = 200;

/** Where a person's decision or answer, another agent's answer, or a skill's instructions come back: read whole. */
const KEPT_WHOLE = new Set<string>([
  ASK_USER_TOOL,
  ASK_PERSON_TOOL,
  DESKTOP_ASK_PERSON_TOOL,
  ASK_AGENT_TOOL,
  LOAD_SKILL_TOOL,
  ASK_CHOICES_TOOL,
  SHOW_BLOCK_TOOL,
  START_POLL_TOOL,
  REQUEST_APPROVAL_TOOL,
  REQUEST_PERMISSION_TOOL,
  REQUEST_SECRET_TOOL,
]);
const keptWhole = (name: string) => KEPT_WHOLE.has(name);

const cutStrings = (value: unknown, id: string): unknown =>
  typeof value === "string"
    ? value.length <= LONG_INPUT_STRING
      ? value
      : `${cutText(value, INPUT_STRING_HEAD)}[… cut: ${value.length - INPUT_STRING_HEAD} more characters; expand ${id} reopens the call]`
    : Array.isArray(value)
      ? value.map((v) => cutStrings(v, id))
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutStrings(v, id)]))
        : value;

const reopensWhole = (id: string) => `expand ${id} reopens it whole]`;

/**
 * The least a cut takes out, in characters: less saves a few hundred cached tokens per turn, and an agent that still
 * needs what went (a folder's list, a file it is changing) reads it all again at full price.
 */
const WORTH_CUTTING = 20_000;

// Only the view carries this metadata. It never goes to the provider, and a tool cannot forge it in its output.
const REPEAT = Symbol("repeat");
const repeatOf = (b: ContentBlock) => (b as { [REPEAT]?: { id: string; chars: number } })[REPEAT];

/** Preserve every old cut and the full copy a result of the latest turn points to. */
export function cutResultIds(view: ModelMessage[]) {
  const protectedIds = new Set<string>();
  const latest = lastIndexOf(view, hasToolResult);
  for (const [i, m] of view.entries()) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type !== "tool_result" || !b.content.endsWith(reopensWhole(b.toolUseId))) continue;
      const source = repeatOf(b);
      if (!source) protectedIds.add(b.toolUseId);
      else if (i === latest) protectedIds.add(source.id);
    }
  }
  return protectedIds;
}

/** A result's length before a compaction took it, so what the cut decided then it still decides after. */
const REMOVED_LENGTH = new RegExp(`^${REMOVED_PREFIX.replace("[", "\\[")} (\\d+) chars`);
const lengthBefore = (content: string) => Number(REMOVED_LENGTH.exec(content)?.[1] ?? content.length);

/**
 * The view of a run's messages a model reads when it can `expand` (`tools`): tool calls and results older than the
 * last `KEEP_TOOL_STEPS` steps read cut, each with the call's id `expand` reopens it whole by (`toolCallText`). Never
 * cut: errors, answers and skills (`keptWhole`), short ones, the text people and the agent wrote, images.
 * An exact repeat can point back to an earlier full result even within the recent steps.
 *
 * The cut moves only when it pays (docs/adr/0043, addendum of 2026-12-23): changing an old message makes the provider
 * read everything after it again at full price, about ten times the cached one, so it waits until what it takes out is
 * at least as long as what has to be read again, and never less than `WORTH_CUTTING`. A short run is never cut, and a long one moves a few times. It is a
 * function of the messages alone, decided step by step and never taken back: the same history gives the same bytes.
 *
 * `cold`: nothing before this was sent (a computer's session reads the conversation once, in its first message), so
 * there is no cache to lose and the cut moves every `COLD_STEP_ANCHOR` steps.
 */
export function cutOldToolSteps(
  messages: ModelMessage[],
  tools: readonly { name: string }[],
  options: { cold?: boolean } = {},
): ModelMessage[] {
  if (!tools.some((t) => t.name === EXPAND_TOOL)) return messages;
  const steps: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as ModelMessage;
    if (m.role === "assistant" && typeof m.content !== "string" && m.content.some((b) => b.type === "tool_use")) {
      steps.push(i);
    }
  }
  if (steps.length === 0) return messages;

  // Cumulative lengths let us replay each cut decision without summing the same long history every turn.
  const stepCount = steps.length;
  const whole = new Float64Array(stepCount + 1);
  const savings = new Float64Array(stepCount + 1);
  let cutSteps = 0;
  let from = 0;
  let largeChars = 0;
  let longResults = 0;
  const names = new Map<string, string>();
  const results = new Set<string>();
  const ambiguous = new Set<string>();
  for (let n = 0; n < stepCount; n++) {
    const start = steps[n] as number;
    const stop = steps[n + 1] ?? messages.length;
    let full = 0;
    let saved = 0;
    for (let mi = start; mi < stop; mi++) {
      const m = messages[mi] as ModelMessage;
      if (typeof m.content === "string") continue;
      for (const b of m.content) {
        if (b.type === "tool_use") {
          if (names.has(b.id)) ambiguous.add(b.id);
          names.set(b.id, b.name);
          const fullLen = toolInputEntry(b.input).fullLen;
          full += fullLen;
          if (!keptWhole(b.name) && fullLen > LONG_OLD_INPUT) saved += fullLen - cutToolInput(b.input, b.id).len;
        } else if (b.type === "tool_result") {
          if (results.has(b.toolUseId)) ambiguous.add(b.toolUseId);
          results.add(b.toolUseId);
          const length = lengthBefore(b.content);
          full += length;
          const name = names.get(b.toolUseId);
          if (b.isError) continue;
          if (length >= 12_000) largeChars += length;
          if (name !== undefined && !keptWhole(name) && length > LONG_OLD_RESULT) {
            saved += length - OLD_RESULT_HEAD - OLD_RESULT_TAIL;
            if (b.content.length > LONG_OLD_RESULT && !b.images?.length && name !== EXPAND_TOOL) longResults++;
          }
        } else if (m.role === "assistant" && b.type === "text") full += b.text.length;
      }
    }
    whole[n + 1] = (whole[n] as number) + full;
    savings[n + 1] = (savings[n] as number) + saved;
    // Large payloads leave a smaller tail. Their sum never decreases as the transcript grows.
    const keep = largeChars >= 128_000 ? 2 : largeChars >= 48_000 ? 3 : KEEP_TOOL_STEPS;
    const old = n + 1 - keep;
    const to = options.cold ? Math.floor(Math.max(0, old) / COLD_STEP_ANCHOR) * COLD_STEP_ANCHOR : old;
    // The first step that changes: what comes before it stays cached.
    while (from < to && savings[from] === savings[from + 1]) from++;
    if (from >= to) continue;
    const removed = (savings[to] as number) - (savings[from] as number);
    const readAgain = (whole[n + 1] as number) - (whole[from] as number) - removed;
    if (options.cold || removed >= Math.max(readAgain, WORTH_CUTTING)) {
      cutSteps = to;
      from = to;
    }
  }
  if (!cutSteps && longResults < 2) return messages;
  const end = cutSteps ? (steps[cutSteps] as number) : 0;
  const calls = new Map<string, { name: string; cut: boolean }>();
  // Only fold a repeat if the preceding result from this tool is still here in full. Keep the first copy
  // stable as the transcript grows. A change, error or image starts over. Every call still ran.
  const previous = new Map<string, { id: string; text: string }>();
  let edited = false;
  const view = messages.map((m, i) => {
    if (typeof m.content === "string" || i < (steps[0] as number)) return m;
    let changed = false;
    const content = m.content.map((b) => {
      if (b.type === "tool_use") {
        const cut = i < end && !keptWhole(b.name);
        calls.set(b.id, { name: b.name, cut });
        if (!cut || toolInputEntry(b.input).fullLen <= LONG_OLD_INPUT) return b;
        changed = true;
        return { ...b, input: cutToolInput(b.input, b.id).obj };
      }
      if (b.type !== "tool_result") return b;
      const call = calls.get(b.toolUseId);
      if (!call || keptWhole(call.name)) return b;
      const last = previous.get(call.name);
      previous.delete(call.name);
      if (b.isError || b.content.length <= LONG_OLD_RESULT || ambiguous.has(b.toolUseId)) return b;
      if (!call.cut) {
        if (call.name === EXPAND_TOOL || b.images?.length || !/^[\w.:-]{1,128}$/.test(b.toolUseId)) return b;
        if (!last || last.text !== b.content) {
          previous.set(call.name, { id: b.toolUseId, text: b.content });
          return b;
        }
        previous.set(call.name, last);
        changed = true;
        const reference = {
          ...b,
          content: `[Same text as result ${last.id} (previous ${call.name} result). ${reopensWhole(b.toolUseId)}`,
        };
        return Object.defineProperty(reference, REPEAT, { value: { id: last.id, chars: b.content.length } });
      }
      changed = true;
      const cut = b.content.length - OLD_RESULT_HEAD - OLD_RESULT_TAIL;
      return {
        ...b,
        // The note after the end: outside an envelope (`untrustedBlock`), read as ours, not as the data's.
        content: `${cutText(b.content, OLD_RESULT_HEAD)}\n[…]\n${cutTextEnd(b.content, OLD_RESULT_TAIL)}\n[Cut: ${cut} of this ${call.name} result's ${b.content.length} characters, in the middle; ${reopensWhole(b.toolUseId)}`,
      };
    });
    if (changed) edited = true;
    return changed ? { ...m, content } : m;
  });
  return edited ? view : messages;
}

/**
 * Base64 of the images one request carries, newest kept first: under the smallest request the APIs take (Gemini's
 * 20 MB), so a run that read several large pictures still goes out.
 */
export const IMAGES_PER_REQUEST_CHARS = 15_000_000;

/** The messages with older tool results' images dropped (a note says so) past `maxChars` of base64, else the same array. */
export function dropOldImages(messages: ModelMessage[], maxChars = IMAGES_PER_REQUEST_CHARS): ModelMessage[] {
  let total = 0;
  let changed = false;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i] as ModelMessage;
    if (typeof m.content === "string") continue;
    let dropped = false;
    const content = m.content.map((b) => {
      if (b.type !== "tool_result" || !b.images?.length) return b;
      total += b.images.reduce((n, img) => n + img.data.length, 0);
      if (total <= maxChars) return b;
      dropped = true;
      const { images: _images, ...rest } = b;
      return { ...rest, content: `${b.content}\n[Image removed to save space. Read the file again if you need it.]` };
    });
    if (dropped) {
      out[i] = { ...m, content };
      changed = true;
    }
  }
  return changed ? out : messages;
}

/** What the person asked: `task`, else the latest message of a person (not a tool result). */
function taskOf(messages: ModelMessage[], task: string | undefined): string {
  if (task?.trim()) return task;
  const i = lastIndexOf(messages, (m) => m.role === "user" && !hasToolResult(m) && textOf(m.content).trim() !== "");
  return i >= 0 ? textOf((messages[i] as ModelMessage).content) : "";
}

/**
 * One calibrated yes/no per result (the largest `MAX_JUDGED`), all in one
 * judge request: "does the agent still need this to finish?". Null scores
 * when the judge doesn't answer in time or fails.
 */
async function scoreToolResults(
  judge: Judge,
  input: {
    orgId: string;
    agentId?: string;
    runId?: string;
    task: string;
    now: string;
    candidates: ToolResultCandidate[];
    timeoutMs?: number;
  },
): Promise<{ scores: Record<string, number> | null; source: "judge" | "timeout" | "error" }> {
  const judged = [...input.candidates].sort((a, b) => b.chars - a.chars).slice(0, MAX_JUDGED);
  const questions = Object.fromEntries(
    judged.map((c, i) => [
      `r${i}`,
      {
        type: "noul" as const,
        instructions: `An AI agent is working on \`task\` for a person; \`now\` is what it said last. Earlier in this run it called a tool and got the result below. Does it still need this result in front of it to finish the task? Tool: ${c.name} ${cutText(JSON.stringify(c.input), 300)}. Result (${c.chars} chars, start): ${c.excerpt}`,
        criteria: {
          true: "It still needs it: what it is doing now builds on this result, or its answer depends on details only this result has.",
          false: "It no longer needs it: the step it served is done, or it was not useful.",
        },
      },
    ]),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), input.timeoutMs ?? CONTEXT_BUDGET_TIMEOUT_MS);
  });
  try {
    const answers = await Promise.race([
      judge.ask({
        orgId: input.orgId,
        agentId: input.agentId,
        runId: input.runId,
        kind: "context_budget",
        calibrated: true,
        state: { task: cutText(input.task, 2000), now: cutText(input.now, 1500) },
        questions,
      }),
      timeout,
    ]);
    if (answers === "timeout") return { scores: null, source: "timeout" };
    const scores: Record<string, number> = Object.create(null);
    judged.forEach((c, i) => {
      // Unanswered: kept, like an unscored result in `pickRemovals` (never removed ahead of one judged unneeded).
      scores[c.toolUseId] = Math.round((answers[`r${i}`]?.noul ?? 1) * 1000) / 1000;
    });
    return { scores, source: "judge" };
  } catch {
    return { scores: null, source: "error" };
  } finally {
    clearTimeout(timer);
  }
}

/** What a compaction did, for the run's `context` step. */
export interface ContextBudgetReport {
  windowTokens: number;
  budgetTokens: number;
  /** Estimated input tokens before and after. */
  estimatedTokens: number;
  afterTokens: number;
  removed: number;
  removedChars: number;
  /** Who picked: the judge, why it fell back to oldest first ("timeout", "error", "none"), or "all" (every old result had to go). */
  source: "judge" | "timeout" | "error" | "none" | "all";
  /** The removed results' probabilities (judge only). */
  scores?: Record<string, number>;
  /** Still over budget after removing every old result: the call goes as it is. */
  fits: boolean;
}

/**
 * Fits the request of the next model call into the model's window: null when
 * it fits (or nothing can be removed), else the compacted messages and what
 * was done. The judge is asked only here, when over budget.
 */
export async function fitContextWindow(
  judge: Judge | null | undefined,
  input: {
    orgId: string;
    /** The agent and run, for the judge's usage record. */
    agentId?: string;
    runId?: string;
    model: string;
    /** Overrides the catalog's window (tests). */
    windowTokens?: number;
    /** The agent's limit (`agents.context_tokens`): the window when smaller, and no `MAX_CONTEXT_TOKENS` cap. */
    limitTokens?: number | null;
    maxOutputTokens: number;
    system: SystemBlock[];
    messages: ModelMessage[];
    tools?: Pick<ToolSpec, "name" | "description" | "inputSchema">[];
    /** What the run answers (the trigger); the latest person message when empty. */
    task?: string;
    timeoutMs?: number;
  },
): Promise<{
  messages: ModelMessage[];
  removed: Set<string>;
  keepText: Set<string>;
  report: ContextBudgetReport;
} | null> {
  const windowTokens = contextWindowWithin(input.windowTokens ?? contextWindowOf(input.model), input.limitTokens);
  const budgetTokens = contextBudgetTokens(
    windowTokens,
    input.maxOutputTokens,
    input.limitTokens ? Number.POSITIVE_INFINITY : MAX_CONTEXT_TOKENS,
  );
  const chars = requestChars(input);
  const estimatedTokens = Math.ceil(chars / CHARS_PER_TOKEN);
  if (estimatedTokens <= budgetTokens) return null;
  const keepText = cutResultIds(input.messages);
  const candidates = removableToolResults(input.messages, keepText);
  if (candidates.length === 0) return null;
  const needChars = chars - budgetTokens * CHARS_PER_TOKEN;
  let scores: Record<string, number> | null = null;
  let source: ContextBudgetReport["source"];
  if (candidates.reduce((n, c) => n + savedChars(c), 0) <= needChars) source = "all";
  else if (!judge) source = "none";
  else {
    const last = input.messages[lastIndexOf(input.messages, (m) => m.role === "assistant")];
    const judged = await scoreToolResults(judge, {
      orgId: input.orgId,
      agentId: input.agentId,
      runId: input.runId,
      task: taskOf(input.messages, input.task),
      now: last ? textOf(last.content) : "",
      candidates,
      timeoutMs: input.timeoutMs,
    });
    scores = judged.scores;
    source = judged.source;
  }
  const ids = pickRemovals(candidates, needChars, scores);
  const finalScores = scores;
  const removed = new Set(ids);
  const messages = compactToolResults(input.messages, removed, keepText);
  const afterTokens = estimateRequestTokens({ ...input, messages });
  return {
    messages,
    removed,
    keepText,
    report: {
      windowTokens,
      budgetTokens,
      estimatedTokens,
      afterTokens,
      removed: ids.length,
      removedChars: candidates
        .filter((c) => removed.has(c.toolUseId))
        .reduce((n, c) => n + c.chars - (c.keepChars ?? 0) + (c.repeats?.reduce((sum, r) => sum + r.chars, 0) ?? 0), 0),
      source,
      ...(finalScores ? { scores: Object.fromEntries(ids.map((id) => [id, finalScores[id] ?? 1])) } : {}),
      fits: afterTokens <= budgetTokens,
    },
  };
}
