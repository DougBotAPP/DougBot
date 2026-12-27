import type { PromptSkillEntry } from "../context/skill-rules";
import { LOCAL_SCRIPTS_KNOWLEDGE } from "./local-scripts";
import { MEDIA_DIRECTION_KNOWLEDGE } from "./media-direction";
import { TRADE_KNOWLEDGE } from "./trades";
import type { DefaultKnowledge } from "./types";
import { VIDEO_FRAME_CRAFT_KNOWLEDGE } from "./video-frame-craft";
import { WEB_SCRAPING_KNOWLEDGE } from "./web-scraping";

/**
 * Built-in knowledge (docs/adr/doug-0162-default-agent-knowledge.md): guides that live in code, never in a
 * workspace's skills, offered to every agent that may load skills. Named only in `load_skill`'s description, listed
 * under "# Available skills" only when the conversation calls for one, and given to a Claude Code session as a skill
 * folder. A workspace skill of the same slug always takes its place.
 */

export { LOCAL_SCRIPTS_KNOWLEDGE, matchesLocalScripts } from "./local-scripts";
export { MEDIA_DIRECTION_KNOWLEDGE, matchesMediaDirection } from "./media-direction";
export { TRADE_KNOWLEDGE } from "./trades";
export type { DefaultKnowledge } from "./types";
export { matchesVideoFrameCraft, VIDEO_FRAME_CRAFT_KNOWLEDGE } from "./video-frame-craft";
export { matchesWebScraping, WEB_SCRAPING_KNOWLEDGE } from "./web-scraping";

/** How long the built-in names inside `load_skill`'s description may be: that description goes into every run. */
export const DEFAULT_KNOWLEDGE_HINT_MAX_CHARS = 160;
/** How long one guide may be. */
export const DEFAULT_KNOWLEDGE_BODY_MAX = 64 * 1024;

export const DEFAULT_KNOWLEDGE: readonly DefaultKnowledge[] = [
  WEB_SCRAPING_KNOWLEDGE,
  LOCAL_SCRIPTS_KNOWLEDGE,
  MEDIA_DIRECTION_KNOWLEDGE,
  VIDEO_FRAME_CRAFT_KNOWLEDGE,
  ...TRADE_KNOWLEDGE,
];

/** Same word-normalization rule as `skill-name.ts`, inlined here so built-in knowledge pulls no DB imports. */
const skillWords = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[/\\]*skill\.md$/, "")
    .replace(/\.md$/, "")
    .replace(/^.*[:/\\]/s, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

const BY_SLUG = new Map<string, DefaultKnowledge>();
for (const k of DEFAULT_KNOWLEDGE) {
  BY_SLUG.set(k.slug, k);
  BY_SLUG.set(skillWords(k.slug), k);
}

export function defaultKnowledgeBySlug(name: string): DefaultKnowledge | null {
  return BY_SLUG.get(name) ?? BY_SLUG.get(skillWords(name)) ?? null;
}

const DEFAULT_KNOWLEDGE_HINT = (() => {
  let out = "";
  // A trade is listed where its workspace stands (doug-0167): naming it to every agent would weigh on every run.
  for (const k of DEFAULT_KNOWLEDGE) {
    if (k.standing) continue;
    const next = out ? `${out}, ${k.hint}` : k.hint;
    if (next.length > DEFAULT_KNOWLEDGE_HINT_MAX_CHARS) break;
    out = next;
  }
  return out;
})();

/** The built-in names for `load_skill`'s description, whole entries only, within `DEFAULT_KNOWLEDGE_HINT_MAX_CHARS`. */
export function defaultKnowledgeHint(): string {
  return DEFAULT_KNOWLEDGE_HINT;
}

/**
 * The built-in knowledge a conversation's words call for, and the trades its standing words (the workspace's context,
 * the agent's role) name (doug-0167).
 */
export function matchingDefaultKnowledge(text: string, standing = ""): DefaultKnowledge[] {
  const said = text.trim() !== "";
  const stands = standing.trim() !== "";
  if (!said && !stands) return [];
  return DEFAULT_KNOWLEDGE.filter((k) => (said && k.matches(text)) || (stands && k.standing && k.matches(standing)));
}

const lowered = (names: Iterable<string>) => new Set([...names].map((n) => n.trim().toLowerCase()));

/** The skills to list, with the built-in knowledge the words call for after them, unless a skill has its slug. */
export function withMatchingDefaultKnowledge<T extends PromptSkillEntry>(
  skills: readonly T[],
  contextText: string,
  standing = "",
): PromptSkillEntry[] {
  const taken = lowered(skills.map((s) => s.name));
  const extra = matchingDefaultKnowledge(contextText, standing)
    .filter((k) => !taken.has(k.slug))
    .map((k) => ({ name: k.slug, description: k.description }));
  return [...skills, ...extra];
}

/**
 * The built-in knowledge as skill folders for a Claude Code session, except the slugs a workspace skill holds. A trade
 * comes only where the session's standing words name it, never a message's: the folders are read as the CLI starts, so
 * a set that followed each message would restart the process and end the agent's commands in the background. What a
 * message's words call for is named in its turn, to load with `load_skill` (`defaultKnowledgeTurnHint`).
 */
export function defaultKnowledgeCliSkills(
  existingSlugs: ReadonlySet<string>,
  standing = "",
): { slug: string; description: string; body: string }[] {
  const taken = lowered(existingSlugs);
  return DEFAULT_KNOWLEDGE.filter((k) => !taken.has(k.slug) && (!k.standing || k.matches(standing))).map((k) => ({
    slug: k.slug,
    description: k.description,
    body: k.body,
  }));
}

/**
 * A run's standing words read back from its system text, for a CLI session that has only that: the organization's
 * "# About" section and the agent's "You are …" line (`buildRunContext` writes both).
 */
export function standingWordsOf(system: string): string {
  const about = /^# About the (?:organization|person)\n([\s\S]*?)(?=\n# |$)/m.exec(system)?.[1] ?? "";
  const you = /^You are [^\n]*/m.exec(system)?.[0] ?? "";
  return [about, you].filter(Boolean).join("\n");
}

/** Avoid a second model round trip for one short, self-contained product guide on a fresh question.
 * A standing match alone never puts a guide into every conversation. Workspace skills stay behind load_skill. */
export function defaultKnowledgeTurnHint(entries: readonly DefaultKnowledge[], firstQuestion?: string): string {
  if (entries.length === 0) return "";
  const guide = entries.length === 1 ? entries[0] : undefined;
  if (
    firstQuestion &&
    guide &&
    DEFAULT_KNOWLEDGE.includes(guide) &&
    !guide.files &&
    guide.body.length <= 5_000 &&
    guide.matches(firstQuestion)
  )
    return `# Built-in knowledge\nAlready loaded for this question: ${guide.slug}.\n\n${guide.body}`;
  return `# Built-in knowledge\nRelevant default knowledge for this task: load ${entries.map((e) => `\`${e.slug}\``).join(", ")} with \`load_skill\` before acting. Skip it for a question or a sum this conversation already answers.`;
}
