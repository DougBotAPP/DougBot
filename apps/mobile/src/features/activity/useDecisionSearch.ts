import { useOpenProposals, useProposals } from "@dougbot/client";
import { useMemo } from "react";
import { decisionSearch } from "./decisions";

/**
 * Procurar on Decisões, over the titles of the proposals behind the notices. What waits is found in the open ones,
 * already here for the page; a finished notice's proposal is decided, so the whole list (every text, before and after)
 * is read only while someone searches the history.
 */
export function useDecisionSearch(orgId: string, query: string, inHistory: boolean) {
  const open = useOpenProposals(orgId).data;
  const all = useProposals(orgId, { enabled: inHistory && Boolean(query.trim()) }).data;
  return useMemo(() => decisionSearch(query, [...(all ?? []), ...(open ?? [])]), [query, all, open]);
}
