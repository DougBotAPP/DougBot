/**
 * Copy and phase resolution for the curtain morph launch entrance (`LaunchSplash`). Pure so unit tests and the
 * screen share one truth without JSX string literals.
 */

export type LaunchPhase = "servers" | "connecting" | "ready";

export interface LaunchWords {
  servers: string;
  connecting: string;
}

const WORDS: Record<"pt" | "en", LaunchWords> = {
  pt: {
    servers: "Carregando seus servidores",
    connecting: "Conectando ao servidor",
  },
  en: {
    servers: "Loading your servers",
    connecting: "Connecting to server",
  },
};

export function launchWords(lang: string | undefined): LaunchWords {
  return lang?.toLowerCase().startsWith("pt") ? WORDS.pt : WORDS.en;
}

/** Progressive status while opening: servers while the session loads, connecting while the workspace loads. */
export function launchPhaseOf(input: { sessionPending: boolean; signedIn: boolean; orgLoading: boolean }): LaunchPhase {
  if (input.sessionPending) return "servers";
  if (input.signedIn && input.orgLoading) return "connecting";
  return "ready";
}
