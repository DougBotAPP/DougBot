import type { Agent, AgentGroup, Channel, Member, Organization, SidebarPins, SidebarView } from "@dougbot/client";
import { keys, useAgentGroups, useChannels, useDms, useSetSidebarView, useSidebarView } from "@dougbot/client";
import { hiddenAgentIds } from "@dougbot/client/lib/audience";
import { frontRow } from "@dougbot/client/lib/dm-tabs";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import {
  dayOnePins,
  movePin,
  type PinKind,
  type PinsChange,
  pinAt,
  pinKey,
  pinnedOrder,
  pinOfKey,
  pinsOf,
  SIDEBAR_PIN_LIMIT,
  SIDEBAR_VIEW_DEFAULT,
  togglePin,
  unpinKey,
} from "@dougbot/client/lib/sidebar-view";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import type { MenuEntry } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { useDirectory } from "./useDirectory";

const EMPTY_PINS: SidebarPins = { agents: [], channels: [], people: [] };
const EMPTY_DAY_ONE: readonly string[] = [];

type KnownPins = {
  agents: string[];
  channels: string[] | undefined;
  people: string[];
};

export interface DerivedSidebarPins {
  pins: SidebarPins;
  order: string[];
  known: KnownPins;
  getDayOne: () => string[];
}

type DmItem = Parameters<typeof frontRow>[0];

interface SidebarPinsCacheEntry {
  org: Organization;
  view: SidebarView;
  viewLoading: boolean;
  agents: readonly Agent[];
  members: readonly Member[];
  dms: readonly DmItem[] | undefined;
  groups: readonly AgentGroup[] | undefined;
  channels: readonly Channel[] | undefined;
  myUserId: string;
  derived: DerivedSidebarPins;
}

const sidebarPinsCache = new Map<string, SidebarPinsCacheEntry>();

/** Shared ref-keyed derivation so concurrent sidebar/menu callers compute pins and order once per input change. */
export function deriveSidebarPins(input: {
  org: Organization;
  view: SidebarView;
  viewLoading: boolean;
  agents: readonly Agent[];
  members: readonly Member[];
  dms: readonly DmItem[] | undefined;
  groups: readonly AgentGroup[] | undefined;
  channels: readonly Channel[] | undefined;
  myUserId: string;
}): DerivedSidebarPins {
  const prev = sidebarPinsCache.get(input.org.id);
  if (
    prev &&
    prev.org === input.org &&
    prev.view === input.view &&
    prev.viewLoading === input.viewLoading &&
    prev.agents === input.agents &&
    prev.members === input.members &&
    prev.dms === input.dms &&
    prev.groups === input.groups &&
    prev.channels === input.channels &&
    prev.myUserId === input.myUserId
  ) {
    return prev.derived;
  }

  const hidden = hiddenAgentIds(input.org, input.agents as Agent[]);
  const listed: Agent[] = [];
  const listedIds: string[] = [];
  for (const a of input.agents) {
    if (!hidden.has(a.id)) {
      listed.push(a);
      listedIds.push(a.id);
    }
  }

  let dayOneCache: string[] | null = null;
  const getDayOne = () => {
    if (dayOneCache !== null) return dayOneCache;
    const lastActive = new Map<string, string>();
    if (input.dms) {
      for (const dm of input.dms) {
        const row = frontRow(dm);
        if (row.with.type === "agent" && row.lastMessage) lastActive.set(row.with.id, row.lastMessage.createdAt);
      }
    }
    const eligible: Agent[] = [];
    for (const a of listed) {
      if (!isRightHand(a)) eligible.push(a);
    }
    dayOneCache = dayOnePins(eligible, input.myUserId, lastActive, input.groups);
    return dayOneCache;
  };

  let memberChannels: string[] | undefined;
  if (input.channels) {
    memberChannels = [];
    for (const c of input.channels) {
      if (c.isMember) memberChannels.push(c.id);
    }
  }
  const peopleIds: string[] = [];
  for (const m of input.members) peopleIds.push(m.userId);

  // A pin of something no longer in these lists holds no place.
  const known: KnownPins = {
    agents: listedIds,
    channels: memberChannels,
    people: peopleIds,
  };
  const pins = input.viewLoading
    ? EMPTY_PINS
    : pinsOf(input.view, input.view.pins ? EMPTY_DAY_ONE : getDayOne(), known);
  const order = pinnedOrder(pins, input.view.pinOrder);
  const derived: DerivedSidebarPins = { pins, order, known, getDayOne };

  if (sidebarPinsCache.size >= 8 && !sidebarPinsCache.has(input.org.id)) {
    const oldest = sidebarPinsCache.keys().next().value;
    if (oldest !== undefined) sidebarPinsCache.delete(oldest);
  }
  sidebarPinsCache.set(input.org.id, { ...input, derived });
  return derived;
}

