import type { ConnectionStatus } from "@dougbot/client";

/** Pure visibility and elapsed-time helpers for the header's inline reconnect pill (`HeaderStatusPill`). */

export interface HeaderStatusWords {
  reconnecting: string;
}

const WORDS: Record<"pt" | "en", HeaderStatusWords> = {
  pt: { reconnecting: "Reconectando" },
  en: { reconnecting: "Reconnecting" },
};

export function headerStatusWords(lang: string | undefined): HeaderStatusWords {
  return lang?.toLowerCase().startsWith("pt") ? WORDS.pt : WORDS.en;
}

/** Shows only when reconnecting after an open socket, never on the first cold connect. */
export function shouldShowReconnectPill(status: ConnectionStatus, everOpened: boolean): boolean {
  if (status === "reconnecting") return true;
  return everOpened && status === "connecting";
}

/** Formats non-negative elapsed seconds as `m:ss` (e.g. `0:01`, `1:05`). */
export function formatReconnectElapsed(seconds: number): string {
  const clean = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const mins = Math.floor(clean / 60);
  const secs = clean % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}
