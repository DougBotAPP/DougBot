/**
 * Shared Composer slash-command catalog, search ranking, command parser, and inline skill trigger
 * (`/` commands + `$<skill>` / `/skill:<slug>`), shared across web, mobile, and `@dougbot/ui`.
 *
 * Parity with T3 Code's slash commands (`compact`, `autocompact`, `context`, `skill`, `reload-skills`,
 * `fast`, `mcp`, `watch`, `model`, `effort`, `clear`, `side`/`btw`, `usage`, `cost`, `goal`, `bug`).
 */

export type SlashCommandCategory = "context" | "ai" | "tools" | "session" | "work";

export type SlashCommandId =
  | "new"
  | "compact"
  | "autocompact"
  | "context"
  | "skill"
  | "reload-skills"
  | "fast"
  | "mcp"
  | "watch"
  | "model"
  | "effort"
  | "clear"
  | "side"
  | "usage"
  | "cost"
  | "goal"
  | "bug";

export interface SlashCommandMeta {
  id: SlashCommandId;
  command: string;
  aliases?: readonly string[];
  argsHint?: string;
  category: SlashCommandCategory;
  keywords?: readonly string[];
}

export const COMPOSER_SLASH_COMMANDS: readonly SlashCommandMeta[] = [
  {
    id: "new",
    command: "/new",
    aliases: ["/nova"],
    argsHint: "[message]",
    category: "session",
    keywords: ["nova", "nova sessao", "zerar", "zerada", "fresh", "reset", "clean"],
  },
  {
    id: "compact",
    command: "/compact",
    argsHint: "[instructions]",
    category: "context",
    keywords: ["compactar", "resumir", "summarize", "context"],
  },
  {
    id: "autocompact",
    command: "/autocompact",
    argsHint: "[on|off]",
    category: "context",
    keywords: ["auto", "compactacao", "automatico", "limit"],
  },
  {
    id: "context",
    command: "/context",
    category: "context",
    keywords: ["janela", "window", "tokens", "sessao", "contexto"],
  },
  {
    id: "skill",
    command: "/skill",
    argsHint: "<slug>",
    category: "tools",
    keywords: ["habilidade", "skills", "load"],
  },
  {
    id: "reload-skills",
    command: "/reload-skills",
    aliases: ["/reload-plugins"],
    category: "tools",
    keywords: ["recarregar", "atualizar", "plugins", "skills"],
  },
  {
    id: "fast",
    command: "/fast",
    argsHint: "[on|off]",
    category: "ai",
    keywords: ["rapido", "velocidade", "speed"],
  },
  {
    id: "model",
    command: "/model",
    argsHint: "[name]",
    category: "ai",
    keywords: ["modelo", "ia", "ai", "trocar"],
  },
  {
    id: "effort",
    command: "/effort",
    argsHint: "[low|medium|high|max|auto]",
    category: "ai",
    keywords: ["esforco", "thinking", "raciocinio"],
  },
  {
    id: "mcp",
    command: "/mcp",
    argsHint: "[filter]",
    category: "tools",
    keywords: ["conectores", "connectors", "servers", "ferramentas"],
  },
  {
    id: "watch",
    command: "/watch",
    argsHint: "[ronda | what]",
    category: "work",
    keywords: ["monitorar", "observar", "ronda", "rotina", "vigiar"],
  },
  {
    id: "clear",
    command: "/clear",
    category: "session",
    keywords: ["limpar", "reset", "fresh", "nova sessao"],
  },
  {
    id: "side",
    command: "/side",
    aliases: ["/btw"],
    argsHint: "<question>",
    category: "session",
    keywords: ["thread", "paralelo", "aside", "btw"],
  },
  {
    id: "usage",
    command: "/usage",
    aliases: ["/usage-limits"],
    category: "context",
    keywords: ["uso", "limites", "plano", "quota", "limits"],
  },
  {
    id: "cost",
    command: "/cost",
    category: "context",
    keywords: ["custo", "gasto", "tokens", "preco", "usd"],
  },
  {
    id: "goal",
    command: "/goal",
    argsHint: "[objective]",
    category: "work",
    keywords: ["objetivo", "meta", "missao"],
  },
  {
    id: "bug",
    command: "/bug",
    aliases: ["/feedback"],
    category: "session",
    keywords: ["problema", "erro", "feedback", "report"],
  },
];

const stripSlash = (s: string) => (s.charCodeAt(0) === 47 ? s.slice(1) : s).toLowerCase();

export interface SearchableCommand {
  key: string;
  label: string;
  aliases?: readonly string[];
  keywords?: readonly string[];
  description?: unknown;
}