/**
 * "Fixar no topo" (pins inside each sidebar section): what is pinned (on day one the person's own agents) and the menu
 * item that pins or unpins a row. Saved per person (`…/me/sidebar/view`). In the lab's sidebar the pinned are a strip
 * of faces in the person's own order (`order`), changed by `move`, `pinAt` and `unpin`.
 */
export function useSidebarPins() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const view = useSidebarView(org.id);
  // Until the person's own view arrives, nothing is pinned: never a day-one roster that the real one then replaces.
  // Read from the view itself (the query's default stands in until it comes), never from the cache outside a
  // subscription: the React Compiler keeps such a read, and the pins then never showed.
  const viewFailed = useQueryClient().getQueryState(keys.sidebarView(org.id))?.status === "error";
  const viewLoading = view === SIDEBAR_VIEW_DEFAULT && !viewFailed;
  const setView = useSetSidebarView(org.id);
  const dir = useDirectory(org.id);
  const dms = useDms(org.id).data;
  const groups = useAgentGroups(org.id).data;
  const channels = useChannels(org.id).data;
  const { pins, order, known, getDayOne } = deriveSidebarPins({
    org,
    view,
    viewLoading,
    agents: dir.agents,
    members: dir.members,
    dms,
    groups,
    channels,
    myUserId: me.user.id,
  });
  const full = (kind: PinKind) => toast.show(t(`sidebarPins.full.${kind}`), "info");
  const toggle = (kind: PinKind, id: string) => {
    if (!togglePin(pins, kind, id)) {
      full(kind);
      return;
    }
    const key = pinKey(kind, id);
    setView((now) => {
      const from = pinsOf(now, now.pins ? EMPTY_DAY_ONE : getDayOne(), known);
      // Taken off, it keeps no place in the strip's order: pinned again it stands where a new pin does.
      return { ...now, pins: togglePin(from, kind, id) ?? from, pinOrder: now.pinOrder?.filter((k) => k !== key) };
    });
  };
  /**
   * A change to the strip, made from the view as it is when it is saved: nothing is sent when it changes nothing, and
   * a list that holds the limit says so.
   */
  const change = (key: string, make: (pins: SidebarPins, order: readonly string[]) => PinsChange | "full" | null) => {
    const tried = make(pins, view.pinOrder ?? []);
    if (tried === "full") {
      const pin = pinOfKey(key);
      if (pin) full(pin.kind);
    }
    if (!tried || tried === "full") return;
    setView((now) => {
      const next = make(pinsOf(now, now.pins ? EMPTY_DAY_ONE : getDayOne(), known), now.pinOrder ?? []);
      return next && next !== "full" ? { ...now, ...next } : now;
    });
  };
  return {
    view,
    setView,
    pins,
    isPinned: (kind: PinKind, id: string) => pins[kind].includes(id),
    toggle,
    /** What is pinned, as conversation keys (`a:`, `p:`, `c:`) in the order the strip of faces shows them. */
    order,
    /** A pinned conversation to another place of the strip (`to`: where it stands once there, 0 first). */
    move: (key: string, to: number) => change(key, (p, o) => movePin(p, o, key, to)),
    /** A conversation pinned at a place of the strip; its list's limit is said when it has no room. */
    pinAt: (key: string, to: number) => change(key, (p, o) => pinAt(p, o, key, to)),
    /** A conversation off the pinned, the others where they are. */
    unpin: (key: string) => change(key, (p, o) => unpinKey(p, o, key)),
    /** Whether a conversation not pinned yet has room in its list. */
    hasRoom: (key: string) => {
      const pin = pinOfKey(key);
      return pin !== null && pins[pin.kind].length < SIDEBAR_PIN_LIMIT;
    },
    /** "Fixar no topo" / "Tirar do topo" for a row's menus. */
    entry: (kind: PinKind, id: string): MenuEntry => ({
      kind: "item",
      id: "pin",
      label: pins[kind].includes(id) ? t("sidebarPins.unpin") : t("sidebarPins.pin"),
      icon: "pin",
      run: () => toggle(kind, id),
    }),
  };
}
