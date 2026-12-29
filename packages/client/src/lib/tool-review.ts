import { groupBy } from "@dougbot/ui/groups";
import { describeToolName as partsOf, singular } from "@dougbot/ui/tool-names";
import type { TFunction } from "i18next";
import type { ConnectorDef, CustomServer, CustomTool, ToolAccess, ToolDecision } from "../api/types";
import { catalogToolClass } from "./access-levels";
import { defaultAccess, humanize } from "./custom-tools";
import { norm } from "./search-fold";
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

function suggestion(tool: CustomTool) {
  return isAccess(tool.suggestedAccess) ? tool.suggestedAccess : defaultAccess(tool);
}

/** A count needs the level alone, without translating every tool and subject. */
export function reviewLevel(tool: CustomTool): ToolDecision {
  const level = tool.level ?? tool.access ?? suggestion(tool);
  return tool.sensitive && level !== "off" ? "approval" : level;
}

/** A custom server's tools, ready for the review. */
export function reviewToolsOf(t: TFunction, server: CustomServer): ReviewTool[] {
  return server.tools.map((tool) => reviewTool(t, tool));
}

export function reviewTool(t: TFunction, tool: CustomTool): ReviewTool {
  let inferred: ReturnType<typeof partsOf> | undefined;
  const fallback = () => (inferred ??= partsOf(tool.name));
  return {
    name: tool.name,
    label: toolName(t, tool.nameParts ?? fallback(), tool.name),
    description: tool.description,
    subject: tool.subject ?? fallback().subject,
    level: reviewLevel(tool),
    suggested: tool.sensitive ? "approval" : suggestion(tool),
    reason: tool.suggestionReason ?? null,
    sensitive: tool.sensitive === true,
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

/** Tools by subject, subjects by name. */
export function bySubject<T extends { subject: string }>(t: TFunction, tools: T[]) {
  return [...groupBy(tools, (x) => x.subject)]
    .map(([subject, list]) => ({ subject, label: subjectLabel(t, subject), tools: list }))
    .sort((a, b) => (a.subject === "other" ? 1 : b.subject === "other" ? -1 : a.label.localeCompare(b.label)));
}

/** A search first checks the readable name, and shows the technical name only if that matched instead. */
function toolMatcher(query: string) {
  const q = norm(query.trim());
  const technical = q.replace(/\s+/g, "_");
  return (tool: { label: string; name: string }) => {
    if (!q || norm(tool.label).includes(q)) return { ok: true, tech: false };
    const tech = tool.name.toLowerCase().includes(technical);
    return { ok: tech, tech };
  };
}

export const matchTool = (tool: { label: string; name: string }, query: string) => toolMatcher(query)(tool);

/** A catalog connector's tools, read-only, classified by our scopes (the web's catalog review). */
export function catalogReviewTools(t: TFunction, def: ConnectorDef): ReviewTool[] {
  return def.tools.map((tool) => {
    const parts = partsOf(tool.name, def.id);
    const level = catalogToolClass(tool);
    return {
      name: tool.name,
      label: toolName(t, parts, tool.name),
      description: "",
      subject: parts.subject,
      level,
      suggested: level,
      reason: null,
      sensitive: tool.sensitive,
      pending: false,
      savedLabel: humanize(tool.name),
    };
  });
}

/** The person's choices so far (saved on Continuar): each tool's level, and the waiting ones they decided. */
export interface ReviewState {
  levels: Record<string, ToolDecision>;
  decided: Set<string>;
}

export const emptyReview = (): ReviewState => ({ levels: {}, decided: new Set() });

/** A tool's level: the person's choice, else the server's (its decision or our suggestion). */
export const chosenLevel = (state: ReviewState, tool: ReviewTool): ToolDecision => effectiveLevel(state.levels, tool);

/** Still in "Precisam da sua decisão": the name couldn't decide it and the person hasn't yet. */
export const isWaiting = (state: ReviewState, tool: ReviewTool) => tool.pending && !state.decided.has(tool.name);

/** The levels a tool can take (sensitive ones only ask or are off). */
export const choicesOf = (tool: ReviewTool): ToolDecision[] =>
  tool.levels ?? (tool.sensitive ? SENSITIVE_LEVELS : REVIEW_LEVELS);

/** Picking a level; on a waiting tool it is also the decision (it leaves the group). */
export function choose(state: ReviewState, tool: ReviewTool, level: ToolDecision): ReviewState {
  return {
    levels: { ...state.levels, [tool.name]: level },
    decided: tool.pending ? new Set([...state.decided, tool.name]) : state.decided,
  };
}

/** "OK" on a waiting tool: keeps the level it shows. */
export const confirm = (state: ReviewState, tool: ReviewTool): ReviewState =>
  choose(state, tool, chosenLevel(state, tool));

/** "Aceitar as sugestões": every waiting tool keeps its suggestion. */
export function acceptAll(state: ReviewState, tools: ReviewTool[]): ReviewState {
  const decided = new Set(state.decided);
  for (const tool of tools) if (tool.pending) decided.add(tool.name);
  return { levels: state.levels, decided };
}

/** "Rever as sugestões": the decided ones wait again (their levels stay). */
export const reviewAgain = (state: ReviewState): ReviewState => ({ levels: state.levels, decided: new Set() });

function hitsOf(tools: ReviewTool[], match: ReturnType<typeof toolMatcher>) {
  const hits = [];
  for (const tool of tools) {
    const { ok, tech } = match(tool);
    if (ok) hits.push({ tool, tech });
  }
  return hits;
}

export function subjectsOf(t: TFunction, tools: ReviewTool[], query: string) {
  const match = toolMatcher(query);
  return bySubject(t, tools)
    .map((group) => ({ ...group, hits: hitsOf(group.tools, match) }))
    .filter((g) => g.hits.length > 0);
}

/** Search changes the visible hits, never which tools count or are accepted together. */
export function reviewGroups(state: ReviewState | undefined, tools: ReviewTool[], query: string) {
  const pending: ReviewTool[] = [];
  const settled: ReviewTool[] = [];
  let reviewable = 0;
  for (const tool of tools) {
    if (tool.pending) reviewable++;
    if (state && isWaiting(state, tool)) pending.push(tool);
    else settled.push(tool);
  }
  return { pending, settled, reviewable, hits: hitsOf(pending, toolMatcher(query)) };
}

/** The list can refresh while a review is open. An inherited property or an obsolete choice is no decision. */
export function effectiveLevel(levels: Record<string, ToolDecision>, tool: ReviewTool): ToolDecision {
  const choice = Object.hasOwn(levels, tool.name) ? levels[tool.name] : undefined;
  return choice && choicesOf(tool).includes(choice) ? choice : tool.level;
}

/** The `PUT …/tools` body: each tool's level; pending ones the person didn't decide stay pending. */
export function reviewDecisions(tools: ReviewTool[], levels: Record<string, ToolDecision>, decided: Set<string>) {
  return tools.map((x) => ({
    name: x.name,
    access: effectiveLevel(levels, x),
    label: x.savedLabel,
    confirmed: !x.pending || decided.has(x.name),
  }));
}
