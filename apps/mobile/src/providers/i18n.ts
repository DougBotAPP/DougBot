import { locateLanguage } from "@dougbot/client/lib/country-locale";
import type { LocaleState } from "@dougbot/client/lib/locale-sync";
import { type AppLocale, isAppLocale, LOCALE_CODES } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { getLocales } from "expo-localization";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { loadFeatureLocale, loadFeatureLocaleAsync, tryLoadFeatureLocaleSync } from "@/features/i18n/locales";
import {
  createLocaleSwitcher,
  type LocaleAssetModule,
  type LocaleResourceBundle,
  readLocaleAsset,
  readLocaleAssetSync,
} from "@/i18n/locale-asset";
import {
  DEFAULT_LOCALE,
  loadMobileLocaleAsync,
  pickLocale,
  tryLoadMobileLocaleSync,
  withMobileKeys,
} from "@/i18n/merge";
import { readValueSync, writeValue } from "@/lib/storage";

/**
 * The shared strings: `en` and `pt-BR` stay inline in JS for zero-I/O startup, while the 12 non-default locales
 * are emitted as raw UTF-8 static assets outside Hermes `.hbc` bytecode and read on demand.
 */
const SHARED: Record<AppLocale, () => LocaleAssetModule> = {
  en: () => require("@dougbot/i18n/en").en as LocaleStrings,
  "pt-BR": () => require("@dougbot/i18n/pt-BR").ptBR as LocaleStrings,
  es: () => require("@dougbot/i18n/locales/es.json") as LocaleAssetModule,
  fr: () => require("@dougbot/i18n/locales/fr.json") as LocaleAssetModule,
  de: () => require("@dougbot/i18n/locales/de.json") as LocaleAssetModule,
  it: () => require("@dougbot/i18n/locales/it.json") as LocaleAssetModule,
  nl: () => require("@dougbot/i18n/locales/nl.json") as LocaleAssetModule,
  ja: () => require("@dougbot/i18n/locales/ja.json") as LocaleAssetModule,
  ko: () => require("@dougbot/i18n/locales/ko.json") as LocaleAssetModule,
  "zh-Hans": () => require("@dougbot/i18n/locales/zh-Hans.json") as LocaleAssetModule,
  id: () => require("@dougbot/i18n/locales/id.json") as LocaleAssetModule,
  tr: () => require("@dougbot/i18n/locales/tr.json") as LocaleAssetModule,
  pl: () => require("@dougbot/i18n/locales/pl.json") as LocaleAssetModule,
  ru: () => require("@dougbot/i18n/locales/ru.json") as LocaleAssetModule,
};

const sharedLoaded: Partial<Record<AppLocale, LocaleStrings>> = {};
const sharedInflight: Partial<Record<AppLocale, Promise<LocaleStrings>>> = {};

function tryLoadSharedLocaleSync(code: AppLocale): LocaleStrings | null {
  const cached = sharedLoaded[code];
  if (cached) return cached;
  const parsed = readLocaleAssetSync(SHARED[code]());
  if (parsed) sharedLoaded[code] = parsed;
  return parsed;
}

function loadSharedLocaleAsync(code: AppLocale): Promise<LocaleStrings> {
  const sync = tryLoadSharedLocaleSync(code);
  if (sync) return Promise.resolve(sync);
  let pending = sharedInflight[code];
  if (!pending) {
    pending = readLocaleAsset(SHARED[code]()).then(
      (parsed) => {
        sharedLoaded[code] = parsed;
        delete sharedInflight[code];
        return parsed;
      },
      (error) => {
        delete sharedInflight[code];
        throw error;
      },
    );
    sharedInflight[code] = pending;
  }
  return pending;
}

const isInlineLocale = (code: AppLocale) => code === "en" || code === "pt-BR";

function bundleSync(code: AppLocale): LocaleResourceBundle | null {
  const shared = tryLoadSharedLocaleSync(code);
  if (!shared) return null;
  if (isInlineLocale(code)) {
    return (
      withMobileKeys({ [code]: { translation: fillPluralGaps(code, shared) } }, { [code]: loadFeatureLocale(code) })[
        code
      ] ?? {}
    );
  }
  const mobileBase = tryLoadMobileLocaleSync(code);
  const features = tryLoadFeatureLocaleSync(code);
  if (!mobileBase || !features) return null;
  return withMobileKeys({ [code]: { translation: fillPluralGaps(code, shared) } }, { [code]: features })[code] ?? {};
}

