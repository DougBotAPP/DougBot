import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { ExtraWords } from "./extra-words.en";
import type { WhatsAppWords } from "./words.en";

export type WhatsAppLocale = "pt-BR" | "en";

export interface WhatsAppLocalePack {
  words: WhatsAppWords;
  extra: ExtraWords;
}

export const whatsappLocaleOf = (language?: string | null): WhatsAppLocale =>
  language?.toLowerCase().startsWith("pt") ? "pt-BR" : "en";

const loaders: Record<WhatsAppLocale, () => Promise<WhatsAppLocalePack>> = {
  en: () => import("./locale-pack.en").then(({ words, extra }) => ({ words, extra })),
  "pt-BR": () => import("./locale-pack.pt-BR").then(({ words, extra }) => ({ words, extra })),
};

const retryOnce = <T>(load: () => Promise<T>): Promise<T> => load().catch(() => load());

const loaded = new Map<WhatsAppLocale, WhatsAppLocalePack>();
const pending = new Map<WhatsAppLocale, Promise<WhatsAppLocalePack>>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Downloads a WhatsApp locale pack once (retrying one transient failure) and notifies subscribed hooks. */
export function ensureWhatsAppLocale(locale: WhatsAppLocale): Promise<WhatsAppLocalePack> {
  const existing = loaded.get(locale);
  if (existing) return Promise.resolve(existing);
  const inflight = pending.get(locale);
  if (inflight) return inflight;
  const task = retryOnce(loaders[locale])
    .then((pack) => {
      loaded.set(locale, pack);
      emit();
      return pack;
    })
    .finally(() => {
      pending.delete(locale);
    });
  pending.set(locale, task);
  return task;
}

function detectInitialLocale(): WhatsAppLocale {
  const docLang = typeof document !== "undefined" ? document.documentElement.lang : "";
  if (docLang) return whatsappLocaleOf(docLang);
  if (typeof navigator !== "undefined") {
    const tags = navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : [];
    if (tags.some((tag) => /^pt\b/i.test(tag))) return "pt-BR";
  }
  return "en";
}

function isTestEnvironment(): boolean {
  return Boolean(
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT ||
      (typeof process !== "undefined" && process.env?.NODE_ENV === "test"),
  );
}

// Preload only the active locale in production so Portuguese readers never download English strings and vice versa.
// In tests, preload both locales so synchronous renders in either language work on frame 1 (like `createI18n`).
const initialPack: WhatsAppLocalePack =
  !import.meta.env.PROD && isTestEnvironment()
    ? (await Promise.all([ensureWhatsAppLocale("pt-BR"), ensureWhatsAppLocale("en")]))[0]
    : await ensureWhatsAppLocale(detectInitialLocale());

/** Subscribes to the active WhatsApp locale pack, loading the alternate locale on demand after a language change. */
export function useWhatsAppLocalePack(): WhatsAppLocalePack {
  const { i18n } = useTranslation();
  const locale = whatsappLocaleOf(i18n.language);
  const pack = useSyncExternalStore(
    subscribe,
    () => loaded.get(locale) ?? initialPack,
    () => loaded.get(locale) ?? initialPack,
  );
  useEffect(() => {
    if (!loaded.has(locale)) {
      void ensureWhatsAppLocale(locale).catch(() => {});
    }
  }, [locale]);
  return pack;
}
