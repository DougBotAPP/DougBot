import {
  type SidebarPins,
  useAgentGroups,
  useChannels,
  useDms,
  useSetSidebarView,
  useSidebarView,
} from "@dougbot/client";
import { listsAgent } from "@dougbot/client/lib/audience";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import {
  dayOnePins,
  movePin,
  type PinKind,
  pinKey,
  pinnedOrder,
  pinsOf,
  togglePin,
} from "@dougbot/client/lib/sidebar-view";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { useToast } from "@/ui";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";

const NO_PIN_ORDER: readonly string[] = [];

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
  const { dayOne, known } = useMemo(() => {
    const lastActive = new Map<string, string>();
    for (const d of dms ?? [])
      if (d.with.type === "agent" && d.lastMessage) lastActive.set(d.with.id, d.lastMessage.createdAt);
    const listed = dir.agents.filter((a) => listsAgent(org, a));
    const dayOne = meId
      ? dayOnePins(
          listed.filter((a) => !isRightHand(a)),
          meId,
          lastActive,
          groups,
        )
      : [];
    // A pin of something no longer in these lists holds no place.
    const known = {
      agents: listed.map((a) => a.id),
      channels: channels?.filter((c) => c.isMember).map((c) => c.id),
      people: [...dir.memberById.keys()],
    };
    return { dayOne, known };
  }, [dms, dir.agents, dir.memberById, org, meId, groups, channels]);
  const pins = useMemo(() => pinsOf(view, dayOne, known), [view, dayOne, known]);
  const pinOrder = view.pinOrder ?? NO_PIN_ORDER;
  const order = useMemo(() => pinnedOrder(pins, view.pinOrder), [pins, view.pinOrder]);
  return {
    pins,
    chosen: view.pins != null,
    isPinned: (kind, id) => pins[kind].includes(id),
    toggle: (kind, id) => {
      if (!togglePin(pins, kind, id)) {
        toast({ title: t(`sidebarPins.full.${kind}`), icon: "pin" });
        return;
      }
      const key = pinKey(kind, id);
      setView((now) => {
        const from = pinsOf(now, dayOne, known);
        // Taken off, it keeps no place in the order: pinned again it stands where a new pin does (the web's rule).
        return { ...now, pins: togglePin(from, kind, id) ?? from, pinOrder: now.pinOrder?.filter((k) => k !== key) };
      });
    },
    pinOrder,
    order,
    move: (key, to) => {
      if (!movePin(pins, view.pinOrder ?? [], key, to)) return;
      setView((now) => {
        const next = movePin(pinsOf(now, dayOne, known), now.pinOrder ?? [], key, to);
        return next ? { ...now, ...next } : now;
      });
    },
  };
}
