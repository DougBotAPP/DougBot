import { describeToolName as partsOf, singular } from "@dougbot/ui/tool-names";
import type { TFunction } from "i18next";
import type { CustomServer, CustomTool, ToolAccess, ToolDecision } from "../api/types";
import { humanize } from "./custom-tools";
import { appAmong, catalogLabel, toolKey } from "./tool-labels";

/**
 * The connector tool review: every tool
 * comes classified (the server's hints, the verb in its name, the judge for
 * names that don't say), grouped by subject. People see readable names in
 * their language; the technical name only on hover or when a search matches it.
 * Levels in plain words: Só consulta · Muda coisas · Pede sua aprovação · Desligada.
 */
/** A tool's level, as `@dougbot/ui`'s `ToolPixels` draws it (same union as its `ToolLevelKind`). */
export type ToolLevelKind = "read" | "write" | "approval" | "off";

export const REVIEW_LEVELS: ToolLevelKind[] = ["read", "write", "approval", "off"];
/** Sensitive tools (delete, send, pay…) may only ask or be off. */
export const SENSITIVE_LEVELS: ToolLevelKind[] = ["approval", "off"];

export interface ReviewTool {
  /** The technical name. */
  name: string;
  /** Readable, in the person's language. */
  label: string;
  description: string;
  subject: string;
  level: ToolDecision;
  /** Our suggestion (what "OK" and "Aceitar as sugestões" keep). */
  suggested: ToolAccess;
  /** Why (pending tools): `toolReview.reason.*`. */
  reason: string | null;
  sensitive: boolean;
  /** Waits in "Precisam da sua decisão". */
  pending: boolean;
  /** The label people had (approval cards); saved back as is. */
  savedLabel: string;
  /** The levels this tool can take, when fewer than the usual (email: reads only Consulta · Desligada). */
  levels?: ToolDecision[];
}

type TT = (key: string, options: { defaultValue: string } & Record<string, unknown>) => string;
const tt = (t: TFunction) => t as unknown as TT;

export { partsOf };

/** Verbs whose object reads in the plural ("Listar campanhas"). */
const MANY = new Set(["list", "search", "add", "assign", "export", "sync"]);

/** A word of a tool name in the person's language: [singular, plural, "of" form] (en: the "of" form is the word). */
function noun(t: TFunction, word: string): [string, string, string] | null {
  const lookup = (w: string) => tt(t)(`toolNames.noun.${w}`, { defaultValue: "" });
  const singularWord = singular(word);
  const raw = lookup(word) || (word !== singularWord && lookup(singularWord));
  if (typeof raw !== "string" || !raw) return null;
  const [s = word, p = s, of = s] = raw.split("|");
  return [s, p, of];
}

/**
 * A readable name: the catalog's words for the tools agents use most (the strings' `toolNames.label`), else the verb
 * in the person's language, then the words. When every word is known, they're ordered as the language wants
 * ("Ver orçamento da campanha" / "Get campaign budget"); otherwise the words stay as the server wrote them. An app
 * named among the words is where it happens, said as the language says it ("Publicar no Instagram", `toolNames.on`),
 * never one of its nouns ("Publicar instagram"). A name with no verb reads as words, without the app it starts with:
 * the app shows beside it.
 */
export function toolName(t: TFunction, parts: { verb: string | null; words: string[] }, name: string) {
  const worded = catalogLabel(t, name);
  if (worded) return worded;
  if (!parts.verb) return humanize(toolKey(name).key || name);
  const { app, words } = appAmong(parts.words);
  const action = actionWords(t, parts.verb, words);
  return app
    ? tt(t)("toolNames.on", { action, app, defaultValue: `${action} ${app}`, interpolation: { escapeValue: false } })
    : action;
}

/** The verb in the person's language and its words, ordered as the language wants once every word is known. */
function actionWords(t: TFunction, verbKey: string, ws: string[]) {
  const verb = tt(t)(`toolNames.verb.${verbKey}`, { defaultValue: humanize(verbKey) });
  if (ws.length === 0) return verb;
  const many = MANY.has(verbKey);
  const known = ws.map((w) => noun(t, w));
  const head = known[known.length - 1];
  if (known.every(Boolean) && head) {
    const order = t("toolNames.order");
    const headWord = many ? head[1] : head[0];
    const mods = known.slice(0, -1) as [string, string, string][];
    // pt-BR: the head first, then "do anúncio"…; en: modifiers before the head; ja, ko: those, then the verb.
    const phrase =
      order === "head-first"
        ? [headWord, ...mods.reverse().map((m) => m[2])].join(" ")
        : [...mods.map((m) => m[2]), headWord].join(" ");
    return order === "verb-last" ? `${phrase} ${verb}` : `${verb} ${phrase}`;
  }
  return `${verb} ${ws.join(" ")}`;
}

