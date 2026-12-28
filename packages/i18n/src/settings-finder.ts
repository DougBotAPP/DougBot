/**
 * "Buscar configuração": the search at the top of the web's settings menu. `terms` are the other words people type for
 * a section or a setting, separated by spaces and never shown: each language writes its own everyday ones, not a
 * translation of these. Their keys are the ids of the sections and of `SETTINGS` (`apps/web/src/pages/settings-index.ts`),
 * which a test there holds. Loosely typed in `en` and `pt-BR`, as `ai-gov.ts` says.
 */

export { settingsFinderEn } from "./settings-finder.en";
export { settingsFinderPtBR } from "./settings-finder.pt-BR";
