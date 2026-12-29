import { type Agent, useAgentsAccess as useAccessTrees, useMembers } from "@dougbot/client";
import {
  resourceName,
  useConnectedById as useItems,
  useSetLevels as useLevels,
} from "@dougbot/client/lib/use-access-levels";

export { resourceName };

import { isSolo, othersHere } from "@dougbot/client/lib/personal-view";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { useOrg } from "@/providers/org";
import { useMeId, useOrgId } from "../shared/hooks";

/** The web's settings hooks (`AccessLevels.tsx`, `useAgentsAccess`), on the phone. */

/**
 * A personal workspace's view (ADR 0159): whether it is personal, how many other people are members (undefined while
 * the list loads) and `solo`, personal with nobody else in it yet. A control leaves the screen while solo only when it
 * still holds its default, and while the list loads the full control shows, so nothing hides and then comes back for
 * a family member. Read it for what is in sight, never to refuse anything.
 */
export function usePersonalView() {
  const { orgId, org } = useOrg();
  const members = useMembers(orgId).data;
  const meId = useMeId();
  const others = members && meId ? othersHere(members, meId) : undefined;
  return { personal: isPersonal(org), others, solo: isSolo(org, others) };
}

export function useAgentsAccess(agents: Agent[], enabled = true) {
  return useAccessTrees(useOrgId(), agents, enabled);
}

export const useConnectedById = () => useItems(useOrgId());
export const useSetLevels = () => useLevels(useOrgId());

export { useStepText } from "@dougbot/client/lib/step-text";
