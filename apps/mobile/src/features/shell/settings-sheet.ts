import type { OrgSummary } from "@dougbot/client";
import { showsAdvanced } from "@dougbot/client/lib/simple-mode";

/**
 * The settings sheet's rules (rule 4 of the redesign), pure so they are unit-tested. The workspace's simple sections
 * are the sheet's "Pessoas e agentes", "Apps conectados" and "IA e plano" (`members`, `connectors`, `usage`); "Sua
 * conta" and "Geral" are the sheet's own rows. Only the sections this person may open show.
 */
export const SHEET_SECTIONS = ["members", "connectors", "usage"] as const;

export function sheetSections<T extends { id: string }>(main: readonly T[]): T[] {
  return SHEET_SECTIONS.flatMap((id) => main.filter((s) => s.id === id));
}

/** "Desenvolvedor" shows while Modo Dev is on (`chatPrefs.advanced`), and always on a server that can't keep it. */
export const devSectionShown = (org: Pick<OrgSummary, "chatPrefs"> | null | undefined) => showsAdvanced(org);
