import { locateLanguage } from "@dougbot/client/lib/country-locale";
import { localePreferences, type SendLocale, useLocaleSync } from "@dougbot/client/lib/locale-sync";
import { BRAND_NAME, brandName } from "@dougbot/i18n/brand";
import { catalogSource, renderCatalog } from "@dougbot/i18n/catalog";
import {
  defaultLoadStrings,
  latestLocaleRequest,
  loadBootStrings,
  loadRestStrings,
  loadStrings,
} from "@dougbot/i18n/load";
import {
  type AppLocale,
  appLocale,
  DEFAULT_LOCALE,
  isAppLocale,
  languageChoices,
  localeInfo,
  pickLocale,
  translationOptions,
} from "@dougbot/i18n/locale";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { deepMerge } from "@dougbot/i18n/tree";
import i18n, { type i18n as I18n, type InitOptions } from "i18next";
import { useEffect, useState } from "react";
import { initReactI18next, useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { observeDocumentTitle } from "@/lib/title-observer";

export type LocaleCode = AppLocale;
export { DEFAULT_LOCALE };

/** The languages people can pick, each by its own name (never translated). */
export const locales = languageChoices();

/**
 * `<Trans>` props for values people typed (a name): interpolated escaped, then shown as the same text. The app's
 * `escapeValue: false` leaves escaping to React, but `<Trans>` parses the interpolated string first, so a typed
 * `<strong>` would become an element.
 */
export const TYPED_VALUES = { tOptions: { interpolation: { escapeValue: true } }, shouldUnescape: true };

/** The landing's language switch (DougBot), shared with the app's host. */
const LANDING_COOKIE = "agentes_locale";
const COUNTRY_LANGUAGE = "dougbot.session.language";

function suggestedLanguage() {
  try {
    const language = sessionStorage.getItem(COUNTRY_LANGUAGE);
    return isAppLocale(language) ? language : null;
  } catch {
    return null;
  }
}

export async function suggestBrowserLanguage(instance: I18n) {
  const eligible = () => !readLocaleState().stored && !cookieValue(document.cookie, LANDING_COOKIE);
  if (window.location.protocol !== "https:" || !eligible() || suggestedLanguage()) return;
  const own = !["dougbot.app", "agentes.chat"].includes(window.location.hostname);
  const language = await locateLanguage(detectedLocale(), fetch, own);
  if (!eligible()) return;
  if (language !== instance.language) setLocale(language, instance);
  try {
    sessionStorage.setItem(COUNTRY_LANGUAGE, language);
  } catch {
    return;
  }
}

function browserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  return navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : [];
}

const preferences = localePreferences(
  "agentes.locale",
  "agentes.locale.pending",
  (key) => localStorage.getItem(key),
  (key, value) => (value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value)),
);
export const { read: readLocaleState, remember: rememberLocale } = preferences;

/** The browser's own language among those people can pick ("pt-PT" → pt-BR, "en-GB" → en), else English. */
export const detectedLocale = (languages: readonly string[] = browserLanguages()): AppLocale => pickLocale(languages);

const cookieValue = (cookie: string, name: string) =>
  cookie
    .split(";")
    .map((c) => c.trim().split("="))
    .find(([k]) => k === name)?.[1];

/**
 * The language to start in: this browser's choice, else the one picked on the landing (its cookie), else the
 * browser's own, else English.
 */
export function savedLocale(
  languages: readonly string[] = browserLanguages(),
  cookie: string = typeof document === "undefined" ? "" : document.cookie,
): LocaleCode {
  const { stored } = readLocaleState();
  if (stored && stored !== "auto") return stored;
  const landing = stored ? null : appLocale([cookieValue(cookie, LANDING_COOKIE)]);
  return landing ?? suggestedLanguage() ?? detectedLocale(languages);
}

const retryOnce = <T>(load: () => Promise<T>) => load().catch(() => load());

// A partial bundle records whether a missing key needs a redraw once the rest arrives.
const partial = new WeakMap<I18n, Map<LocaleCode, boolean>>();
const loading = new WeakMap<I18n, Map<LocaleCode, Promise<void>>>();
const originals = new WeakMap<object, LocaleStrings>();
const sourceOf = (tree: LocaleStrings) => originals.get(tree) ?? catalogSource(tree);

