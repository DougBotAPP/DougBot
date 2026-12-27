import { type AppLocale, appLocale } from "../locale";
import type { LegalDocument, LegalKind } from "./types";

type LegalBundle = Partial<Record<LegalKind, LegalDocument>>;

const LOADERS: Record<AppLocale, (kind: LegalKind) => Promise<LegalDocument | undefined>> = {
  en: (kind) =>
    kind === "terms" ? import("./terms.en").then((m) => m.termsEn) : import("./privacy.en").then((m) => m.privacyEn),
  "pt-BR": (kind) =>
    kind === "terms"
      ? import("./terms.pt-BR").then((m) => m.termsPtBR)
      : import("./privacy.pt-BR").then((m) => m.privacyPtBR),
  es: (kind) => import("./es").then((m) => (m.legalEs as LegalBundle)[kind]),
  fr: (kind) => import("./fr").then((m) => (m.legalFr as LegalBundle)[kind]),
  de: (kind) => import("./de").then((m) => (m.legalDe as LegalBundle)[kind]),
  it: (kind) => import("./it").then((m) => (m.legalIt as LegalBundle)[kind]),
  nl: (kind) => import("./nl").then((m) => (m.legalNl as LegalBundle)[kind]),
  ja: (kind) => import("./ja").then((m) => (m.legalJa as LegalBundle)[kind]),
  ko: (kind) => import("./ko").then((m) => (m.legalKo as LegalBundle)[kind]),
  "zh-Hans": (kind) => import("./zh-Hans").then((m) => (m.legalZhHans as LegalBundle)[kind]),
  id: (kind) => import("./id").then((m) => (m.legalId as LegalBundle)[kind]),
  tr: (kind) => import("./tr").then((m) => (m.legalTr as LegalBundle)[kind]),
  pl: (kind) => import("./pl").then((m) => (m.legalPl as LegalBundle)[kind]),
  ru: (kind) => import("./ru").then((m) => (m.legalRu as LegalBundle)[kind]),
};

/**
 * Loads one legal document in `locale` (or English where that language has none) via per-locale dynamic import so
 * callers download only the requested language instead of bundling all 14 translations upfront.
 */
export async function loadLegalDocument(kind: LegalKind, locale: string): Promise<LegalDocument> {
  const code = appLocale([locale], true) ?? "en";
  const doc = await LOADERS[code](kind);
  if (doc) return doc;
  return (await LOADERS.en(kind)) as LegalDocument;
}
