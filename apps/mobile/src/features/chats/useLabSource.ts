import { canTalk } from "@dougbot/client/lib/audience";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { useMemo } from "react";
import { useOrg } from "@/providers/org";
import { useDirectory, useMeId } from "../shared/hooks";
import { useConversations } from "../shared/queries";
import { agentStarters, withoutQuietGeneral, withRightHand } from "./logic";

/**
 * Whether the lists leave a quiet #general out (ADR 0159): in a personal workspace while its person is the only member
 * (or while the members load), as the web's sidebar. With family in it, #general shows.
 */
export function useHidesQuietGeneral(): boolean {
  const { org } = useOrg();
  const meId = useMeId();
  const { memberById } = useDirectory();
  return isPersonal(org) && ![...memberById.keys()].some((id) => id !== meId);
}

/**
 * Every conversation the lab's list can show (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26), before its
 * rules order it (`labHome`): the conversations with the right hand among them (ADR 0137), the hidden agents' and a
 * quiet #general left out, then a row to start one with each agent that has none yet. Conversas and the screen that
 * chooses a category's conversations read the same list, so a category offers exactly what the list shows.
 */
export function useLabSource() {
  const dir = useDirectory();
  const list = useConversations();
  const { hidden } = list;
  const hideGeneral = useHidesQuietGeneral();
  const rightHand = rightHandOf(dir.agents);
  const pinned = rightHand && canTalk(rightHand) ? rightHand : undefined;
  const allRows = useMemo(() => withRightHand(list.rows, pinned), [list.rows, pinned]);
  const starters = useMemo(() => agentStarters(dir.agents, hidden), [dir.agents, hidden]);
  const source = useMemo(
    () => [
      ...withoutQuietGeneral(allRows, hideGeneral).filter(
        (r) => !(r.kind === "dm" && r.with.type === "agent" && hidden.has(r.with.id)),
      ),
      ...starters,
    ],
    [allRows, hideGeneral, hidden, starters],
  );
  return { dir, list, hideGeneral, pinnedId: pinned?.id, allRows, starters, source };
}