/** A subject's name: the word's plural in the person's language ("Campanhas"), else the word. */
export function subjectLabel(t: TFunction, subject: string) {
  if (subject === "other") return t("toolReview.otherSubject");
  const n = noun(t, subject);
  const text = n ? n[1] : humanize(subject);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const isAccess = (v: unknown): v is ToolAccess => v === "read" || v === "write" || v === "approval";

/** A custom server's tools, ready for the review. */
export function reviewToolsOf(t: TFunction, server: CustomServer): ReviewTool[] {
  return server.tools.map((tool) => reviewTool(t, tool));
}

export function reviewTool(t: TFunction, tool: CustomTool): ReviewTool {
  let inferred: ReturnType<typeof partsOf> | undefined;
  const fallback = () => (inferred ??= partsOf(tool.name));
  const suggested: ToolAccess = isAccess(tool.suggestedAccess)
    ? tool.suggestedAccess
    : tool.readOnlyHint === true
      ? "read"
      : "approval";
  const sensitive = tool.sensitive === true;
  let level: ToolDecision = tool.level ?? tool.access ?? suggested;
  if (sensitive && (level === "read" || level === "write")) level = "approval";
  return {
    name: tool.name,
    label: toolName(t, tool.nameParts ?? fallback(), tool.name),
    description: tool.description,
    subject: tool.subject ?? fallback().subject,
    level,
    suggested,
    reason: tool.suggestionReason ?? null,
    sensitive,
    pending: tool.pending === true,
    savedLabel: tool.label || humanize(tool.name),
  };
}

export type LevelCounts = Record<ToolLevelKind, number>;
export function countLevels(tools: { level: ToolDecision }[]): LevelCounts {
  const c: LevelCounts = { read: 0, write: 0, approval: 0, off: 0 };
  for (const x of tools) c[x.level]++;
  return c;
}

/** "12 consultam · 3 mudam · 1 pede aprovação · 2 desligadas". */
export function levelSummary(t: TFunction, c: LevelCounts) {
  return REVIEW_LEVELS.filter((l) => c[l] > 0)
    .map((l) => t(`toolReview.many.${l}`, { count: c[l] }))
    .join(" · ");
}

let subjectCompare: ((a: string, b: string) => number) | undefined;

/** Tools by subject, subjects by name. */
export function bySubject<T extends { subject: string }>(t: TFunction, tools: T[]) {
  const map = new Map<string, T[]>();
  for (const x of tools) {
    const group = map.get(x.subject);
    if (group) group.push(x);
    else map.set(x.subject, [x]);
  }
  if (!subjectCompare) subjectCompare = new Intl.Collator().compare;
  const compare = subjectCompare;
  return [...map.entries()]
    .map(([subject, list]) => ({ subject, label: subjectLabel(t, subject), tools: list }))
    .sort((a, b) => (a.subject === "other" ? 1 : b.subject === "other" ? -1 : compare(a.label, b.label)));
}

const NON_ASCII = /[\u0080-\uffff]/;
const DIACRITICS = /[\u0300-\u036f]/g;

export const norm = (s: string) => {
  const lower = s.toLowerCase();
  return NON_ASCII.test(lower) ? lower.normalize("NFD").replace(DIACRITICS, "") : lower;
};

const MATCH_OK = Object.freeze({ ok: true, tech: false });
const MATCH_TECH = Object.freeze({ ok: true, tech: true });
const MATCH_NONE = Object.freeze({ ok: false, tech: false });

let lastQueryRaw: string | undefined;
let lastQueryNorm = "";
let lastQueryTech = "";

/** Search: the readable name, else the technical name (then shown under it). */
export function matchTool(tool: { label: string; name: string }, query: string): { ok: boolean; tech: boolean } {
  if (query !== lastQueryRaw) {
    lastQueryRaw = query;
    lastQueryNorm = norm(query.trim());
    lastQueryTech = lastQueryNorm ? lastQueryNorm.replace(/\s+/g, "_") : "";
  }
  if (!lastQueryNorm) return MATCH_OK;
  if (norm(tool.label).includes(lastQueryNorm)) return MATCH_OK;
  if (tool.name.toLowerCase().includes(lastQueryTech)) return MATCH_TECH;
  return MATCH_NONE;
}

/** The `PUT …/tools` body: each tool's level; pending ones the person didn't decide stay pending. */
export function reviewDecisions(tools: ReviewTool[], levels: Record<string, ToolDecision>, decided: Set<string>) {
  return tools.map((x) => ({
    name: x.name,
    access: Object.hasOwn(levels, x.name) ? (levels[x.name] ?? x.level) : x.level,
    label: x.savedLabel,
    confirmed: !x.pending || decided.has(x.name),
  }));
}
