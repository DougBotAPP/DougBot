/**
 * Per-locale dynamic loaders for Terms of Use and Privacy Policy. Clients import from `@dougbot/i18n/legal/load`
 * so a legal view downloads only its active language instead of all 14 locales.
 */
import { type AppLocale, appLocale } from "../locale";
import type { LegalBlock, LegalDocument, LegalKind, LegalSection } from "./types";

export { type LegalInline, legalInline } from "./inline";
export type { LegalBlock, LegalDocument, LegalKind, LegalSection };

export type LegalLocaleDocs = Partial<Record<LegalKind, LegalDocument>>;

const loaders: Record<AppLocale, () => Promise<LegalLocaleDocs>> = {
  en: () =>
    Promise.all([import("./terms.en"), import("./privacy.en")]).then(([t, p]) => ({
      terms: t.termsEn,
      privacy: p.privacyEn,
    })),
  "pt-BR": () =>
    Promise.all([import("./terms.pt-BR"), import("./privacy.pt-BR")]).then(([t, p]) => ({
      terms: t.termsPtBR,
      privacy: p.privacyPtBR,
    })),
  es: () => import("./es").then((m) => m.legalEs),
  fr: () => import("./fr").then((m) => m.legalFr),
  de: () => import("./de").then((m) => m.legalDe),
  it: () => import("./it").then((m) => m.legalIt),
  nl: () => import("./nl").then((m) => m.legalNl),
  ja: () => import("./ja").then((m) => m.legalJa),
  ko: () => import("./ko").then((m) => m.legalKo),
  "zh-Hans": () => import("./zh-Hans").then((m) => m.legalZhHans),
  id: () => import("./id").then((m) => m.legalId),
  tr: () => import("./tr").then((m) => m.legalTr),
  pl: () => import("./pl").then((m) => m.legalPl),
  ru: () => import("./ru").then((m) => m.legalRu),
};

const resolved = new Map<AppLocale, LegalLocaleDocs>();
const inflight = new Map<AppLocale, Promise<LegalLocaleDocs>>();

/** Synchronously returns a locale's legal documents when already downloaded. */
export function cachedLegalLocale(locale: string): LegalLocaleDocs | undefined {
  const code: AppLocale = appLocale([locale], true) ?? "en";
  return resolved.get(code);
}

/** Dynamically loads one language's Terms and Privacy documents on demand, deduplicating and caching per locale. */
export function loadLegalLocale(locale: string): Promise<LegalLocaleDocs> {
  const code: AppLocale = appLocale([locale], true) ?? "en";
  const hit = inflight.get(code);
  if (hit) return hit;
  const task = loaders[code]()
    .then((docs) => {
      resolved.set(code, docs);
      return docs;
    })
    .catch((err) => {
      inflight.delete(code);
      throw err;
    });
  inflight.set(code, task);
  return task;
}

/** Dynamically loads one legal document (`terms` or `privacy`) in `locale`, falling back to English. */
export async function loadLegalDocument(kind: LegalKind, locale: string): Promise<LegalDocument> {
  const docs = await loadLegalLocale(locale);
  const doc = docs[kind];
  if (doc) return doc;
  const english = await loadLegalLocale("en");
  return english[kind] as LegalDocument;
}
