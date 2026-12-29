import { withoutQuotes } from "@dougbot/ui/quote";

/**
 * Explicit composer skill mentions (`/skill:<slug>` and `$<slug>`, docs/adr/doug-0172-composer-slash-commands.md).
 *
 * Parity with T3 Code's `skillMentions` + inline `$` trigger: ignores fenced/inline code spans, quotes and
 * numeric/currency dollar expressions (`$50`, `$10k`, `R$100`, `$5-10`, `$20/month`), and instructs the agent
 * to load matched skills via `load_skill` without ever inlining raw or protected skill bodies (`doug-0063`).
 */

const SLUG_CHARS = "[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}";
const DOLLAR_SKILL = /(?:^|[\s([{"'“‘])\$([a-zA-Z][a-zA-Z0-9_-]{0,63})(?=$|[\s.,;:!?\])}"”’])/g;
const SLASH_SKILL = new RegExp(`(?:^|[\\s([{"'“‘])/skill:(${SLUG_CHARS})(?=$|[\\s.,;:!?\\])}"”’])`, "g");

const CURRENCY_TOKEN_RE = /^\d+(?:[.,_]\d+)*(?:[kmb])?(?:[-–]\d+(?:[.,_]\d+)*(?:[kmb])?)?(?:\/[a-zA-Z]{1,16})?$/i;

/** Returns true for tokens right after `$` that represent prices or quantities (`$50`, `$10k`, `$9.99`, `$5-10`). */
export function isCurrencyAmountToken(rawAfterDollar: string): boolean {
  const token = rawAfterDollar.trim();
  if (!token) return false;
  if (/^\d/.test(token)) return true;
  return CURRENCY_TOKEN_RE.test(token);
}

/** Masks fenced code blocks and inline code spans while preserving string length for surrounding boundaries. */
function stripCodeSegments(text: string): string {
  if (!text.includes("`") && !text.includes("~~~")) return text;
  const withoutFences = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (m) => " ".repeat(m.length));
  return withoutFences.replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
}

/** Extracts unique lowercased skill slugs invoked via `/skill:<slug>` or `$<slug>` outside code blocks. */
export function extractSkillMentions(text: string): string[] {
  if (!text || (!text.includes("$") && !text.includes("/skill:"))) return [];
  const clean = stripCodeSegments(withoutQuotes(text));
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const slug = raw?.trim().toLowerCase();
    if (!slug || isCurrencyAmountToken(slug) || seen.has(slug)) return;
    seen.add(slug);
    found.push(slug);
  };

  if (clean.includes("/skill:")) {
    for (const match of clean.matchAll(SLASH_SKILL)) add(match[1]);
  }
  if (clean.includes("$")) {
    for (const match of clean.matchAll(DOLLAR_SKILL)) add(match[1]);
  }

  return found;
}

export interface RequestedSkillRef {
  slug: string;
  description?: string;
}

/** Resolves extracted mentions against the agent's available skills and built-in knowledge (without leaking hidden bodies). */
export function resolveRequestedSkills(
  text: string,
  available: readonly { slug?: string; name?: string; description?: string }[],
  defaultKnowledge: readonly { slug: string; description: string }[] = [],
): RequestedSkillRef[] {
  const slugs = extractSkillMentions(text);
  if (slugs.length === 0) return [];
  const bySlug = new Map<string, RequestedSkillRef>();
  for (const s of available) {
    const slug = (s.slug ?? s.name ?? "").trim().toLowerCase();
    if (!slug || bySlug.has(slug)) continue;
    bySlug.set(slug, { slug, ...(s.description ? { description: s.description } : {}) });
  }
  for (const k of defaultKnowledge) {
    const slug = k.slug.trim().toLowerCase();
    if (!slug || bySlug.has(slug)) continue;
    bySlug.set(slug, { slug, description: k.description });
  }
  const matched: RequestedSkillRef[] = [];
  for (const slug of slugs) {
    const hit = bySlug.get(slug);
    if (hit) matched.push(hit);
  }
  return matched;
}

/** Turn-level directive asking the agent to call `load_skill` for explicitly requested skills. */
export function requestedSkillsBlock(matched: readonly RequestedSkillRef[]): string {
  if (matched.length === 0) return "";
  const lines = matched.map((m) =>
    m.description ? `- \`${m.slug}\`: ${m.description.replace(/\s+/g, " ").trim().slice(0, 160)}` : `- \`${m.slug}\``,
  );
  return [
    "# Requested skills",
    "The person explicitly invoked these skills in this message. Call `load_skill` for each before acting or answering:",
    ...lines,
  ].join("\n");
}

/** Words too general to identify a task by themselves in a skill name (`use em toda proposta`). */
const SKILL_MATCH_STOPWORDS = new Set([
  "about",
  "always",
  "and",
  "any",
  "are",
  "because",
  "been",
  "before",
  "but",
  "can",
  "com",
  "como",
  "criar",
  "cria",
  "das",
  "de",
  "del",
  "depois",
  "desde",
  "do",
  "dos",
  "em",
  "entre",
  "era",
  "essa",
  "esse",
  "esta",
  "este",
  "faca",
  "faz",
  "fazer",
  "for",
  "from",
  "has",
  "have",
  "into",
  "ja",
  "mais",
  "mas",
  "muito",
  "na",
  "nas",
  "nem",
  "no",
  "nos",
  "not",
  "o",
  "os",
  "para",
  "pela",
  "pelo",
  "por",
  "pra",
  "que",
  "quem",
  "sao",
  "se",
  "sem",
  "sempre",
  "ser",
  "seu",
  "seus",
  "so",
  "sobre",
  "sua",
  "suas",
  "tambem",
  "tem",
  "the",
  "toda",
  "todas",
  "todo",
  "todos",
  "uma",
  "umas",
  "um",
  "uns",
  "usa",
  "usar",
  "use",
  "using",
  "vai",
  "voce",
  "when",
  "with",
  "your",
]);

const normalizedWords = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .match(/[a-z0-9]+/g) ?? [];

/** Light plural fold so "vendas" matches "venda" and "padarias" matches "padaria". */
const foldSkillWord = (word: string) =>
  word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;

const skillNameWords = (name: string) => {
  const words = normalizedWords(name).filter((w) => w.length >= 4 && !SKILL_MATCH_STOPWORDS.has(w));
  return [...new Set(words.map(foldSkillWord))];
};

/**
 * Enabled workspace skills whose name/slug matches the request without an explicit `/skill:` or `$slug` mention.
 * A name phrase matches whole, a two-word name matches either distinctive word, and a longer name needs at least
 * half its words (all plural-folded, stopwords ignored). These are only a prompt reminder to load the skill with
 * `load_skill`; the system skills block and the cache prefix stay identical.
 */
export function matchingWorkspaceSkills<T extends { name: string; description?: string }>(
  skills: readonly T[],
  text: string,
  limit = 3,
): T[] {
  const spoken = normalizedWords(text);
  if (spoken.length === 0) return [];
  const spokenSet = new Set(spoken.map(foldSkillWord));
  const spokenPhrase = ` ${spoken.map(foldSkillWord).join(" ")} `;
  const scored: { skill: T; score: number; order: number }[] = [];
  skills.forEach((skill, order) => {
    const words = skillNameWords(skill.name);
    if (words.length === 0) return;
    const phrase = ` ${words.join(" ")} `;
    const phraseHit = words.length > 1 && spokenPhrase.includes(phrase);
    const hits = words.filter((w) => spokenSet.has(w)).length;
    const ratio = hits / words.length;
    const strong = phraseHit || (words.length === 1 && hits === 1) || hits >= 2 || (hits === 1 && ratio >= 0.5);
    if (!strong) return;
    scored.push({ skill, score: (phraseHit ? 10 : 0) + hits + ratio, order });
  });
  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, Math.max(1, limit))
    .map((s) => s.skill);
}

/** Turn-time reminder for workspace skills matched by the request's words, before the model decides what to load. */
export function matchedWorkspaceSkillsBlock(matched: readonly RequestedSkillRef[]): string {
  if (matched.length === 0) return "";
  const lines = matched.map((m) =>
    m.description ? `- \`${m.slug}\`: ${m.description.replace(/\s+/g, " ").trim().slice(0, 160)}` : `- \`${m.slug}\``,
  );
  return [
    "# Skill match",
    "Enabled skills match this request. Call `load_skill` for the best match before acting and follow its format, order and required steps:",
    ...lines,
  ].join("\n");
}
