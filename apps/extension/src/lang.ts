/*
 * The extension's language, the person's choice in the panel's "···" (docs/adr/doug-0079-person-browser.md, addendum
 * 2026-12-09): the browser's (Chrome's own `i18n`) or one of the extension's `_locales`, read from its own file. Chrome
 * gives no way to change an extension's language, so the pages read the chosen file before they draw.
 */

export const LANG_KEY = "uiLanguage";
export const LANGUAGES = ["pt_BR", "en"] as const;
export type Language = (typeof LANGUAGES)[number];

type Messages = Record<string, { message: string; placeholders?: Record<string, { content: string }> }>;

let chosen: Messages | null = null;

export function languageOf(value: unknown): Language | "auto" {
  return LANGUAGES.includes(value as Language) ? (value as Language) : "auto";
}

/** Reads the chosen language's words once, before a page draws; the browser's own when none was chosen. */
export async function loadLanguage(): Promise<void> {
  const stored = await chrome.storage.local.get(LANG_KEY).catch((): Record<string, unknown> => ({}));
  const lang = languageOf(stored[LANG_KEY]);
  if (lang === "auto") {
    chosen = null;
    return;
  }
  const res = await fetch(chrome.runtime.getURL(`_locales/${lang}/messages.json`)).catch(() => null);
  chosen = res?.ok ? ((await res.json().catch(() => null)) as Messages | null) : null;
  document.documentElement.lang = lang.replace("_", "-");
}

const PLACEHOLDER_RE = /\$([A-Za-z0-9_]+)\$/g;
const SUB_INDEX_RE = /\$(\d)/g;

/** One message in the chosen language, with Chrome's `$NAME$` placeholders filled as `getMessage` fills them. */
export function chosenMessage(name: string, sub?: string | string[]): string | null {
  const entry = chosen?.[name];
  if (!entry) return null;
  const { message, placeholders } = entry;
  if (!placeholders || !message.includes("$")) return message;
  const subAt = (idx: number) =>
    sub === undefined ? "" : Array.isArray(sub) ? (sub[idx] ?? "") : idx === 0 ? sub : "";
  return message.replace(PLACEHOLDER_RE, (whole, key: string) => {
    const p = placeholders[key.toLowerCase()];
    if (!p) return whole;
    const content = p.content;
    if (content.length === 2 && content.charCodeAt(0) === 36) {
      const digit = content.charCodeAt(1) - 48;
      if (digit >= 0 && digit <= 9) return subAt(digit - 1);
    }
    return content.includes("$") ? content.replace(SUB_INDEX_RE, (_, n: string) => subAt(Number(n) - 1)) : content;
  });
}

/** The pages draw again in the new language when it changes, in the panel or elsewhere. */
export function reloadOnLanguageChange() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && LANG_KEY in changes) location.reload();
  });
}
