/**
 * @dougbot/i18n: the UI strings of the web, phone and desktop apps (ADR 0035, ADR 0122).
 * English is the source; pt-BR keeps its TypeScript file (its comments are notes for translators); every other
 * language is a JSON file in `locales/`, filled by `bun run i18n:apply`, and falls back to English per key.
 * Apps load one language at a time through `@dougbot/i18n/load`; this module holds them all (tests, tools).
 */
import { byLocale, fixedLocales, renderCatalog } from "./catalog";
import { en } from "./en";
import type { AppLocale } from "./locale";
import de from "./locales/de.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import id from "./locales/id.json";
import it from "./locales/it.json";
import ja from "./locales/ja.json";
import ko from "./locales/ko.json";
import nl from "./locales/nl.json";
import pl from "./locales/pl.json";
import ru from "./locales/ru.json";
import tr from "./locales/tr.json";
import zhHans from "./locales/zh-Hans.json";
import { fillPluralGaps, type LocaleStrings } from "./plurals";
import { ptBR } from "./pt-BR";
import { createServerText } from "./server-text";

export { BRAND_NAME, brandName, brandText, brandTree, setClientProductName, subscribeBrand } from "./brand";
export { en, type Translations as Strings, type Translations } from "./en";
export { fillPluralGaps, type LocaleStrings } from "./plurals";
export { proactivityEn, proactivityPtBR } from "./proactivity";
export { ptBR } from "./pt-BR";

/**
 * Every language's strings as written. DougBot: under this instance's name (`brandTree`), so a string merged from the
 * original project that names it reads as ours with no edit to the language files.
 */
const raw: Record<AppLocale, LocaleStrings> = {
  en,
  "pt-BR": ptBR,
  es,
  fr,
  de,
  it,
  nl,
  ja,
  ko,
  "zh-Hans": zhHans,
  id,
  tr,
  pl,
  ru,
};

export const STRINGS = byLocale((code) => renderCatalog(raw[code]));
const complete = fixedLocales((code) => fillPluralGaps(code, raw[code]));
export const resources = byLocale((code) => ({ translation: renderCatalog(complete[code]) }));
export const serverText = createServerText((code) => resources[code].translation);
