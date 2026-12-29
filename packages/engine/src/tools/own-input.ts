import { cutAtWord } from "@dougbot/adapters/redact";
import { type JsonSchema, validateJson } from "./json-schema";
import { repairInput, unwrapInput } from "./repair-input";
import type { ToolDefinition } from "./types";

type Input = Record<string, unknown>;
const isRecord = (v: unknown): v is Input => typeof v === "object" && v !== null && !Array.isArray(v);
const propsOf = (schema: JsonSchema) =>
  (isRecord(schema.properties) ? schema.properties : {}) as Record<string, JsonSchema>;
const says = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * The short lines of our own tools: a label, a note to oneself, one line of news. One a little too long goes shortened.
 * Never what a person asked for (a message, a document, a caption): that is refused, for the agent to rewrite. Each
 * limit is the tool's own; a test holds every path to the real tool.
 */
export const SHORT_LINES: Readonly<Record<string, readonly string[]>> = {
  say_now: ["text"],
  run_code: ["action"],
  run_skill_script: ["action"],
  work_in_background: ["title", "say"],
  post_update: ["text"],
  hand_off: [
    "alerts[].title",
    "alerts[].text",
    "checks[].verify",
    "checks[].resolved",
    "report.checked[]",
    "report.missing[]",
    "report.next[]",
    "report.blocked",
    "report.headline",
  ],
};

/** What a reading tool can do without: how much to answer, or in which order or shape. */
const OPTIONS = new Set([
  "limit",
  "max",
  "max_results",
  "count",
  "top",
  "page_size",
  "per_page",
  "sort",
  "sort_by",
  "order",
  "order_by",
  "verbose",
  "detailed",
  "format",
  "fields",
]);
/** Which of what it lists to answer: without it the tool answers more, and the agent is told so. */
const FILTERS = new Set([
  "query",
  "q",
  "search",
  "keyword",
  "keywords",
  "status",
  "state",
  "type",
  "kind",
  "assignee",
  "owner",
  "author",
  "posted",
  "since",
  "until",
  "after",
  "before",
  "date",
  "tag",
  "tags",
  "label",
  "labels",
]);
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const isOptionSnake = (s: string) => OPTIONS.has(s) || s.startsWith("include_");

const CHANGES = new Set(["edit", "change", "modify", "set", "move", "add", "attach", "save"]);
const LOOKS = new Set(["get", "open", "view", "show", "fetch"]);

/** What a call left out and its other fields already say. Never an action that takes something away. */
const LEFT_OUT: Readonly<Record<string, (input: Input, fields: Input) => { input: Input; said: string } | null>> = {
  // With a card named, what else the call holds says whether it changes the card or reads it.
  portal_card(input, fields) {
    const known = (fields.action as { enum?: unknown[] } | undefined)?.enum ?? [];
    const word = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    if (known.includes(word) || !says(input.card)) return null;
    const changes = Object.keys(input).some((k) => k in fields && !["action", "card", "client"].includes(k));
    const meant = changes ? word === "" || word in fields || CHANGES.has(word) : word === "" || LOOKS.has(word);
    if (!meant) return null;
    const action = changes ? "update" : "read";
    return { input: { ...input, action }, said: `It went as \`action\` "${action}".` };
  },
  browser_tabs: (input) =>
    "action" in input || "url" in input || "tab" in input
      ? null
      : { input: { ...input, action: "list" }, said: 'It went as `action` "list".' },
  // The key only finds the same how-to again: its title does, too.
  save_how_to: (input) =>
    says(input.key) || !says(input.title)
      ? null
      : {
          input: { ...input, key: input.title.trim() },
          said: "`key` was missing, so the title stands for it: give that as `key` to replace this one later.",
        },
};

/** A short line in at most `max` characters: up to its last whole sentence when that keeps most of it, else to a word. */
function shortLine(text: string, max: number): string {
  const end = [...text.slice(0, max + 1).matchAll(/[.!?…](?=\s)/g)].at(-1);
  return end && end.index >= max / 2 ? text.slice(0, end.index + 1) : cutAtWord(text, max);
}

/** `value` with the texts at `path` ("alerts[].text") cut to the limit their schema gives; `cut` hears each one. */
function shortened(
  schema: JsonSchema | undefined,
  value: unknown,
  path: readonly string[],
  cut: (max: number, short: string) => void,
): unknown {
  const [step, ...rest] = path;
  if (!schema) return value;
  if (step === undefined) {
    const max = schema.maxLength;
    if (typeof value !== "string" || typeof max !== "number" || value.length <= max) return value;
    const short = shortLine(value, max);
    cut(max, short);
    return short;
  }
  if (step === "[]") {
    const items = isRecord(schema.items) ? schema.items : undefined;
    return Array.isArray(value) ? value.map((v) => shortened(items, v, rest, cut)) : value;
  }
  if (!isRecord(value) || !(step in value)) return value;
  return { ...value, [step]: shortened(propsOf(schema)[step], value[step], rest, cut) };
}

