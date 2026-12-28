/**
 * DougBot: the setup's words name this product, not the project it comes from (SYNC-DOUG.md, "Marca"). The same rule
 * as `brandText` in @dougbot/i18n, copied because this MIT package bundles none of the AGPL workspace: "agentes.chat"
 * as a word, never inside an address (`https://agentes.chat/…`, `ping@agentes.chat`, `app.agentes.chat`).
 */
export const BRAND_NAME = "DougBot";
const UPSTREAM_WORD = /(^|[^\w@./:-])agentes\.chat(?![\w/-]|\.\w)/g;
export const brandText = (text: string): string =>
  text.replace(UPSTREAM_WORD, (_match, before: string) => `${before}${BRAND_NAME}`);
