/*
 * AI governance's words (docs/adr/doug-0152-auditable-ai-governance.md, part 2), the English source and pt-BR.
 *
 * The tree goes into `en` as a plain `LocaleStrings`, so its keys stay out of the typed key union the apps' `t` and
 * `Trans` check against: that union is near TypeScript's instantiation limit, and a hundred more typed keys made
 * three `Trans` calls elsewhere fail with TS2589. The other languages are still held to these keys and placeholders
 * by `test/locales.test.ts`, which reads the values, not the types.
 */

/**
 * What `en.aiGov` reads as to the type checker: any dotted key under it is a string (`aiGov.${string}`), so
 * `t("aiGov.…")` returns one without listing this tree's keys in the typed union. At run time the tree is nested as
 * every other.
 */
export type LooseWords = { readonly [key: string]: string };

export { aiGovEn } from "./ai-gov.en";
export { aiGovPtBR } from "./ai-gov.pt-BR";