function scoreCommand(c: SearchableCommand, q: string): number {
  const primary = stripSlash(c.label);
  if (primary === q) return 1000;
  const aliases = c.aliases;
  let aliasHit = 0;
  if (aliases !== undefined) {
    for (let j = 0; j < aliases.length; j++) {
      const norm = stripSlash(aliases[j] as string);
      if (norm === q) return 950;
      if (aliasHit < 800 && norm.startsWith(q)) aliasHit = 800;
      else if (aliasHit < 600 && norm.includes(q)) aliasHit = 600;
    }
  }
  if (primary.startsWith(q)) return 850;
  if (aliasHit === 800) return 800;
  if (primary.includes(q)) return 650;
  if (aliasHit === 600) return 600;
  const keywords = c.keywords;
  if (keywords !== undefined) {
    let kwSub = false;
    for (let j = 0; j < keywords.length; j++) {
      const kw = (keywords[j] as string).toLowerCase();
      if (kw.startsWith(q)) return 450;
      if (!kwSub && kw.includes(q)) kwSub = true;
    }
    if (kwSub) return 350;
  }
  const desc = c.description;
  if (typeof desc === "string" && desc.toLowerCase().includes(q)) return 200;
  return 0;
}

/** Scores and filters slash commands (exact > exact alias > prefix > alias prefix > substring > keywords/description). */
export function rankSlashCommands<T extends SearchableCommand>(commands: readonly T[], rawQuery: string): T[] {
  const q = stripSlash(rawQuery.trim());
  if (!q) return [...commands];
  const scored: { item: T; score: number; index: number }[] = [];
  for (let i = 0; i < commands.length; i++) {
    const c = commands[i];
    if (!c) continue;
    const score = scoreCommand(c, q);
    if (score > 0) scored.push({ item: c, score, index: i });
  }
  if (scored.length > 1) scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((s) => s.item);
}

const ALIAS_TO_ID: Record<string, SlashCommandId> = {
  compact: "compact",
  autocompact: "autocompact",
  context: "context",
  skill: "skill",
  "reload-skills": "reload-skills",
  "reload-plugins": "reload-skills",
  fast: "fast",
  mcp: "mcp",
  watch: "watch",
  model: "model",
  effort: "effort",
  clear: "clear",
  new: "new",
  nova: "new",
  side: "side",
  btw: "side",
  usage: "usage",
  "usage-limits": "usage",
  cost: "cost",
  goal: "goal",
  bug: "bug",
  feedback: "bug",
};

export interface ParsedChatCommand {
  command: SlashCommandId;
  arg: string;
  raw: string;
  skillSlug?: string;
}

/**
 * Parses new Composer slash commands (including aliases and `/skill:<slug> [rest]`).
 * Returns `null` for unknown commands or existing mission/built-in commands handled elsewhere.
 */
export function parseChatCommand(text: string): ParsedChatCommand | null {
  const trimmed = text.trim();
  const colonMatch = /^\/skill:([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?:\s+(.*))?$/is.exec(trimmed);
  if (colonMatch) {
    return {
      command: "skill",
      skillSlug: (colonMatch[1] ?? "").toLowerCase(),
      arg: (colonMatch[2] ?? "").trim(),
      raw: colonMatch[1] ? `skill:${colonMatch[1]}` : "skill",
    };
  }
  const match = /^\/([a-z][a-z-]*)(?:\s+(.*))?$/is.exec(trimmed);
  if (!match) return null;
  const rawName = (match[1] ?? "").toLowerCase();
  const id = ALIAS_TO_ID[rawName];
  if (!id) return null;
  return {
    command: id,
    arg: (match[2] ?? "").trim(),
    raw: rawName,
  };
}

const CURRENCY_QUERY_RE = /^\d+(?:[.,_]\d+)*(?:[kmb])?(?:[-–]\d+(?:[.,_]\d+)*(?:[kmb])?)?(?:\/[a-zA-Z]{1,16})?$/i;

/** Currency/quantity guard matching T3 Code: `$50`, `$10k`, `$9.99`, `$5-10`, `$20/month` never trigger `$` skill autocomplete. */
export function isCurrencyAmountQuery(query: string): boolean {
  const q = query.trim();
  if (!q) return false;
  const first = q.charCodeAt(0);
  if (first >= 48 && first <= 57) return true;
  return CURRENCY_QUERY_RE.test(q);
}

export interface SkillTriggerMatch {
  mode: "dollar" | "slash";
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active skill autocomplete trigger at `caret`:
 * - `/skill:<query>` at the start of the composer
 * - `$<query>` at the start or after whitespace / opening punctuation, ignoring currency amounts
 */
export function detectSkillTrigger(text: string, caret: number): SkillTriggerMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const slashMatch = /^\/skill:([a-zA-Z0-9_-]*)$/.exec(before);
  if (slashMatch) {
    return { mode: "slash", start: 0, end: safeCaret, query: slashMatch[1] ?? "" };
  }
  const dollarMatch = /(?:^|[\s([{"'“‘])\$([^\s]*)$/.exec(before);
  if (!dollarMatch) return null;
  const query = dollarMatch[1] ?? "";
  if (isCurrencyAmountQuery(query)) return null;
  const dollarIndex = before.lastIndexOf("$");
  if (dollarIndex < 0) return null;
  return { mode: "dollar", start: dollarIndex, end: safeCaret, query };
}