/** Downloads `code` into the instance without switching to it (a page shown in another language). */
export function loadLocale(code: LocaleCode, instance: I18n = i18n): Promise<void> {
  const boot = instance.getResourceBundle(code, "translation");
  const incomplete = partial.get(instance);
  const rest = boot && incomplete?.has(code) ? loadRestStrings[code] : undefined;
  if (boot && !rest) return Promise.resolve();

  let pending = loading.get(instance);
  if (!pending) {
    pending = new Map();
    loading.set(instance, pending);
  }
  const existing = pending.get(code);
  if (existing) return existing;
  const task = retryOnce(rest ?? loadStrings[code])
    .then((strings) => {
      const source = rest ? deepMerge(catalogSource(strings), sourceOf(boot)) : catalogSource(strings);
      const tree = rest ? deepMerge(renderCatalog(strings), renderCatalog(sourceOf(boot))) : renderCatalog(strings);
      // Like init(), share immutable subtrees. A shallow add keeps the root private to this instance.
      instance.addResourceBundle(code, "translation", tree, false, false, { skipCopy: true });
      originals.set(instance.getResourceBundle(code, "translation"), source);
      const redraw = incomplete?.get(code);
      incomplete?.delete(code);
      if (redraw && instance.language === code) instance.emit("languageChanged", code);
    })
    .finally(() => pending.delete(code));
  // Boot strings remain usable when the deferred import fails.
  const result = rest ? task.catch(() => {}) : task;
  pending.set(code, result);
  return result;
}

/** Navigation and idle prefetch may retry on the next visit after a failed download. */
export function ensureFullLocale(instance: I18n, code: LocaleCode): Promise<void> {
  return loadLocale(code, instance).catch(() => {});
}

/** `t` in `lang` for a page shown in another language than the app's: the app's until `lang` has downloaded. */
export function usePageT(lang: LocaleCode) {
  const { i18n: instance } = useTranslation();
  const [loaded, setLoaded] = useState<LocaleCode | null>(null);
  useEffect(() => {
    loadLocale(lang, instance)
      .then(() => setLoaded(lang))
      .catch(() => {});
  }, [lang, instance]);
  return instance.getFixedT(loaded === lang ? lang : instance.language);
}

/** Shows the app in `code` once it has downloaded (if it can't, the language stays as it was). */
export function setLocale(code: LocaleCode, instance: I18n = i18n) {
  const apply = latestLocaleRequest(instance, () => {
    void instance.changeLanguage(code);
    if (typeof document !== "undefined") document.documentElement.lang = code;
  });
  if (instance.hasResourceBundle(code, "translation")) apply();
  else
    loadLocale(code, instance)
      .then(apply)
      .catch(() => {});
}

/** The person's pick in a language picker, kept on this browser (to send at the next sign-in when signed out). */
export function chooseLocale(
  choice: AppLocale | "auto",
  instance: I18n,
  signedIn: boolean,
  send?: SendLocale,
): AppLocale {
  try {
    sessionStorage.removeItem(COUNTRY_LANGUAGE);
  } catch {}
  const code = choice === "auto" ? detectedLocale() : choice;
  if (signedIn && send) preferences.pick(choice, code, send);
  else rememberLocale(choice, !signedIn);
  setLocale(code, instance);
  return code;
}

/** The signed-in person's language on this browser and on the server, matched once their `/me` arrives (ADR 0122). */
export function useServerLocale(user: { id: string; locale?: string | null; localeAuto?: boolean } | undefined) {
  const { i18n: instance } = useTranslation();
  const api = useApi();
  useLocaleSync({
    user,
    preferences,
    detected: () => suggestedLanguage() ?? detectedLocale(),
    apply: (code) => {
      if (code !== instance.language) setLocale(code, instance);
    },
    send: (patch) => api.account.updateMe(patch),
  });
}

export const i18nOptions = (lng: LocaleCode): InitOptions => translationOptions(lng, "Mac");

/**
 * The app's instance with only `lng` downloaded (index.html preloads it): a ready language holds every key (ADR 0122),
 * so English, every key's fallback, comes only with one that isn't ready.
 */
