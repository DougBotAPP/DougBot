import {
  type SidebarPins,
  useAgentGroups,
  useChannels,
  useDms,
  useSetSidebarView,
  useSidebarView,
} from "@dougbot/client";
import { listsAgent } from "@dougbot/client/lib/audience";
import { type PinKind, sidebarPins } from "@dougbot/client/lib/sidebar-view";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { useToast } from "@/ui";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";

/**
 * "Fixar no topo", the web sidebar's pins on the phone: the same per-person pins (`…/me/sidebar/view`), on top of
 * Conversas' Agentes, Canais and Pessoas and of Agentes' Livres. Day one, the person's own agents. The pinned rows keep
 * the order the person gave them on any device (`SidebarView.pinOrder`, the web's strip of faces), changed here by
 * "Mover para cima" / "Mover para baixo" (`move`).
 */
export function usePins(): {
  pins: SidebarPins;
  /** The person chose these pins (false: day one's default, the agents they made, nothing they did). */
  chosen: boolean;
  isPinned: (kind: PinKind, id: string) => boolean;
  toggle: (kind: PinKind, id: string) => void;
  /** The person's saved order (`SidebarView.pinOrder`), as `labHome` reads it. */
  pinOrder: readonly string[];
  /** Every pin as a conversation key, in that order (`pinnedOrder`). */
  order: string[];
  /** A pinned conversation to another place among every pin (`to`, as `movePin` takes it). */
  move: (key: string, to: number) => void;
} {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const { org } = useOrg();
  const meId = useMeId();
  const toast = useToast();
  const dir = useDirectory();
  const dms = useDms(orgId).data;
  const groups = useAgentGroups(orgId).data;
  const channels = useChannels(orgId).data;
  const view = useSidebarView(orgId);
  const setView = useSetSidebarView(orgId);
  return sidebarPins({
    view,
    setView,
    agents: dir.agents.filter((a) => listsAgent(org, a)),
    me: meId,
    dms,
    groups,
    people: [...dir.memberById.keys()],
    channels: channels?.filter((c) => c.isMember).map((c) => c.id),
    full: (kind) => toast({ title: t(`sidebarPins.full.${kind}`), icon: "pin" }),
  });
}
