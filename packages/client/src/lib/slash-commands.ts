import { skillQuery, stripSlash } from "@dougbot/tokens/composer";

export { isCurrencyAmountQuery, rankSlashCommands, type SearchableCommand } from "@dougbot/tokens/composer";

export type SlashCommandCategory = "context" | "ai" | "tools" | "session" | "work";

export interface SlashCommandMeta {
  id: SlashCommandId;
  command: string;
  aliases?: readonly string[];
  argsHint?: string;
  category: SlashCommandCategory;
  keywords?: readonly string[];
}

const entries = [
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
] as const;

type Entry = (typeof entries)[number];
export type SlashCommandId = Entry["id"];
type Alias = Extract<Entry, { aliases: unknown }>["aliases"][number];
export type ChatCommandName = SlashCommandId | (Alias extends `/${infer Name}` ? Name : never);
export const COMPOSER_SLASH_COMMANDS: readonly SlashCommandMeta[] = entries;

const commandIds = new Map<string, SlashCommandId>();
for (const { id, command, aliases = [] } of COMPOSER_SLASH_COMMANDS) {
  for (const name of [command, ...aliases]) commandIds.set(stripSlash(name), id);
}

export const chatCommandNames = [...commandIds.keys()] as ChatCommandName[];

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
  const id = commandIds.get(rawName);
  if (!id) return null;
  return {
    command: id,
    arg: (match[2] ?? "").trim(),
    raw: rawName,
  };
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
  const dollar = skillQuery(text, safeCaret);
  return dollar ? { mode: "dollar", ...dollar, end: safeCaret } : null;
}