export async function loadI18n(lng: LocaleCode): Promise<I18n> {
  const codes = [...new Set<LocaleCode>(localeInfo(lng).ready ? [lng] : [lng, DEFAULT_LOCALE])];
  const initial = new Map<LocaleCode, boolean>();
  const strings = await Promise.all(
    codes.map((code) => {
      const boot = loadStrings[code] === defaultLoadStrings[code] ? loadBootStrings[code] : undefined;
      if (boot) {
        initial.set(code, false);
        return retryOnce(boot);
      }
      return retryOnce(loadStrings[code]);
    }),
  );
  const instance = i18n.createInstance();
  brandedTo.set(instance, brandName());
  if (initial.size) partial.set(instance, initial);
  void instance.use(initReactI18next).init({
    ...i18nOptions(lng),
    ...(initial.size
      ? {
          saveMissing: true,
          missingKeyHandler: (_lngs: readonly string[], _ns: string, _key: string, fallbackValue: string) => {
            if (fallbackValue === "") return;
            const cur = instance.language as LocaleCode;
            if (initial.has(cur)) {
              initial.set(cur, true);
              void ensureFullLocale(instance, cur);
            }
          },
        }
      : {}),
    resources: Object.fromEntries(codes.map((code, i) => [code, { translation: renderCatalog(strings[i] ?? {}) }])),
  });
  return instance;
}

/** The name each instance's bundles were branded to, so a second call with the same one does nothing. */
const brandedTo = new WeakMap<I18n, string>();

/** Render each loaded language from its original text so changing or clearing the client name is reversible. */
export function rebrandLoaded(instance: I18n) {
  const name = brandName();
  if ((brandedTo.get(instance) ?? BRAND_NAME) === name) return;
  brandedTo.set(instance, name);
  let changed = false;
  const data = { ...instance.store.data };
  for (const code of Object.keys(data)) {
    const bundle = data[code]?.translation;
    if (!bundle || typeof bundle !== "object") continue;
    const source = sourceOf(bundle as LocaleStrings);
    const branded = renderCatalog(source);
    if (branded === bundle) continue;
    data[code] = { ...data[code], translation: branded };
    changed = true;
  }
  if (!changed) return;
  instance.store.data = data;
  // The screens on glass read their strings when they drew and listen for the language, not for the bundle (the hooks
  // bind `languageChanged`): the name's arrival is announced as one, so they draw again under it — and the tab's title
  // already written follows, since `translateTabTitle` listens to the same.
  instance.emit("languageChanged", instance.language);
}

/**
 * The tab's default title in the app's language (index.html's is English). A page with its own title puts back the
 * one it found when it goes, which may be an earlier language's default: that one is swapped for today's wherever it
 * shows, so a page's own title stays, and so does the unread count in front of the default.
 *
 * `title: false` leaves the tab's own title alone: a boot that hasn't learnt whether this server has a client (its
 * `GET /api/instance` in time, ADR doug-0032) writes nothing rather than the build's name over a page's, which a
 * client's server would have to correct anyway. A language change writes it from then on.
 */
export function translateTabTitle(instance: I18n, { title = true }: { title?: boolean } = {}) {
  const earlier = new Set<string>();
  let shown = instance.t("app.tabTitle");
  // A boot that wrote no title starts writing one from its first language change: the reader has the app's own by then.
  let writing = title;
  if (title) document.title = shown;
  const swap = () => {
    const current = document.title;
    // A client name can end in the entire old name ("Casa DougBot"). Match the longest title once.
    let match = current.includes(shown) ? shown : "";
    for (const was of earlier) if (was.length > match.length && current.includes(was)) match = was;
    if (match && match !== shown) document.title = current.replace(match, () => shown);
  };
  const changed = () => {
    earlier.add(shown);
    shown = instance.t("app.tabTitle");
    earlier.delete(shown);
    writing = true;
    swap();
  };
  instance.on("languageChanged", changed);
  const stop = observeDocumentTitle(() => {
    if (writing) swap();
  });
  return () => {
    stop();
    instance.off("languageChanged", changed);
  };
}
