/**
 * Browser/bundler ESM entrypoint for `@dougbot/i18n` (ADR 0035, ADR 0122).
 * Keeps pure ES imports and `@__PURE__` annotations so Vite/Rolldown, Electron and Metro can bundle
 * and tree-shake unused exports without relying on CommonJS `require`.
 */
import { brandDefaultTree } from "./brand";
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
 * Every language's strings as written. DougBot: under this instance's name (`brandDefaultTree`), so a string merged
 * from the original project that names it reads as ours with no edit to the language files.
 */
export const STRINGS: Record<AppLocale, LocaleStrings> = /* @__PURE__ */ brandDefaultTree({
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
});

/** i18next resources for every language at once, one namespace (`translation`), plural gaps filled. */
export const resources = /* @__PURE__ */ Object.fromEntries(
  Object.entries(STRINGS).map(([code, strings]) => [code, { translation: fillPluralGaps(code as AppLocale, strings) }]),
) as Record<AppLocale, { translation: LocaleStrings }>;

/**
 * A string the server writes itself (a computer's default name) in `code`, English where that language has none,
 * with `{{name}}` filled from `vars`. With `vars.count`, its plural form comes first (`key_one`, `key_few`…), as
 * i18next picks it.
 */
export const serverText = /* @__PURE__ */ createServerText(resources);
