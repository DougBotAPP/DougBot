import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { cardSendsMail } from "../lib/action-card-mail";
import { cardMailRows } from "../lib/action-cards";
import { sendsEmail } from "../lib/join-requests";
import { useAuthConfig } from "./boot-queries";
import { useApi } from "./context";
import { keys } from "./keys";
import type { WorkspaceActionCard } from "./types";

/**
 * What an applied card's emails didn't do (`cardMailRows`): for who may invite, as the invitations stand now, each with
 * its link; for everyone else, as the card recorded it. `workspaceUrl`: for someone a request let in.
 */
export function useCardMail(
  orgId: string,
  card: WorkspaceActionCard,
  viewer: { mayInvite: boolean; workspaceUrl: string },
) {
  const api = useApi();
  const on = viewer.mayInvite && cardSendsMail(card);
  const invitations = useQuery({
    queryKey: keys.allInvitations(orgId),
    queryFn: () => api.orgs.allInvitations(orgId),
    enabled: on,
    staleTime: 30_000,
  });
  const emails = sendsEmail(useAuthConfig().data);
  const invitationsData = invitations.data;
  const invitationsFetching = invitations.isFetching;
  // While it is read again, an invitation just made may be missing from it: the card's own record says meanwhile.
  return useMemo(() => {
    const live =
      on && invitationsData && !invitationsFetching
        ? { invitations: invitationsData, emails, workspaceUrl: viewer.workspaceUrl }
        : undefined;
    return cardMailRows(card, live);
  }, [card, on, invitationsData, invitationsFetching, emails, viewer.workspaceUrl]);
}
