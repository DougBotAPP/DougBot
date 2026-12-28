import { brandTree } from "@dougbot/i18n/brand";
import { loadRestStrings } from "@dougbot/i18n/load";
import type { AppLocale } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { isSplitLocale, type LocalePack, packForNamespace, type SplitLocaleCode } from "./locale-pack-map";

type PackImporters = Readonly<Record<SplitLocaleCode, Readonly<Record<LocalePack, () => Promise<LocaleStrings>>>>>;

/**
 * Production builds rewrite this return value via `vite-json-locales.ts` into split dynamic imports backed by
 * `JSON.parse('...')` chunks. In development and unit tests it returns `null` and slices from `loadRestStrings`.
 */
function packImporters(): PackImporters | null {
  return /* __DOUG_LOCALE_PACK_IMPORTERS__ */ null;
}

/** Extracts only the top-level namespaces belonging to `pack` from a full rest locale tree. */
export function sliceLocalePack(rest: LocaleStrings, pack: LocalePack): LocaleStrings {
  const out: LocaleStrings = {};
  for (const key of Object.keys(rest)) {
    if (packForNamespace(key) !== pack) continue;
    const value = rest[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Whether `code` supports incremental domain-pack loading (`en` and `pt-BR`). */
export function hasLocalePacks(code: AppLocale): code is SplitLocaleCode {
  return isSplitLocale(code);
}

/** Loads a single deferred domain pack for `code`, with plural gaps filled and current product branding applied. */
export async function loadLocalePack(code: SplitLocaleCode, pack: LocalePack): Promise<LocaleStrings> {
  const importers = packImporters();
  if (importers) {
    const raw = await importers[code][pack]();
    return brandTree(code === "pt-BR" ? fillPluralGaps("pt-BR", raw) : raw);
  }
  const loadRest = loadRestStrings[code];
  if (!loadRest) return {};
  const rest = await loadRest();
  return sliceLocalePack(rest, pack);
}