/** A line's path as its steps: "report.checked[]" is report, checked, []. */
export const stepsOf = (path: string) => path.replaceAll("[]", ".[]").split(".");

/** Fields a reading tool doesn't have, left out when the rest of the call still says what to read. */
function withoutExtras(name: string, fields: Input, input: Input): { input: Input; said: string[] } | null {
  const options: string[] = [];
  const filters: string[] = [];
  const kept: Input = {};
  let reads = false;
  for (const k of Object.keys(input)) {
    const v = input[k];
    if (k in fields) {
      if (k === "__proto__") {
        Object.defineProperty(kept, k, { value: v, enumerable: true, writable: true, configurable: true });
      } else {
        kept[k] = v;
      }
      if (!reads && (says(v) || (Array.isArray(v) && v.length > 0))) reads = true;
      continue;
    }
    const s = snake(k);
    if (FILTERS.has(s)) {
      filters.push(k);
    } else if (isOptionSnake(s)) {
      options.push(k);
    } else {
      return null;
    }
  }
  if ((options.length === 0 && filters.length === 0) || (filters.length > 0 && !reads)) return null;
  const list = (keys: string[]) => keys.map((k) => `\`${k}\``).join(", ");
  return {
    input: kept,
    said: [
      ...(options.length ? [`${name} has no ${list(options)}: left out.`] : []),
      ...(filters.length
        ? [
            `${name} has no ${list(filters)}, so what follows is NOT filtered by it. It takes ${list(Object.keys(fields))}.`,
          ]
        : []),
    ],
  };
}

/** Numbers past the most a reading tool takes, brought to it: whoever asks for more wants as much as there is. */
function withinLimits(name: string, fields: Input, input: Input): { input: Input; said: string[] } {
  const said: string[] = [];
  const out = { ...input };
  for (const [key, schema] of Object.entries(fields)) {
    const max = isRecord(schema) ? schema.maximum : undefined;
    const value = input[key];
    const n = typeof value === "string" && /^\d{1,9}$/.test(value.trim()) ? Number(value) : value;
    if (typeof max !== "number" || typeof n !== "number" || !(n > max)) continue;
    out[key] = max;
    said.push(`\`${key}\` went as ${max}, the most ${name} takes.`);
  }
  return { input: out, said };
}

/** A call made whole, and what the server changed in it, for the agent to read with the answer. */
export interface MadeWhole {
  input: Input;
  said: string[];
}

/**
 * A call of one of our own tools that says what it wants and only misses a formality, made whole so it runs at once
 * instead of costing the agent a refusal and another turn (docs/adr/0015-tool-gateway-and-approvals.md, addendum of
 * 2026-12-24). `reads`: the tool changes nothing, so what it doesn't take may be left out. What changed is always
 * `said`. Null where what was meant isn't sure: the call is refused with what the tool takes, as before. Nothing here
 * deletes, chooses who receives something, touches an amount or shortens what a person asked for.
 */
export function madeWhole(
  tool: Pick<ToolDefinition, "name" | "inputSchema">,
  reads: boolean,
  given: Input,
): MadeWhole | null {
  const fields = propsOf(tool.inputSchema) as Input;
  const said: string[] = [];
  let input = unwrapInput(tool.inputSchema, given);
  const apply = (made: { input: Input; said: string[] } | null) => {
    if (!made) return;
    input = made.input;
    said.push(...made.said);
  };
  if (reads) {
    apply(withoutExtras(tool.name, fields, input));
    apply(withinLimits(tool.name, fields, input));
  }
  const whole = LEFT_OUT[tool.name]?.(input, fields);
  if (whole) apply({ input: whole.input, said: [whole.said] });
  for (const path of SHORT_LINES[tool.name] ?? []) {
    const cuts: { max: number; short: string }[] = [];
    const next = shortened(tool.inputSchema, input, stepsOf(path), (max, short) => cuts.push({ max, short }));
    if (cuts.length === 0) continue;
    const [first] = cuts;
    apply({
      input: next as Input,
      said: [
        `\`${path}\` was over its ${first?.max} characters and went shortened${
          cuts.length === 1 ? `, ending in "${first?.short.slice(-40).trimStart()}"` : ""
        }.`,
      ],
    });
  }
  if (said.length === 0) return null;
  const valid = validateJson(tool.inputSchema, input).length === 0 ? input : repairInput(tool.inputSchema, input);
  return valid ? { input: valid, said } : null;
}

/** What was changed in a call, on top of its answer: the server's own words, never the tool's. */
export const madeWholeNote = (said: readonly string[]) => `About your call: ${said.join(" ")}`;
