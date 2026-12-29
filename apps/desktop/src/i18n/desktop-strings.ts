import { byLocale, renderCatalog } from "@dougbot/i18n/catalog";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { deepMerge } from "@dougbot/i18n/tree";
import type { Platform } from "../control/platform";
import { type DesktopTranslations, desktopEn } from "./keys.en";
import { desktopPtBR } from "./keys.pt-BR";
import { type AppLocale, DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale } from "./locale";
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

export type { AppLocale };
export { DEFAULT_LOCALE, detectedLocale, LOCALE_PREF, pickLocale, systemLocale };

const raw: Record<AppLocale, LocaleStrings> = {
  en: desktopEn,
  "pt-BR": desktopPtBR,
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

export const DESKTOP_STRINGS = byLocale((code) => renderCatalog(raw[code]));

/** English supplies missing keys. Keep each immutable merged catalog only for the current name. */
const complete = byLocale((code) => deepMerge(DESKTOP_STRINGS.en as DesktopTranslations, DESKTOP_STRINGS[code]));
export const desktopStrings = (lng: AppLocale) => complete[lng];
export const deviceName = (lng: AppLocale, platform: Platform) => desktopStrings(lng).device[platform];
