import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { useCallback, useMemo, useState } from "react";
import { COMPACT_QUERY, DESKTOP_QUERY, useMediaQuery } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { STORAGE_KEYS, storage } from "@/lib/storage";

/** Under this, a DM's sidebar leaves the chat too little room beside it: it floats over the chat, closed at first. */
export const DM_SIDE_NARROW_QUERY = "(max-width: 1099px)";
export const DM_SIDE_WIDE_QUERY = "(min-width: 1100px)";

/**
 * A column on the right of a conversation: open by default at `openQuery`, closed below it, the person's last choice
 * in this workspace wins. A personal workspace starts it closed at every width (ADR 0159 §3): only a choice never
 * saved follows the mode, so a saved one (from either mode) still wins. At `sheetQuery` it isn't a column: it opens
 * over the conversation, and stays only until it closes. `opensByDefault`: what a choice never saved does at
 * `openQuery` instead (a live file's conversation opens by itself only once it has one, ADR 0199).
 */
export function useSideColumn(prefix: string, sheetQuery: string, openQuery: string, opensByDefault?: boolean) {
  const { org, me } = useOrg();
  const compact = useMediaQuery(sheetQuery);
  const desktop = useMediaQuery(openQuery);
  const key = `${prefix}.${me.user.id}.${org.id}`;
  // The key in the state: another workspace or person reads its own choice once and syncs state on key change.
  const [saved, setSaved] = useState(() => ({ key, value: storage.get(key) }));
  let value = saved.value;
  if (saved.key !== key) {
    value = storage.get(key);
    setSaved({ key, value });
  }
  const byDefault = desktop && (opensByDefault ?? !isPersonal(org));
  const column = !compact && (value === null ? byDefault : value === "1");
  const [sheet, setSheet] = useState(false);
  const toggle = useCallback(() => {
    if (compact) return setSheet((open) => !open);
    const next = column ? "0" : "1";
    storage.set(key, next);
    setSaved({ key, value: next });
  }, [compact, column, key]);
  const closeSheet = useCallback(() => setSheet(false), []);
  return useMemo(
    () => ({ open: compact ? sheet : column, column, sheet: compact && sheet, toggle, closeSheet, compact }),
    [compact, sheet, column, toggle, closeSheet],
  );
}

/**
 * A channel's members, as the header's toggle shows them: a column, or on a phone a sheet over the channel. Closed
 * until the person opens it (docs/adr/doug-0055-redesign-vidro.md: a group opens on its conversation alone).
 */
export const useMembersColumn = () => useSideColumn(STORAGE_KEYS.membersColumn, COMPACT_QUERY, DESKTOP_QUERY, false);

/** The sidebar of a DM with an agent: a column on a wide window, else floating over the chat. */
export const useDmSidebar = () => useSideColumn(STORAGE_KEYS.dmSidebar, DM_SIDE_NARROW_QUERY, DM_SIDE_WIDE_QUERY);