async function bundleAsync(code: AppLocale): Promise<LocaleResourceBundle> {
  const [shared, , features] = await Promise.all([
    loadSharedLocaleAsync(code),
    loadMobileLocaleAsync(code),
    loadFeatureLocaleAsync(code),
  ]);
  return withMobileKeys({ [code]: { translation: fillPluralGaps(code, shared) } }, { [code]: features })[code] ?? {};
}

let initialLanguage: AppLocale | undefined;
let lookup: Promise<AppLocale> | undefined;

export async function suggestPhoneLanguage() {
  if (readLocaleState().stored || initialLanguage) return;
  lookup ??= locateLanguage(deviceLocale(), fetch);
  const language = await lookup;
  if (readLocaleState().stored) return;
  initialLanguage = language;
  if (i18n.language !== language) void setLocale(language);
}

export function deviceLocale(): AppLocale {
  if (initialLanguage) return initialLanguage;
  try {
    return pickLocale(getLocales().map((l) => l.languageTag));
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** This phone's choice (a code or "auto"), kept through a restart and a sign-out. */
const LOCALE_KEY = "locale";
/** "1" while a choice made signed out waits for the next sign-in to reach the server. */
const PENDING_KEY = "locale-pending";

export function readLocaleState(): LocaleState {
  const stored = readValueSync(LOCALE_KEY);
  return {
    stored: stored === "auto" ? "auto" : isAppLocale(stored) ? stored : null,
    pending: readValueSync(PENDING_KEY) === "1",
  };
}

export function rememberLocale(store: AppLocale | "auto", pending: boolean) {
  void writeValue(LOCALE_KEY, store);
  void writeValue(PENDING_KEY, pending ? "1" : null);
}

function startLocale(): AppLocale {
  const { stored } = readLocaleState();
  return stored && stored !== "auto" ? stored : deviceLocale();
}

const switchLocale = createLocaleSwitcher<AppLocale>({
  hasBundle: (code) => i18n.hasResourceBundle(code, "translation"),
  addBundle: (code, bundle) => {
    for (const [ns, strings] of Object.entries(bundle)) i18n.addResourceBundle(code, ns, strings);
  },
  changeLanguage: (code) => i18n.changeLanguage(code),
  loadSync: bundleSync,
  loadAsync: bundleAsync,
});

/** Shows the app in `code`, loading and parsing its strings the first time (sync for `en`/`pt-BR`, async asset otherwise). */
export function setLocale(code: AppLocale): Promise<void> {
  return switchLocale(code);
}

/** i18next with the shared strings plus the app's `mobile.*` ones; initialized once, synchronously. */
export function setupI18n(): typeof i18n {
  if (i18n.isInitialized) return i18n;
  const lng = startLocale();
  const defaultBundle = bundleSync(DEFAULT_LOCALE) ?? {};
  const initialBundle = lng === DEFAULT_LOCALE ? defaultBundle : bundleSync(lng);
  const initialLng = initialBundle ? lng : DEFAULT_LOCALE;
  const resources =
    initialLng === DEFAULT_LOCALE
      ? { [DEFAULT_LOCALE]: defaultBundle }
      : { [DEFAULT_LOCALE]: defaultBundle, [initialLng]: initialBundle ?? {} };
  void i18n.use(initReactI18next).init({
    resources,
    lng: initialLng,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: LOCALE_CODES,
    load: "currentOnly",
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  // ponytail: a Hermes without Intl.ListFormat gets plain commas in `format.list`; drop once every supported Hermes has it.
  if (typeof Intl.ListFormat === "undefined") i18n.services.formatter?.add("list", (v: string[]) => v.join(", "));
  // When a non-default locale needs async asset unpacking, boot immediately with English fallback and switch once ready.
  if (!initialBundle && lng !== DEFAULT_LOCALE) void setLocale(lng);
  return i18n;
}

export { i18n };
