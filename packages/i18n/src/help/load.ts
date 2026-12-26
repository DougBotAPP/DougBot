/**
 * Lightweight help-page metadata, inline parser, and per-locale dynamic loaders. Clients import from
 * `@dougbot/i18n/help/load` so each docs view downloads only its active language instead of all 14 locales.
 */
import { type LegalInline, legalInline } from "../legal/inline";
import { type AppLocale, appLocale } from "../locale";
import type { HelpBlock, HelpDocument, HelpSection } from "./types";

export type { HelpBlock, HelpDocument, HelpSection };

/** Each page and the edition it speaks to (tests hold a Cloud page to the Cloud's words). */
export const HELP_PAGES = {
  "install-on-a-server": "selfhost",
  "run-on-your-computer": "selfhost",
  "workspace-computer": "cloud",
  import: "both",
  wiki: "both",
  conversations: "both",
  memory: "both",
  approvals: "both",
  "who-answers": "both",
  jev: "selfhost",
  "apps-de-ia": "both",
  "integration-apps": "both",
  computers: "both",
  "ai-plans": "both",
} as const;

export type HelpSlug = keyof typeof HELP_PAGES;

export type HelpLocalePages = Partial<Record<HelpSlug, HelpDocument>>;

export const isHelpSlug = (slug: string): slug is HelpSlug => Object.hasOwn(HELP_PAGES, slug);

/** A piece of inline help text: plain, `**bold**`, `` `code` `` or a link. */
export type HelpInline = LegalInline | { kind: "code"; text: string };

/** Code spans, then `[text](href)` links; what's between them goes to `legalInline` (bold and bare links). */
const CODE_OR_LINK = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;

/**
 * Splits a line into text, bold, code and links. A URL inside code or a link is never linked twice, and `[[note]]`
 * (the wiki's own syntax) stays plain text.
 */
export function helpInline(line: string): HelpInline[] {
  const out: HelpInline[] = [];
  let last = 0;
  for (const m of line.matchAll(CODE_OR_LINK)) {
    const at = m.index ?? 0;
    if (at > last) out.push(...legalInline(line.slice(last, at)));
    if (m[1] !== undefined) out.push({ kind: "code", text: m[1] });
    else out.push({ kind: "link", text: m[2] ?? "", href: m[3] ?? "" });
    last = at + m[0].length;
  }
  if (last < line.length) out.push(...legalInline(line.slice(last)));
  return out;
}

const loaders: Record<AppLocale, () => Promise<HelpLocalePages>> = {
  en: () => import("./pages.en").then((m) => m.helpEn),
  "pt-BR": () => import("./pages.pt-BR").then((m) => m.helpPtBR),
  es: () => import("./pages.es").then((m) => m.helpEs),
  fr: () => import("./pages.fr").then((m) => m.helpFr),
  de: () => import("./pages.de").then((m) => m.helpDe),
  it: () => import("./pages.it").then((m) => m.helpIt),
  nl: () => import("./pages.nl").then((m) => m.helpNl),
  ja: () => import("./pages.ja").then((m) => m.helpJa),
  ko: () => import("./pages.ko").then((m) => m.helpKo),
  "zh-Hans": () => import("./pages.zh-Hans").then((m) => m.helpZhHans),
  id: () => import("./pages.id").then((m) => m.helpId),
  tr: () => import("./pages.tr").then((m) => m.helpTr),
  pl: () => import("./pages.pl").then((m) => m.helpPl),
  ru: () => import("./pages.ru").then((m) => m.helpRu),
};

const resolved = new Map<AppLocale, HelpLocalePages>();
const inflight = new Map<AppLocale, Promise<HelpLocalePages>>();

/** Synchronously returns a locale's help pages when already downloaded. */
export function cachedHelpLocale(locale: string): HelpLocalePages | undefined {
  const code: AppLocale = appLocale([locale], true) ?? "en";
  return resolved.get(code);
}

/** Dynamically loads one language's help pages on demand, deduplicating and caching per locale. */
export function loadHelpLocale(locale: string): Promise<HelpLocalePages> {
  const code: AppLocale = appLocale([locale], true) ?? "en";
  const hit = inflight.get(code);
  if (hit) return hit;
  const task = loaders[code]()
    .then((pages) => {
      resolved.set(code, pages);
      return pages;
    })
    .catch((err) => {
      inflight.delete(code);
      throw err;
    });
  inflight.set(code, task);
  return task;
}

/** Dynamically loads one help page in `locale`, falling back to English when that language has none. */
export async function loadHelpDocument(slug: HelpSlug, locale: string): Promise<HelpDocument> {
  const pages = await loadHelpLocale(locale);
  const doc = pages[slug];
  if (doc) return doc;
  const english = await loadHelpLocale("en");
  return english[slug] as HelpDocument;
}
