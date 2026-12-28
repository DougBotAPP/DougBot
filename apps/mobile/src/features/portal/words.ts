import type { PortalWords } from "./words.en";

export type { PortalWords };

let enCache: PortalWords | null = null;
let ptCache: PortalWords | null = null;

/**
 * The approval portal's words on the phone (ADR 9001), loaded lazily so only the active language is parsed.
 * Portuguese for any `pt`, English for everything else.
 */
export const portalWords = (language: string | undefined): PortalWords => {
  if (language?.toLowerCase().startsWith("pt")) {
    if (!ptCache) ptCache = (require("./words.pt-BR") as { ptBR: PortalWords }).ptBR;
    return ptCache;
  }
  if (!enCache) enCache = (require("./words.en") as { en: PortalWords }).en;
  return enCache;
};
