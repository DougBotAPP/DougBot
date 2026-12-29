/*
 * The lab's shape for the workspace (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26, and the list's clean pass
 * of its addendum 2026-12-08): on the left one list of conversations (the workspace's switcher with a quiet "+" and the
 * toggle on its line; Todas, Não lidas and the person's categories as words, the search a glyph at their end that opens
 * a field in their place; the Doug alone and large on top, in a line with what it last said; what the person pinned as
 * a strip of faces under it; then everything by its last message, each row a face, a name, a time and a last line);
 * on the right a slim rail of pages, the person's face at its foot. Every person gets it, Modo Dev or not; only a
 * server from before the choice keeps the full sidebar (`Sidebar.tsx`, `labShape`). Nothing here reads or changes
 * anything new: it draws the lists the app already loads.
 */

import type { Agent, Channel, DirectMessage, Member, SidebarFolder, SidebarView } from "@dougbot/client";
import {
  RECENT_PREFETCH,
  reviewFeedRows,
  runningAgents,
  useAgentGroups,
  useAgentStatuses,
  useAllAgents,
  useChannels,
  useDms,
  useNotificationCount,
  usePrefetchMessages,
  usePrefetchRecent,
  useSidebarUsage,
  useSidebarView,
  useVideoReviews,
  useWhatsApp,
} from "@dougbot/client";
import { canTalk, hiddenAgentIds } from "@dougbot/client/lib/audience";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { frontRow } from "@dougbot/client/lib/dm-tabs";
import { rowTime } from "@dougbot/client/lib/format";
import { GROUP_MARK } from "@dougbot/client/lib/group-faces";
import {
  addFolder,
  arrangementOf,
  byFolder,
  byKind,
  bySector,
  type ConversationKey,
  type ConversationKind,
  chatList,
  deleteFolder,
  FOLDER_NAME_MAX,
  folderOf,
  folderPart,
  groupsFirst,
  inPartOrder,
  kindOfKey,
  LIST_GROUPINGS,
  type ListArrangement,
  type Listed,
  type ListGrouping,
  movePart,
  moveToFolder,
  PINS_LOOKS,
  type PinsLook,
  renameFolder,
  sectorFolders,
  sectorOfTab,
  sectorPart,
  sectorsWith,
  sectorTab,
  setFolderItems,
} from "@dougbot/client/lib/lab-list";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import { railDefault, railSplit } from "@dougbot/client/lib/rail-pages";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { pinOfKey, placeAmong } from "@dougbot/client/lib/sidebar-view";
import { devModeOn } from "@dougbot/client/lib/simple-mode";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import { whatsappMine, whatsappShown, whatsappWaiting } from "@dougbot/client/lib/whatsapp-shown";
import {
  Avatar,
  Button,
  Checkbox,
  CountBadge,
  CountChip,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  DougMark,
  EDGE_ROOM,
  Field,
  Icon,
  type IconName,
  Input,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuSeparator,
  MenuSub,
  SectorMark,
  Skeleton,
  TIP_GAP,
  TIP_HOLD_MS,
  TIP_HOLD_SLOP,
  useAfterSkeleton,
} from "@dougbot/ui";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type CSSProperties,
  type KeyboardEvent,
  lazy,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { useDirectory } from "@/hooks/useDirectory";
import { frontDmTab } from "@/hooks/useDmTabs";
import { useMoveAgent } from "@/hooks/useMoveAgent";
import { useAgentPresence, usePersonPresence } from "@/hooks/usePresence";
import { useSidebarPins } from "@/hooks/useSidebarPins";
import { type SectionId, useSidebarSections } from "@/hooks/useSidebarSections";
import { useUnreadTitle } from "@/hooks/useUnreadTitle";
import { useAfterBoot } from "@/lib/after-boot";
import { type MenuEntry, openContextMenu } from "@/lib/context-menu";
import { inDesktopApp } from "@/lib/desktop-env";
import { entityMenu } from "@/lib/entity-menu";
import { markOpen } from "@/lib/perf";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { useStreamsStructural } from "@/realtime/context";
import { AgentAvatar } from "../AgentAvatar";
import { useLocalAppsWords } from "../local-apps/words";
import { useMarketplaceWords } from "../marketplace/words";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "../NavDrawer";
import { useNewAgent } from "../new-agent/NewAgentDialog";
import { UsageBadge } from "../UsageLine";
import { previewBodyCached } from "./preview-cache";

const LazyNewChannelDialog = lazy(() => import("../NewChannelDialog").then((m) => ({ default: m.NewChannelDialog })));

const LazyWhatsAppParts = lazy(() => import("./WhatsAppParts").then((m) => ({ default: m.WhatsAppParts })));

import { AccountMenu, MenuWorkspaces } from "../AccountMenu";
import { useOrg } from "../org-context";
import { ChannelPhoto } from "../ProfilePhoto";
import { openPalette, openRailSetup, useSidebarCollapsed } from "../shell-events";
import { useHiddenTools, useHomeWidgetsOn, useLocalAppsOn, useMediaOn, usePortalOn } from "../sidebar-setup-hooks";
import { UpdatesPanel, useUnseenUpdates, useUpdatesWords } from "../updates/UpdatesPanel";
import { useReviewWords } from "../video-review/words";
import { WhatsAppMark } from "../whatsapp/WhatsAppMark";
import { ConversationsGhost, ConversationsLoading, GHOST_NAMES } from "./ConversationsGhost";
import { useCustomLayout } from "./custom-layout";
import { ColumnGrip, EditablePages, LayoutEditor, LayoutNotice } from "./LayoutEditor";
import { useSlidingIndicator, useSpecularPointer } from "./lab-motion";
import { attachPartDrag, type PartDrag, type PartDragOptions } from "./part-drag";
import { RAIL_KEYS, RailCaption, RailLabel } from "./RailLabel";
import { RailSetupDialog } from "./RailSetup";
import { RailUsage } from "./RailUsage";
import { RailWallet } from "./RailWallet";
import { railClass } from "./rail-class";
import { attachSideDrag, type SideDrag, type SideDragOptions } from "./side-drag";

/** What the list shows: everything, or one kind. */
type Kind = "all" | "agents" | "people" | "groups";
const KINDS: readonly Kind[] = ["all", "agents", "people", "groups"];

/** One conversation of the list: an agent, a person or a group, with where it opens and what it last said. */
interface Row extends Listed {
  kind: "agent" | "person" | "group";
  line: string | null;
  unread: number;
  /** Mentions of me (a group's): the red count. A DM's unread messages are all for me. */
  calls: boolean;
  channelId: string | null;
  /** The agent's tab ("+") in front with something unread: pressing the row opens it. */
  unreadTab?: string | null;
  agent?: Agent;
  member?: Member;
  channel?: Channel;
  /** The Doug (the right hand, ADR 0137): alone and large on top of the list. */
  doug?: boolean;
}

/** How far the tabs' strip fades on a side with more (`.lab-side__tablist[data-more-*]`, the same 32 px). */
const TAB_FADE = 32;

/** Which pins list holds a row (`SidebarView.pins`). */
const PIN_KIND = { agent: "agents", person: "people", group: "channels" } as const;
const idOfKey = (key: string) => key.slice(2);

/** A drag's answers until the sidebar's own are in place (its first layout effect): nothing moves. */
const NO_DRAG: SideDragOptions = {
  hasRoom: () => false,
  label: () => "",
  onMove: () => {},
  onPin: () => {},
  onUnpin: () => {},
};

/** A row pressed: an agent's tab with something unread comes to the front, as the row said it. */
function openRow(r: Row, userId: string, orgId: string) {
  if (!r.channelId) return;
  markOpen(r.unreadTab ?? r.channelId);
  if (r.unreadTab) frontDmTab(userId, orgId, r.channelId, r.unreadTab);
}

/** What a category dialog is for: a new one (with a conversation to put in it), or renaming one. */
/** A part's id, as `section[data-part]` says it (`ListPartOf.id`). */
const PINNED_PART = "lab:pinned" satisfies SectionId;
const FOLDER_PART = folderPart("");
const SECTOR_PART = sectorPart("");
const REST_PART = "lab:rest" satisfies SectionId;
const KIND_PART = "lab:kind:";

/** A part drag's answers until the sidebar's own are in place: nothing is taken. */
const NO_PART_DRAG: PartDragOptions = { accepts: () => false, ordered: () => false, onDrop: () => {} };

type FolderDialog = { mode: "new"; key?: ConversationKey } | { mode: "rename"; folder: SidebarFolder };

export { ConversationsGhost, ConversationsLoading };

/** The conversations, left of the page: the lab's sidebar. */
export function LabSidebar() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const router = useRouter();
  const warmedDesktopForRef = useRef<string | null>(null);
  const dir = useDirectory(orgId);
  const dmsQuery = useDms(orgId);
  const channelsQuery = useChannels(orgId);
  const dms = dmsQuery.data ?? [];
  const channels = channelsQuery.data ?? [];
  // The list's first load: its shapes stand in its place (never "nothing here" before anything came), and the rows
  // fade up over them when they arrive.
  const listLoading =
    useAllAgents(orgId).data === undefined || dmsQuery.data === undefined || channelsQuery.data === undefined;
  const listArrived = useAfterSkeleton(listLoading);
  const prefetch = usePrefetchMessages(orgId);
  const booted = useAfterBoot();
  usePrefetchRecent(orgId, RECENT_PREFETCH, { enabled: booted });
  const hidden = useMemo(() => hiddenAgentIds(org, dir.agents), [org, dir.agents]);
  useUnreadTitle(orgId, hidden);
  const drawer = useNavDrawer();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  useSpecularPointer(!compact && !inDesktopApp() && !simpleModeOf(org.chatPrefs));
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  // The search is a glyph at the tabs' end until asked for, then a field in the tabs' place (the owner, 8 December
  // 2026). Closing it clears what was typed and filtered, so nothing narrows the list out of sight.
  const [searching, setSearching] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const closeSearch = () => {
    setSearching(false);
    setQuery("");
    setKind("all");
  };
  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching]);
  // The tab over the list: Todas, Não lidas, or one of the person's categories (its id).
  const [tab, setTab] = useState<string>("all");
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
  const newAgent = useNewAgent();
  const hiddenTools = useHiddenTools();
  const { view, setView, toggle, order, move, pinAt, unpin, hasRoom } = useSidebarPins();
  const folders = view.folders ?? [];
  // The team's sectors (agent groups, ADR 0083): tabs after Não lidas and, on Todas, parts of the list that close
  // (issue #486). The same for everyone; a closed one stays closed for this person (`useSidebarSections`).
  const groups = useAgentGroups(orgId).data ?? [];
  const parts = useSidebarSections(me.user.id, orgId);
  const [arrangement, arrange] = useArrangement(me.user.id, orgId);
  // A row held to go to another part (`part-drag.ts`): meanwhile every part that could take it shows, empty or not.
  const [holding, setHolding] = useState(false);
  const moveAgent = useMoveAgent(groups);
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));
  // A search looks through every conversation, whatever tab was open: the tabs are out of sight while it is, and the
  // one that was open comes back when it closes. A category's tab whose category went (deleted here or on another
  // device) falls back to Todas.
  const openFolder =
    searching || tab === "all" || tab === "unread" ? null : (folders.find((f) => f.id === tab) ?? null);
  const unreadOnly = !searching && tab === "unread";
  const folderNames = [...groups, ...folders].map((f) => f.name).join("\n");
  // Past the width the tabs scroll sideways: a soft fade on the side that has more, so no tab ends cut hard.
  const tabsRef = useRef<HTMLDivElement>(null);
  const [tabsMore, setTabsMore] = useState({ start: false, end: false });
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again only when the tabs themselves change, or come back from under the search.
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const read = () => {
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setTabsMore((now) => (now.start === start && now.end === end ? now : { start, end }));
    };
    read();
    el.addEventListener("scroll", read, { passive: true });
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    watch?.observe(el);
    return () => {
      el.removeEventListener("scroll", read);
      watch?.disconnect();
    };
  }, [folderNames, searching]);
  // The chosen tab stays whole in sight, clear of the fade on either side: opening a category brings its "…" to the
  // row's end, which takes that room from the strip, and a tab chosen half out of sight comes all the way in. The
  // strip alone is moved, never whatever else scrolls around it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at again when the choice or the tabs change.
  useLayoutEffect(() => {
    const el = tabsRef.current;
    const chosen = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!el || !chosen) return;
    const strip = el.getBoundingClientRect();
    const box = chosen.getBoundingClientRect();
    const before = box.left - strip.left - TAB_FADE;
    const after = box.right - strip.right + TAB_FADE;
    if (before < 0) el.scrollLeft += before;
    else if (after > 0) el.scrollLeft += after;
  }, [tab, folderNames, searching]);

  // One row per person or agent, which speaks of the conversation in front: an agent's tabs count (doug-0056).
  const dmOf = new Map(dms.map((d) => [d.with.id, frontRow(d)]));
  const dmChannels = new Set(dms.map((d) => d.channelId));
  const rightHand = dir.agents.find((a) => isRightHand(a) && a.canTalk !== false);
  const dmLine = (d: Pick<DirectMessage, "lastMessage"> | undefined) =>
    d?.lastMessage
      ? previewBodyCached(t, i18n.language, d.lastMessage.body, d.lastMessage.meta ?? null, d.lastMessage.mediaKind)
      : null;

  const agentRows: Row[] = dir.agents
    .filter((a) => canTalk(a) && !hidden.has(a.id))
    .map((a) => {
      const d = dmOf.get(a.id);
      return {
        key: `a:${a.id}` as const,
        kind: "agent",
        // A team's names in capitals ("SONY") read as names here, as everywhere (`shownName`).
        name: shownName(a.name),
        at: d?.lastMessage?.createdAt ?? null,
        // With nothing said yet, the line is its role (`ConversationRow`): no tag beside the name.
        line: dmLine(d),
        unread: d?.unread ?? 0,
        calls: true,
        channelId: d?.base ?? null,
        unreadTab: d && d.unread > 0 && d.channelId !== d.base ? d.channelId : null,
        agent: a,
        doug: a === rightHand,
      };
    });
  const personRows: Row[] = dms.flatMap((d) => {
    const member = d.with.type === "person" ? dir.memberById.get(d.with.id) : undefined;
    if (!member || member.userId === me.user.id) return [];
    return [
      {
        key: `p:${member.userId}` as const,
        kind: "person" as const,
        name: member.name,
        at: d.lastMessage?.createdAt ?? d.openedAt ?? null,
        line: dmLine(d),
        unread: d.unread,
        calls: true,
        channelId: d.channelId,
        member,
      },
    ];
  });
  const firstAgentId = agentRows[0]?.agent?.id;
  const firstPersonId = personRows[0]?.member?.userId;
  useEffect(() => {
    if (!inDesktopApp() || (!firstAgentId && !firstPersonId) || warmedDesktopForRef.current === orgId) return;
    warmedDesktopForRef.current = orgId;
    let alive = true;
    let stop: (() => void) | undefined;
    void import("@/lib/desktop").then((m) => {
      if (!alive) return;
      stop = m.scheduleWarmDesktopDmRoutes(router, orgId, firstAgentId, firstPersonId);
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, [orgId, router, firstAgentId, firstPersonId]);
  const groupRows: Row[] = channels
    .filter((c) => c.isMember && !dmChannels.has(c.id))
    .map((c) => ({
      key: `c:${c.id}` as const,
      kind: "group",
      name: channelTitle(c),
      at: c.lastMessage?.createdAt ?? null,
      line: c.lastMessage
        ? [
            c.lastMessage.authorName,
            previewBodyCached(
              t,
              i18n.language,
              c.lastMessage.preview,
              c.lastMessage.meta ?? null,
              c.lastMessage.mediaKind,
            ),
          ]
            .filter(Boolean)
            .join(": ")
        : c.topic || null,
      unread: looksUnread(c) ? (c.unreadCount ?? 0) : 0,
      calls: (c.mentionCount ?? 0) > 0,
      channelId: c.id,
      channel: c,
    }));

  // A sector's tab and part only where the person sees one of its agents. A sector's tab gone (deleted, or its agents
  // hidden) falls back to Todas, as a category's does.
  const sectors = sectorsWith(groups, agentRows);
  const shownSectorId = searching ? null : sectorOfTab(tab);
  const openSector = shownSectorId ? (sectors.find((g) => g.id === shownSectorId) ?? null) : null;
  const atWork = useAtWork(orgId);

  const q = query.trim().toLocaleLowerCase(i18n.language);
  const ofKind = (r: Row) =>
    kind === "all" ||
    (kind === "agents" && r.kind === "agent") ||
    (kind === "people" && r.kind === "person") ||
    (kind === "groups" && r.kind === "group");
  const keep = (r: Row) =>
    ofKind(r) && (!q || r.name.toLocaleLowerCase(i18n.language).includes(q)) && (!unreadOnly || r.unread > 0);
  const everyRow = [...agentRows, ...personRows, ...groupRows];
  const rows = everyRow.filter(keep);
  // The person's WhatsApp numbers as parts of the list, once they ask for them (docs/adr/doug-0227-sidebar-choices.md).
  const whatsappOn = Boolean(view.whatsapp) && !hiddenTools.includes("whatsapp");
  const whatsapp = useWhatsApp(orgId, whatsappOn).data;
  const numbers = whatsappOn ? whatsappMine(whatsapp) : [];
  const unreadCount =
    everyRow.filter((r) => r.unread > 0).length + numbers.reduce((n, a) => n + (a.unreadChats ?? 0), 0);
  // The sections' use today: each folder's and sector's conversations' channels, one read for the whole list.
  const channelOf = new Map<string, string>(
    everyRow.flatMap((r) => (r.channelId ? [[r.key, r.channelId] as const] : [])),
  );
  const usageSections = [
    ...sectors.map((g) => ({
      key: `sector:${g.id}`,
      channelIds: g.agentIds.flatMap((id) => {
        const channelId = channelOf.get(`a:${id}`);
        return channelId ? [channelId] : [];
      }),
    })),
    ...folders.map((f) => ({
      key: `folder:${f.id}`,
      channelIds: f.items.flatMap((key) => {
        const channelId = channelOf.get(key);
        return channelId ? [channelId] : [];
      }),
    })),
  ].filter((section) => section.channelIds.length > 0);
  const sectionUsage = useSidebarUsage(orgId, usageSections);
  const usageOf = (key: string) => sectionUsage.data?.sections.find((s) => s.key === key)?.usage;
  // In the person's own order (`pinnedOrder`): the strip, the pinned on top of another tab and the collapsed rail
  // all stand in it.
  const pinnedKeys = new Set<string>(order);
  // One list as WhatsApp's (the owner, 29 November 2026): the Doug alone and large on top of Todas, then the pinned,
  // then everything by its last message, newest first, with no sections. A category is a tab: its rows alone.
  const doug = !unreadOnly && !openFolder && !openSector ? rows.find((r) => r.doug) : undefined;
  const listed = chatList(
    rows.filter((r) => r !== doug),
    pinnedKeys,
    openSector ? sectorFolders([openSector]) : folders,
    openFolder?.id ?? (openSector ? sectorTab(openSector.id) : null),
  );
  // Todas at rest stands as the person chose (`ListArrangement`, docs/adr/doug-0045-simple-mode.md addendum
  // 2026-12-18): what they pinned on top as rows with its name (or, chosen, the strip of faces under the Doug of the
  // owner's 8 December 2026), then the list in their categories and the team's sectors, by kind, or as one list.
  // Wherever a name is being looked for (a search, a filter, Não lidas, a category) the pinned are rows on top, closed
  // by one hairline where others follow.
  const atRest = !unreadOnly && !openFolder && !openSector && !q && kind === "all";
  const grouping: ListGrouping = atRest ? arrangement.group : "none";
  const stripOn = atRest && arrangement.pins === "faces";
  const apart = pinsApart(listed, pinnedKeys);
  const strip = stripOn ? apart.pinned : [];
  // In parts the pinned are a part of their own; in one list they stay rows on top of it.
  const pinnedPart = !stripOn && grouping !== "none" ? apart.pinned : [];
  const inList = stripOn || grouping !== "none" ? apart.rest : listed;
  const pinnedOnTop = stripOn || grouping !== "none" || apart.rest.length === 0 ? 0 : apart.pinned.length;
  // A long team's sectors start closed, as the full sidebar's did; closed, a part still says who works and how much
  // is unread in it (issue #486).
  const partsOpen = agentRows.length <= 12;
  const managesAgents = can(org, "manage_agents");
  const kindMark: Record<ConversationKind, IconName> = { agents: "agent", people: "person", groups: "channel" };
  const listParts: ListPartOf[] = [];
  if (grouping === "category") {
    // While a row is held, an empty category is somewhere to let it go, and so is a sector of no agent here for who
    // moves agents between sectors.
    const filed = byFolder(inList, folders);
    const grouped = bySector(filed.rest, holding && managesAgents ? groups : sectors);
    const inFolders = holding
      ? folders.map((f) => ({ folder: f, rows: filed.folders.find((x) => x.folder.id === f.id)?.rows ?? [] }))
      : filed.folders;
    const inSectors =
      holding && managesAgents
        ? groups.map((g) => ({ sector: g, rows: grouped.sectors.find((x) => x.sector.id === g.id)?.rows ?? [] }))
        : grouped.sectors;
    for (const { folder: f, rows: inFolder } of inFolders)
      listParts.push({
        id: folderPart(f.id),
        label: f.name,
        mark: <Icon name="folder" className="lab-side__part-rest" />,
        rows: inFolder,
        byDefault: true,
        entries: () => [
          ...folderEntries(f, orderEntries(folderPart(f.id))),
          { kind: "separator" },
          ...partEntries(null),
        ],
      });
    for (const { sector: g, rows: inSector } of inSectors)
      listParts.push({
        id: sectorPart(g.id),
        label: g.name,
        mark: <SectorMark group={g} />,
        rows: inSector,
        byDefault: partsOpen,
        entries: () => partEntries(g.name, orderEntries(sectorPart(g.id))),
      });
    // In the person's own order (addendum 2026-12-25), the tabs' too.
    listParts.splice(0, listParts.length, ...inPartOrder(listParts, (p) => p.id, view.partOrder));
    if (listParts.length > 0 || pinnedPart.length > 0)
      listParts.push({
        id: REST_PART,
        label: t("lab.sectors.rest"),
        rows: grouped.rest,
        byDefault: true,
        entries: () => partEntries(t("lab.sectors.rest")),
      });
  } else if (grouping === "kind") {
    for (const { kind: k, rows: ofThisKind } of byKind(inList))
      listParts.push({
        id: `lab:kind:${k}`,
        label: t(`lab.kinds.${k}`),
        mark: <Icon name={kindMark[k]} className="lab-side__part-rest" />,
        rows: ofThisKind,
        byDefault: true,
        entries: () => partEntries(t(`lab.kinds.${k}`)),
      });
  }
  if ((pinnedPart.length > 0 || holding) && listParts.length > 0)
    listParts.unshift({
      id: PINNED_PART,
      label: t("lab.pinned"),
      mark: <Icon name="pin" className="lab-side__part-rest" />,
      rows: pinnedPart,
      byDefault: true,
      entries: () => partEntries(t("lab.pinned")),
    });
  const shownParts = listParts.filter((p) => p.rows.length > 0 || holding);
  const inParts = shownParts.length > 0;
  const partIds: SectionId[] = shownParts.map((p) => p.id);
  // The categories and the sectors move among themselves, by their title (`part-drag.ts`) or by their menu.
  const moving = partIds.filter((id) => id.startsWith(FOLDER_PART) || id.startsWith(SECTOR_PART));
  const orderPart = (id: string, to: number) => {
    const next = (now: SidebarView) =>
      movePart(
        inPartOrder(
          [...(now.folders ?? []).map((f) => folderPart(f.id)), ...groups.map((g) => sectorPart(g.id))],
          (x) => x,
          now.partOrder,
        ),
        moving,
        id,
        to,
      );
    if (!next(view)) return;
    setView((now) => {
      const partOrder = next(now);
      return partOrder ? { ...now, partOrder } : now;
    });
  };
  const orderEntries = (id: SectionId): MenuEntry[] => {
    const at = moving.indexOf(id);
    if (at < 0 || moving.length < 2) return [];
    return [
      {
        kind: "item",
        id: "part-up",
        label: t("sidebarPins.moveUp"),
        icon: "chevronUp",
        disabled: at === 0,
        run: () => orderPart(id, at - 1),
      },
      {
        kind: "item",
        id: "part-down",
        label: t("sidebarPins.moveDown"),
        icon: "chevronDown",
        disabled: at === moving.length - 1,
        run: () => orderPart(id, at + 1),
      },
    ];
  };
  const arrangeEntries = (): MenuEntry[] => [
    { kind: "separator" },
    { kind: "header", label: t("lab.arrange.groupBy") },
    ...LIST_GROUPINGS.map(
      (g): MenuEntry => ({
        kind: "item",
        id: `group-${g}`,
        label: t(`lab.arrange.group.${g}`),
        icon: arrangement.group === g ? "check" : undefined,
        disabled: arrangement.group === g,
        run: () => arrange({ group: g }),
      }),
    ),
    { kind: "header", label: t("lab.pinned") },
    ...PINS_LOOKS.map(
      (look): MenuEntry => ({
        kind: "item",
        id: `pins-${look}`,
        label: t(`lab.arrange.pins.${look}`),
        icon: arrangement.pins === look ? "check" : undefined,
        disabled: arrangement.pins === look,
        run: () => arrange({ pins: look }),
      }),
    ),
  ];
  const partEntries = (label: string | null, order: MenuEntry[] = []): MenuEntry[] => [
    ...(label ? ([{ kind: "header", label }] satisfies MenuEntry[]) : []),
    ...order,
    ...(order.length > 0 ? ([{ kind: "separator" }] satisfies MenuEntry[]) : []),
    {
      kind: "item",
      id: "parts-close",
      label: t("sidebarAgents.collapseAll"),
      icon: "chevronUp",
      run: () => parts.setAll(partIds, false),
    },
    {
      kind: "item",
      id: "parts-open",
      label: t("sidebarAgents.expandAll"),
      icon: "chevronDown",
      run: () => parts.setAll(partIds, true),
    },
    ...(managesAgents
      ? ([
          { kind: "separator" },
          {
            kind: "item",
            id: "sectors-edit",
            label: t("lab.sectors.edit"),
            icon: "layers",
            run: () => void navigate({ to: "/org/$orgId/team", params: { orgId }, search: { view: "sectors" } }),
          },
        ] satisfies MenuEntry[])
      : []),
    ...arrangeEntries(),
  ];
  // The pinned the person sees in their order (the strip's faces or the Fixadas part's rows), and a place among them
  // as a place among every pin: one with no conversation to show keeps its own (`placeAmong`).
  const shownPins = (stripOn ? strip : pinnedPart).map((r) => r.key);
  const movePinned = (key: string, to: number) => move(key, placeAmong(order, shownPins, key, to));
  // On Todas at rest and among what is unread: never where a name is looked for, nor in a category.
  const shownNumbers = atRest
    ? numbers
    : unreadOnly && !q && kind === "all"
      ? numbers.filter((a) => (a.unreadChats ?? 0) > 0)
      : [];
  const whatsappParts = shownNumbers.length > 0 && (
    <Suspense fallback={null}>
      <LazyWhatsAppParts accounts={shownNumbers} unreadOnly={unreadOnly} parts={parts} />
    </Suspense>
  );
  const nothing = !doug && listed.length === 0 && shownNumbers.length === 0;
  const emptyWords =
    openFolder && !q && kind === "all"
      ? t("lab.folders.empty")
      : unreadOnly && !q
        ? t("lab.noUnread")
        : t("lab.noMatch");

  const rowMenu = (r: Row) => {
    const inFolder = folderOf(folders, r.key);
    const pinned = pinnedKeys.has(r.key);
    return (
      <>
        <MenuItem icon="pin" onSelect={() => toggle(PIN_KIND[r.kind], idOfKey(r.key))}>
          {pinned ? t("sidebarPins.unpin") : t("sidebarPins.pin")}
        </MenuItem>
        <MenuSub icon="folder" label={t("lab.folders.moveTo")}>
          {folders.map((f) => (
            <MenuItem
              key={f.id}
              icon="folder"
              disabled={inFolder?.id === f.id}
              onSelect={() => setFolders((now) => moveToFolder(now, r.key, f.id))}
            >
              {f.name}
            </MenuItem>
          ))}
          {folders.length > 0 && <MenuSeparator />}
          <MenuItem icon="folderPlus" onSelect={() => setFolderDialog({ mode: "new", key: r.key })}>
            {t("lab.folders.new")}
          </MenuItem>
        </MenuSub>
        {inFolder && (
          <MenuItem icon="close" onSelect={() => setFolders((now) => moveToFolder(now, r.key, null))}>
            {t("lab.folders.takeOut", { name: inFolder.name })}
          </MenuItem>
        )}
        {sectorChoices(r).length > 0 && (
          <MenuSub icon="layers" label={t("lab.sectors.moveTo")}>
            {sectorChoices(r).map((c) => (
              <MenuItem key={c.id} icon={c.icon} disabled={c.disabled} onSelect={c.run}>
                {c.label}
              </MenuItem>
            ))}
          </MenuSub>
        )}
      </>
    );
  };
  /**
   * An agent's sector, for who moves agents between sectors (the same move as letting its row go on a sector's part):
   * each sector, then none. Empty for any other row.
   */
  const sectorChoices = (r: Row) => {
    if (r.kind !== "agent" || !managesAgents || groups.length === 0) return [];
    const id = idOfKey(r.key);
    const current = groups.find((g) => g.agentIds.includes(id))?.id ?? null;
    return [
      ...groups.map((g) => ({ id: `sector-${g.id}`, label: g.name, groupId: g.id as string | null })),
      { id: "sector-none", label: t("agentGroups.none"), groupId: null },
    ].map((c) => ({
      id: c.id,
      label: c.label,
      icon: (current === c.groupId ? "check" : "layers") as IconName,
      disabled: current === c.groupId,
      run: () => moveAgent(id, c.groupId),
    }));
  };
  // The same menu for a right click, the menu key and a finger held on a face (`openContextMenu` draws no submenu:
  // the categories under their own heading). A pinned face in the strip has no "…", so this is its only menu, and
  // where the keys and a finger find what a drag does: a place to the left or to the right, and off the pinned.
  const rowEntries = (r: Row): MenuEntry[] => {
    const inFolder = folderOf(folders, r.key);
    const at = shownPins.indexOf(r.key);
    return [
      { kind: "header", label: r.name },
      {
        kind: "item",
        id: "pin",
        label: pinnedKeys.has(r.key) ? t("sidebarPins.unpin") : t("sidebarPins.pin"),
        icon: "pin",
        run: () => toggle(PIN_KIND[r.kind], idOfKey(r.key)),
      },
      ...(at >= 0 && shownPins.length > 1
        ? ([
            {
              kind: "item",
              id: "pin-left",
              label: stripOn ? t("sidebarPins.moveLeft") : t("sidebarPins.moveUp"),
              icon: stripOn ? "chevronLeft" : "chevronUp",
              disabled: at === 0,
              run: () => movePinned(r.key, at - 1),
            },
            {
              kind: "item",
              id: "pin-right",
              label: stripOn ? t("sidebarPins.moveRight") : t("sidebarPins.moveDown"),
              icon: stripOn ? "chevronRight" : "chevronDown",
              disabled: at === shownPins.length - 1,
              run: () => movePinned(r.key, at + 1),
            },
          ] satisfies MenuEntry[])
        : []),
      { kind: "separator" },
      { kind: "header", label: t("lab.folders.moveTo") },
      ...folders.map(
        (f): MenuEntry => ({
          kind: "item",
          id: `folder-${f.id}`,
          label: f.name,
          icon: "folder",
          disabled: inFolder?.id === f.id,
          run: () => setFolders((now) => moveToFolder(now, r.key, f.id)),
        }),
      ),
      {
        kind: "item",
        id: "folder-new",
        label: t("lab.folders.new"),
        icon: "folderPlus",
        run: () => setFolderDialog({ mode: "new", key: r.key }),
      },
      ...(inFolder
        ? ([
            { kind: "separator" },
            {
              kind: "item",
              id: "folder-out",
              label: t("lab.folders.takeOut", { name: inFolder.name }),
              icon: "close",
              run: () => setFolders((now) => moveToFolder(now, r.key, null)),
            },
          ] satisfies MenuEntry[])
        : []),
      ...(sectorChoices(r).length > 0
        ? ([
            { kind: "separator" },
            { kind: "header", label: t("lab.sectors.moveTo") },
            ...sectorChoices(r).map((c): MenuEntry => ({ kind: "item", ...c })),
          ] satisfies MenuEntry[])
        : []),
    ];
  };
  // A category's own menu: on its tab (a right click, the menu key) and behind the "…" at the tabs' end while it is
  // the one open.
  const removeFolder = (f: SidebarFolder) => {
    setFolders((now) => deleteFolder(now, f.id));
    setTab("all");
  };
  const folderEntries = (f: SidebarFolder, order: MenuEntry[] = []): MenuEntry[] => [
    { kind: "header", label: f.name },
    {
      kind: "item",
      id: "edit",
      label: t("lab.folders.edit"),
      icon: "edit",
      run: () => setFolderDialog({ mode: "rename", folder: f }),
    },
    ...order,
    {
      kind: "item",
      id: "delete",
      label: t("lab.folders.delete"),
      icon: "trash",
      danger: true,
      run: () => removeFolder(f),
    },
  ];
  /** The sector an agent's row stands in (the first, as `bySector` has it), or none. */
  const sectorOfRow = (key: ConversationKey) =>
    kindOfKey(key) === "agents" ? (groups.find((g) => g.agentIds.includes(idOfKey(key))) ?? null) : null;
  /**
   * Whether a part takes a row let go on it: Fixadas any (its order, or a pin, or its limit said); a category any it
   * isn't in; a sector its own agents (out of a category) and, for who moves agents, any agent; Outras conversas
   * whatever lands there once out of its category, which takes an agent out of its sector, so only for who may; a
   * kind's part its own pinned, taken off.
   */
  const partTakes = (key: ConversationKey, part: string) => {
    const from = partOfRow.get(key);
    if (part === PINNED_PART) return true;
    if (part === from) return false;
    if (part.startsWith(FOLDER_PART)) return true;
    const sector = sectorOfRow(key);
    if (part.startsWith(SECTOR_PART))
      return kindOfKey(key) === "agents" && (sector?.id === part.slice(SECTOR_PART.length) || managesAgents);
    if (part === REST_PART) return !sector || managesAgents;
    if (part.startsWith(KIND_PART)) return from === PINNED_PART && kindOfKey(key) === part.slice(KIND_PART.length);
    return false;
  };
  const dropOnPart = (key: ConversationKey, part: string, index: number) => {
    if (!partTakes(key, part)) return;
    if (part === PINNED_PART) {
      if (pinnedKeys.has(key)) movePinned(key, index);
      else pinAt(key, placeAmong(order, shownPins, key, index));
      return;
    }
    if (pinnedKeys.has(key)) unpin(key);
    const folderId = part.startsWith(FOLDER_PART) ? part.slice(FOLDER_PART.length) : null;
    if (!part.startsWith(KIND_PART) && (folderOf(folders, key)?.id ?? null) !== folderId)
      setFolders((now) => moveToFolder(now, key, folderId));
    const sector = sectorOfRow(key);
    if (part.startsWith(SECTOR_PART)) {
      const groupId = part.slice(SECTOR_PART.length);
      if (sector?.id !== groupId) moveAgent(idOfKey(key), groupId);
    } else if (part === REST_PART && sector) moveAgent(idOfKey(key), null);
  };
  // One stable way to each menu, drawn only when it opens (with what is true then): the rows stay memoized.
  const menuOf = useRef(rowMenu);
  const entriesOf = useRef(rowEntries);
  useLayoutEffect(() => {
    menuOf.current = rowMenu;
    entriesOf.current = rowEntries;
  });
  // The pinned faces, moved by hand (`side-drag.ts`): on Todas at rest, where the strip is. It listens on the list's
  // scroller and asks here what it may do; once the strip shows what was let go, the hand's arrangement gives way.
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<SideDrag | null>(null);
  const dragWith = useRef<SideDragOptions>(NO_DRAG);
  useLayoutEffect(() => {
    dragWith.current = {
      hasRoom,
      label: (what, key) =>
        what === "full" ? t(`sidebarPins.full.${pinOfKey(key)?.kind ?? "agents"}`) : t(`sidebarPins.${what}`),
      onMove: movePinned,
      onPin: (key, to) => pinAt(key, placeAmong(order, shownPins, key, to)),
      onUnpin: unpin,
      tipGap: TIP_GAP,
      edgeRoom: EDGE_ROOM,
    };
  });
  const custom = useCustomLayout();
  const editing = custom?.editing;
  const railed = !compact && collapsed && !editing;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stripOn || railed) return;
    const drag = attachSideDrag(el, () => dragWith.current);
    dragRef.current = drag;
    return () => {
      dragRef.current = null;
      drag.detach();
    };
  }, [stripOn, railed]);
  // A row moved to another part by hand (`part-drag.ts`): on Todas in parts, with the pinned as rows (the strip's own
  // drag has the rows while it shows). What a part takes and what letting go does, asked here.
  const partOfRow = new Map<string, string>();
  for (const p of shownParts) for (const r of p.rows) partOfRow.set(r.key, p.id);
  const partDragWith = useRef<PartDragOptions>(NO_PART_DRAG);
  useLayoutEffect(() => {
    partDragWith.current = {
      // A key is a row's `data-row-key`, its `Row.key`.
      accepts: (key, part) => partTakes(key as ConversationKey, part),
      ordered: (part) => part === PINNED_PART,
      onDrop: (key, part, index) => dropOnPart(key as ConversationKey, part, index),
      onHold: setHolding,
      rows: () => !stripOn,
      onOrder: orderPart,
    };
  });
  const partDragRef = useRef<PartDrag | null>(null);
  const partsDraggable = inParts && !railed;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !partsDraggable) return;
    const drag = attachPartDrag(el, () => partDragWith.current);
    partDragRef.current = drag;
    return () => {
      partDragRef.current = null;
      drag.detach();
    };
  }, [partsDraggable]);
  const movingKeys = moving.join(" ");
  // biome-ignore lint/correctness/useExhaustiveDependencies: whenever the parts' order changes, in the same frame.
  useLayoutEffect(() => {
    partDragRef.current?.settle();
  }, [movingKeys]);
  const stripKeys = shownPins.join(" ");
  // biome-ignore lint/correctness/useExhaustiveDependencies: whenever the strip's faces change, in the same frame.
  useLayoutEffect(() => {
    dragRef.current?.settle();
  }, [stripKeys]);
  const renderMenu = useCallback((r: Row) => menuOf.current(r), []);
  const renderEntries = useCallback((r: Row) => entriesOf.current(r), []);
  const rowOf = (r: Row) => (
    <ConversationRow key={r.key} row={r} onPrefetch={prefetch} menu={renderMenu} entries={renderEntries} />
  );
  // In a category or a sector the groups stand on top, then the agents and the people by their last message, a hairline
  // between the two (addendum 2026-12-24). Drawn, never said (ui-polish rule 77).
  const inHalves = (rows: readonly Row[]) => {
    const { groups: top, direct } = groupsFirst(rows);
    return [
      ...top.map(rowOf),
      ...(top.length > 0 && direct.length > 0
        ? [<li key="groups-end" aria-hidden="true" className="lab-side__sep" />]
        : []),
      ...direct.map(rowOf),
    ];
  };
  const pinnedParts = shownParts[0]?.id === PINNED_PART ? 1 : 0;
  const partOf = (p: ListPartOf) => (
    <ListPart
      key={p.id}
      id={p.id}
      orders={moving.length > 1 && moving.includes(p.id)}
      label={p.label}
      mark={p.mark}
      rows={p.rows}
      open={parts.isOpen(p.id, p.byDefault)}
      onToggle={() => parts.toggle(p.id, p.byDefault)}
      atWork={atWork}
      entries={p.entries}
    >
      {/* The pinned keep the order the person gave them. */}
      {p.id === PINNED_PART ? p.rows.map(rowOf) : inHalves(p.rows)}
    </ListPart>
  );
  const createItems = [
    <MenuItem key="message" icon="message" onSelect={openPalette}>
      {t("shell.sidebarMenu.newMessage")}
    </MenuItem>,
    ...(can(org, "create_channels")
      ? [
          <MenuItem key="group" icon="channel" onSelect={() => setCreatingChannel(true)}>
            {t("lab.newGroup")}
          </MenuItem>,
        ]
      : []),
    ...(makesAgents(org)
      ? [
          <MenuItem
            key="agent"
            icon="agent"
            onSelect={() =>
              newAgent ? newAgent.open() : void navigate({ to: "/org/$orgId/agents/new", params: { orgId } })
            }
          >
            {t("shell.createAgent")}
          </MenuItem>,
        ]
      : []),
  ];

  // Collapsed: the conversations as a column of faces (the owner, 28 November 2026), every one of them, in the list's
  // order with no search, filter or tab: the Doug, the pinned where the strip keeps them, then the rest by its last
  // message.
  if (railed) {
    const all = pinsApart(
      chatList(
        everyRow.filter((r) => !r.doug),
        pinnedKeys,
      ),
      pinnedKeys,
    );
    return (
      <ConversationsRail
        doug={everyRow.find((r) => r.doug) ?? null}
        rows={[...all.pinned, ...all.rest]}
        loading={listLoading}
        onExpand={toggleCollapsed}
        onPrefetch={prefetch}
        createItems={createItems}
        creating={
          creatingChannel ? (
            <Suspense fallback={null}>
              <LazyNewChannelDialog open onOpenChange={setCreatingChannel} category={null} />
            </Suspense>
          ) : null
        }
      />
    );
  }

  return (
    <nav
      className="sidebar lab-side"
      data-avatars={custom?.layout.avatarSize}
      aria-label={t("shell.nav")}
      {...drawer?.navProps}
    >
      <ColumnGrip column="chatSide" />
      <div className="lab-side__top" inert={editing}>
        <Menu
          align="start"
          className="profile-menu"
          trigger={
            <button type="button" className="lab-side__org" aria-label={t("shell.workspaceMenuOf", { name: org.name })}>
              <DougMark size={24} className="lab-side__org-mark" />
              <span className="lab-side__org-name">{org.name}</span>
              <Icon name="chevronsUpDown" size={16} />
            </button>
          }
        >
          <MenuWorkspaces />
        </Menu>
        {/* What starts something new, a quiet glyph on the workspace's line: a message, a group, an agent, a category. */}
        <Menu
          align="end"
          label={t("lab.new")}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="plus"
              className="lab-side__new"
              aria-label={t("lab.new")}
              title={t("lab.new")}
            />
          }
        >
          {createItems}
          <MenuSeparator />
          <MenuItem icon="folderPlus" onSelect={() => setFolderDialog({ mode: "new" })}>
            {t("lab.folders.new")}
          </MenuItem>
          {/* How Todas stands: grouped, and the pinned with their names or as faces. */}
          <MenuSub icon="layers" label={t("lab.arrange.title")}>
            <MenuRadioGroup
              label={t("lab.arrange.groupBy")}
              value={arrangement.group}
              onValueChange={(v) => arrange({ group: v as ListGrouping })}
              options={LIST_GROUPINGS.map((value) => ({ value, label: t(`lab.arrange.group.${value}`) }))}
            />
            <MenuSeparator />
            <MenuRadioGroup
              label={t("lab.pinned")}
              value={arrangement.pins}
              onValueChange={(v) => arrange({ pins: v as PinsLook })}
              options={PINS_LOOKS.map((value) => ({ value, label: t(`lab.arrange.pins.${value}`) }))}
            />
          </MenuSub>
        </Menu>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="sidebar"
          data-sidebar-toggle=""
          aria-label={compact ? t("shell.closeNav") : t("shell.collapseNav")}
          title={compact ? t("shell.closeNav") : t("shell.collapseNav")}
          onClick={compact ? () => drawer?.close({ restoreFocus: true }) : toggleCollapsed}
        />
      </div>

      <div className="lab-side__tabs" inert={editing}>
        {searching ? (
          <label className="lab-side__search">
            <Icon name="search" size={16} />
            <input
              ref={searchInput}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.preventDefault();
                e.stopPropagation();
                closeSearch();
                searchToggle.current?.focus();
              }}
              placeholder={t("lab.search")}
              aria-label={t("lab.search")}
            />
            <Menu
              align="end"
              label={t("lab.filter")}
              trigger={
                <button
                  type="button"
                  className="lab-side__filter"
                  aria-label={t("lab.filter")}
                  title={t("lab.filter")}
                  data-on={kind !== "all" || undefined}
                >
                  <Icon name="filter" size={16} />
                </button>
              }
            >
              <MenuRadioGroup
                label={t("lab.filter")}
                value={kind}
                onValueChange={(v) => setKind(v as Kind)}
                options={KINDS.map((value) => ({ value, label: t(`lab.kinds.${value}`) }))}
              />
            </Menu>
          </label>
        ) : (
          <div
            ref={tabsRef}
            role="tablist"
            aria-label={t("lab.show")}
            className="lab-side__tablist"
            data-more-start={tabsMore.start || undefined}
            data-more-end={tabsMore.end || undefined}
          >
            <button
              type="button"
              role="tab"
              aria-selected={!unreadOnly && !openFolder && !openSector}
              onClick={() => setTab("all")}
            >
              <TabWord>{t("lab.all")}</TabWord>
            </button>
            <button type="button" role="tab" aria-selected={unreadOnly} onClick={() => setTab("unread")}>
              <TabWord>{t("lab.unread")}</TabWord>
              {unreadCount > 0 && <span className="lab-side__tab-count">{badgeCount(unreadCount)}</span>}
            </button>
            {/* The team's sectors (each with its mark, its agents alone) and the person's categories, each a tab of its
                own: the list filtered to it, still newest first. In the order the person gave them. */}
            {inPartOrder(
              [
                ...sectors.map((g) => ({ part: sectorPart(g.id), sector: g, folder: null })),
                ...folders.map((f) => ({ part: folderPart(f.id), sector: null, folder: f })),
              ],
              (x) => x.part,
              view.partOrder,
            ).map(({ part, sector: g, folder: f }) =>
              g ? (
                <button
                  key={part}
                  type="button"
                  role="tab"
                  aria-selected={openSector?.id === g.id}
                  onClick={() => setTab(sectorTab(g.id))}
                  {...entityMenu(() => partEntries(g.name))}
                >
                  <SectorMark group={g} size={16} />
                  <TabWord>{g.name}</TabWord>
                  <UsageBadge usage={usageOf(`sector:${g.id}`)} period="today" />
                </button>
              ) : (
                <button
                  key={part}
                  type="button"
                  role="tab"
                  aria-selected={openFolder?.id === f.id}
                  onClick={() => setTab(f.id)}
                  {...entityMenu(() => folderEntries(f))}
                >
                  <TabWord>{f.name}</TabWord>
                  <UsageBadge usage={usageOf(`folder:${f.id}`)} period="today" />
                </button>
              ),
            )}
          </div>
        )}
        {/* The open category's own menu, in sight only while it is the one open. */}
        {openFolder && (
          <Menu
            align="end"
            label={openFolder.name}
            trigger={
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon="more"
                aria-label={t("lab.folders.options", { name: openFolder.name })}
                title={t("lab.folders.options", { name: openFolder.name })}
              />
            }
          >
            <MenuItem icon="edit" onSelect={() => setFolderDialog({ mode: "rename", folder: openFolder })}>
              {t("lab.folders.edit")}
            </MenuItem>
            <MenuItem icon="trash" danger onSelect={() => removeFolder(openFolder)}>
              {t("lab.folders.delete")}
            </MenuItem>
          </Menu>
        )}
        {/* One button in one place: it opens the search and, as "×", closes it, so the pointer never has to move. */}
        <Button
          ref={searchToggle}
          variant="ghost"
          size="sm"
          iconOnly
          icon={searching ? "close" : "search"}
          className="lab-side__find"
          aria-label={searching ? t("common.close") : t("lab.search")}
          title={searching ? t("common.close") : t("lab.search")}
          onClick={() => (searching ? closeSearch() : setSearching(true))}
        />
      </div>

      <div ref={scrollRef} inert={editing} className={cx("lab-side__scroll", listArrived && "ac-after-skeleton")}>
        {listLoading && <ConversationsLoading />}
        {doug && <DougHero row={doug} onPrefetch={prefetch} />}
        {/* On Todas the strip is there with nothing pinned too (out of sight, `data-empty`): where a row dragged up
            is let go to pin it. Its hairline goes with it: a plain box, drawn and never said, since an `<hr>` is a
            separator to a screen reader and the sidebar's one separator is the edge that resizes it (ui-polish rule
            77). */}
        {stripOn && <PinnedStrip rows={strip} onPrefetch={prefetch} entries={renderEntries} />}
        {stripOn && inList.length > 0 && <div className="lab-side__sep" />}
        {/* WhatsApp's numbers under what is pinned, over every other part. */}
        {shownParts.slice(0, pinnedParts).map(partOf)}
        {atRest && whatsappParts}
        {shownParts.slice(pinnedParts).map(partOf)}
        {!inParts && inList.length > 0 && (
          <ul className="lab-side__list lab-side__list--all">
            {inList.slice(0, pinnedOnTop).map(rowOf)}
            {pinnedOnTop > 0 && <li key="pinned-end" aria-hidden="true" className="lab-side__sep" />}
            {/* A category's own tab stands as its part does; a search, Não lidas and one list keep the last message's
                order alone. */}
            {(openFolder || openSector) && !q && !unreadOnly && kind === "all"
              ? inHalves(inList.slice(pinnedOnTop))
              : inList.slice(pinnedOnTop).map(rowOf)}
          </ul>
        )}
        {!atRest && whatsappParts}
        {nothing && !listLoading && <p className="lab-side__empty">{emptyWords}</p>}
        {/* An empty category's way to fill it: the same dialog that made it. */}
        {nothing && !listLoading && openFolder && !q && kind === "all" && (
          <Button
            size="sm"
            icon="edit"
            className="lab-side__empty-act"
            onClick={() => setFolderDialog({ mode: "rename", folder: openFolder })}
          >
            {t("lab.folders.edit")}
          </Button>
        )}
      </div>

      {compact && <PageRail inline />}
      {creatingChannel && (
        <Suspense fallback={null}>
          <LazyNewChannelDialog open onOpenChange={setCreatingChannel} category={null} />
        </Suspense>
      )}
      {folderDialog && (
        <FolderDialog
          purpose={folderDialog}
          rows={everyRow}
          folders={folders}
          onClose={() => setFolderDialog(null)}
          onSave={(name, keys) =>
            setFolders((now) => {
              const id = folderDialog.mode === "rename" ? folderDialog.folder.id : crypto.randomUUID().slice(0, 12);
              const named = folderDialog.mode === "rename" ? renameFolder(now, id, name) : addFolder(now, name, id);
              return named ? setFolderItems(named, id, keys) : now;
            })
          }
        />
      )}
    </nav>
  );
}

/** "Nova categoria" and "Renomear categoria": its name. */
/**
 * A category's dialog (the owner, 29 November 2026: "MARKETING CAFÉS DO BRASIL" with the agents and groups I choose):
 * its name and, in the same place, which conversations it holds, a search over them and a box per row. A row already
 * in another category says which; choosing it here moves it, since a conversation is in one category at most.
 */
function FolderDialog({
  purpose,
  rows,
  folders,
  onClose,
  onSave,
}: {
  purpose: FolderDialog;
  rows: Row[];
  folders: SidebarFolder[];
  onClose: () => void;
  onSave: (name: string, keys: ConversationKey[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const editing = purpose.mode === "rename" ? purpose.folder : null;
  const [name, setName] = useState(editing?.name ?? "");
  const [picked, setPicked] = useState<ConversationKey[]>(() =>
    editing ? (editing.items as ConversationKey[]) : purpose.mode === "new" && purpose.key ? [purpose.key] : [],
  );
  const [find, setFind] = useState("");
  const q = find.trim().toLocaleLowerCase(i18n.language);
  const chosen = new Set<string>(picked);
  // What it held when the dialog opened first, then the rest by name: an order that stays put while boxes are
  // ticked (a row never jumps from under the pointer). A search narrows it.
  const [heldAtOpen] = useState(() => new Set<string>(picked));
  const shown = [...rows]
    .filter((r) => !q || r.name.toLocaleLowerCase(i18n.language).includes(q))
    .sort(
      (a, b) =>
        Number(heldAtOpen.has(b.key)) - Number(heldAtOpen.has(a.key)) || a.name.localeCompare(b.name, i18n.language),
    );
  const toggle = (key: ConversationKey, on: boolean) =>
    setPicked((now) => (on ? [...now.filter((k) => k !== key), key] : now.filter((k) => k !== key)));
  const save = () => {
    if (!name.trim()) return;
    onSave(name, picked);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={editing ? t("lab.folders.edit") : t("lab.folders.new")}
      closeLabel={t("common.close")}
      width={440}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <DialogBody className="lab-folder">
          <Field label={t("lab.folders.name")} id="lab-folder-name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={FOLDER_NAME_MAX}
              autoComplete="off"
              autoFocus
              placeholder={t("lab.folders.placeholder")}
            />
          </Field>
          <fieldset className="lab-folder__pick">
            <legend className="lab-folder__legend">
              {t("lab.folders.members")}
              {picked.length > 0 && <span className="lab-folder__count">{picked.length}</span>}
            </legend>
            <label className="lab-side__search lab-folder__find">
              <Icon name="search" size={16} />
              <input
                type="search"
                value={find}
                onChange={(e) => setFind(e.target.value)}
                placeholder={t("lab.folders.find")}
                aria-label={t("lab.folders.find")}
                onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              />
            </label>
            <ul className="lab-folder__list">
              {shown.map((r) => {
                const id = `lab-folder-${r.key}`;
                const other = folders.find((f) => f.id !== editing?.id && f.items.includes(r.key));
                return (
                  <li key={r.key} className="lab-folder__row">
                    <Checkbox id={id} checked={chosen.has(r.key)} onCheckedChange={(on) => toggle(r.key, on)} />
                    <label htmlFor={id} className="lab-folder__label">
                      <FolderFace row={r} />
                      <span className="lab-folder__name">{r.name}</span>
                      {other && !chosen.has(r.key) && (
                        <span className="lab-folder__other">{t("lab.folders.inOther", { name: other.name })}</span>
                      )}
                    </label>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="lab-side__empty">{t("lab.noMatch")}</li>}
            </ul>
          </fieldset>
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim()}>
            {t("common.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A conversation's small face in the category dialog: the agent's, the person's or the group's. */
function FolderFace({ row: r }: { row: Row }) {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="sm" />
  ) : r.member ? (
    <Avatar name={r.name} size="sm" imageUrl={r.member.image} />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={24} className="lab-side__group-face" />
  ) : (
    <Avatar name={r.name} initials={GROUP_MARK} size="sm" className="lab-side__group-face" />
  );
}

/**
 * The pinned apart from the rest, each in the place it keeps: as they were pinned (agents, then people, then groups),
 * never by who spoke last, since a face with no name beside it is found by where it stands.
 */
/**
 * Who of the team works now: a run this tab hears, or the agents' list the rows' faces already read (no poll of its
 * own). Joined as words, so a new read that says the same draws nothing again.
 */
function useAtWork(orgId: string): ReadonlySet<string> {
  const heard = useStreamsStructural((st) => [...runningAgents(st)].sort().join());
  const listed = (useAgentStatuses(orgId, false).data ?? [])
    .flatMap((s) => (s.working || s.work?.state === "working" ? [s.agentId] : []))
    .sort()
    .join();
  return useMemo(() => new Set(`${heard},${listed}`.split(",").filter(Boolean)), [heard, listed]);
}

/**
 * A part of Todas that closes (a sector, or the other conversations): its head, a chevron, the sector's mark, its name
 * and how many are in it, then its rows. Closed, the head says what would be missed (the faces of who works in it, its
 * unread) and the conversation open now stays in sight, as the full sidebar's did (issue #486). Its right click and
 * menu key close or open every part, and take who manages agents to the sectors.
 */
/** A part of Todas: a category, a sector, a kind, the pinned or the rest, each one closing on its own. */
interface ListPartOf {
  id: SectionId;
  label: string;
  mark?: ReactNode;
  rows: Row[];
  /** Open until the person closes it. */
  byDefault: boolean;
  entries: () => MenuEntry[];
}

/** How Todas stands for this person in this workspace, kept in this browser (`ListArrangement`). */
function useArrangement(userId: string, orgId: string) {
  const key = `${STORAGE_KEYS.sidebarArrangement}.${userId}.${orgId}`;
  const read = (k: string) => {
    try {
      return arrangementOf(JSON.parse(storage.get(k) ?? "null"));
    } catch {
      return arrangementOf(null);
    }
  };
  const [saved, setSaved] = useState(() => ({ key, value: read(key) }));
  // The sidebar stays mounted when the workspace changes: that one's own choice.
  if (saved.key !== key) setSaved({ key, value: read(key) });
  const change = (next: Partial<ListArrangement>) =>
    setSaved((prev) => {
      const value = { ...prev.value, ...next };
      storage.set(prev.key, JSON.stringify(value));
      return { key: prev.key, value };
    });
  return [saved.value, change] as const;
}

/** A part's box: its name to press, what happens in it at that line's end, and its rows, put away while it is closed. */
export function PartFrame({
  id,
  label,
  mark,
  count,
  activity,
  drops = false,
  orders = false,
  open,
  onToggle,
  entries,
  children,
}: {
  id: SectionId;
  label: string;
  mark: ReactNode;
  /** How many it holds, beside its name. */
  count?: ReactNode;
  activity?: ReactNode;
  /** A row may be let go in it (`part-drag.ts`). */
  drops?: boolean;
  /** It moves among the other categories and sectors, by its title (`part-drag.ts`). */
  orders?: boolean;
  open: boolean;
  onToggle: () => void;
  entries: () => MenuEntry[];
  children: ReactNode;
}) {
  const bodyId = `lab-part-${id.replaceAll(":", "-")}`;
  return (
    <section
      className="lab-side__part"
      data-part={drops ? id : undefined}
      data-order={orders ? "" : undefined}
      data-open={open || undefined}
      aria-label={label}
    >
      <button
        type="button"
        className="lab-side__part-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
        {...entityMenu(entries)}
      >
        <span className="lab-side__part-content">
          <span className="lab-side__part-title">
            <span className="lab-side__part-name">
              {mark}
              {label}
            </span>
            {count}
          </span>
          {activity && <span className="lab-side__part-activity">{activity}</span>}
        </span>
        <Icon name="chevronDown" size={16} className="lab-side__part-chevron" />
      </button>
      <ul id={bodyId} className="lab-side__list lab-side__list--all lab-side__part-body">
        {children}
      </ul>
    </section>
  );
}

function ListPart({
  id,
  orders,
  label,
  mark,
  rows,
  open,
  onToggle,
  atWork,
  entries,
  children,
}: {
  id: SectionId;
  orders: boolean;
  label: string;
  mark?: ReactNode;
  rows: readonly Row[];
  open: boolean;
  onToggle: () => void;
  atWork: ReadonlySet<string>;
  entries: () => MenuEntry[];
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const unread = rows.reduce((n, r) => n + r.unread, 0);
  const calls = rows.some((r) => r.unread > 0 && r.calls);
  const working = rows.filter((r) => r.agent && atWork.has(r.agent.id));
  return (
    <PartFrame
      id={id}
      drops
      orders={orders}
      label={label}
      mark={mark ?? <Icon name="layers" className="lab-side__part-rest" />}
      open={open}
      onToggle={onToggle}
      entries={entries}
      count={
        <CountChip
          size="sm"
          className="lab-side__part-count"
          role={mark ? "img" : undefined}
          aria-label={mark ? t("sidebarAgents.count", { count: rows.length }) : undefined}
        >
          {rows.length}
        </CountChip>
      }
      activity={
        !open &&
        (working.length > 0 || unread > 0) && (
          <>
            {working.length > 0 && (
              <span
                className="lab-side__part-faces"
                role="img"
                aria-label={t("sidebarAgents.working", { count: working.length })}
              >
                {working.slice(0, 3).map((row) => (
                  <AgentAvatar key={row.key} agentId={row.agent?.id ?? ""} name={row.name} size="xs" />
                ))}
              </span>
            )}
            {unread > 0 && (
              <CountBadge
                className={cx("lab-side__part-unread", !calls && "lab-side__face-count--quiet")}
                role="img"
                aria-label={t("shell.unread", { count: unread })}
              >
                {badgeCount(unread)}
              </CountBadge>
            )}
          </>
        )
      }
    >
      {children}
    </PartFrame>
  );
}

function pinsApart<T extends Listed>(listed: readonly T[], pinned: ReadonlySet<string>): { pinned: T[]; rest: T[] } {
  const place = new Map([...pinned].map((key, i) => [key, i]));
  return {
    pinned: listed.filter((r) => place.has(r.key)).sort((a, b) => (place.get(a.key) ?? 0) - (place.get(b.key) ?? 0)),
    rest: listed.filter((r) => !place.has(r.key)),
  };
}

/**
 * A tab's word, holding the width it has when chosen (bolder, `data-word` drawn unseen under it): choosing a tab
 * never moves the tabs after it.
 */
function TabWord({ children }: { children: string }) {
  return (
    <span className="lab-side__tab-word" data-word={children}>
      {children}
    </span>
  );
}

/**
 * A face with its unread count on its corner (in the accent only when it calls me: a DM, a mention in a group), where
 * there is no line of words to end with it: the pinned strip and the collapsed rail.
 */
function FaceWithCount({ row: r, face }: { row: Row; face: ReactNode }) {
  return (
    <span className="lab-side__face">
      {face}
      {r.unread > 0 && (
        <CountBadge className={cx("lab-side__face-count", !r.calls && "lab-side__face-count--quiet")}>
          {badgeCount(r.unread)}
        </CountBadge>
      )}
    </span>
  );
}

/**
 * Whether two rows draw the same. The list's rows are made again on every render of the sidebar (a keystroke in its
 * search, a presence, a new message elsewhere): a row whose words, counts and people are the same is not drawn again.
 */
export function sameRowLook(a: Row, b: Row): boolean {
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.at === b.at &&
    a.line === b.line &&
    a.unread === b.unread &&
    a.calls === b.calls &&
    a.channelId === b.channelId &&
    a.unreadTab === b.unreadTab &&
    a.doug === b.doug &&
    a.agent === b.agent &&
    a.member === b.member &&
    a.channel === b.channel
  );
}

/**
 * A conversation's words: its name and when it last spoke, over one line of what was said, with how much waits at
 * that line's end (in the accent only when it calls me: a DM, a mention in a group).
 */
export function RowWords({
  row: r,
  line,
  nameClass,
}: {
  row: Pick<Row, "name" | "at" | "unread" | "calls">;
  line: string | null;
  nameClass?: string;
}) {
  const { i18n } = useTranslation();
  return (
    <span className="lab-side__row-text">
      <span className="lab-side__row-top">
        <span className={cx("lab-side__row-name", nameClass)}>{r.name}</span>
        {r.at && (
          <time className="lab-side__row-time" dateTime={r.at}>
            {rowTime(i18n.language, r.at)}
          </time>
        )}
      </span>
      {(line || r.unread > 0) && (
        <span className="lab-side__row-bottom">
          <span className="lab-side__row-line">{line}</span>
          {r.unread > 0 && (
            <CountBadge className={cx("lab-side__count", !r.calls && "lab-side__count--quiet")}>
              {badgeCount(r.unread)}
            </CountBadge>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * An agent's or a person's words, in one line under the groups of two (addendum 2026-12-24): the name, whole while it
 * fits, what was last said in the room it leaves (none of it when that is only a scrap), how much waits, and when.
 */
function RowLine({ row: r, line }: { row: Pick<Row, "name" | "at" | "unread" | "calls">; line: string | null }) {
  const { i18n } = useTranslation();
  return (
    <span className="lab-side__row-text lab-side__row-text--one">
      <span className="lab-side__row-said">
        <span className="lab-side__row-name">{r.name}</span>
        {line && <span className="lab-side__row-line">{line}</span>}
      </span>
      {r.unread > 0 && (
        <CountBadge className={cx("lab-side__count", !r.calls && "lab-side__count--quiet")}>
          {badgeCount(r.unread)}
        </CountBadge>
      )}
      {r.at && (
        <time className="lab-side__row-time" dateTime={r.at}>
          {rowTime(i18n.language, r.at)}
        </time>
      )}
    </span>
  );
}

/**
 * The Doug, alone and large on top of the list (the owner, 29 November 2026), in a line as the rows under it (the
 * owner, 8 December 2026): its face, its name, when and what it last said, how much waits. With nothing said yet, the
 * line is its role.
 */
const DougHero = memo(DougHeroRow, (a, b) => a.onPrefetch === b.onPrefetch && sameRowLook(a.row, b.row));

function DougHeroRow({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
  const { org, me } = useOrg();
  if (!r.agent) return null;
  return (
    <Link
      className="lab-side__doug"
      data-unread={r.unread > 0}
      to="/org/$orgId/dm/agent/$agentId"
      params={{ orgId: org.id, agentId: r.agent.id }}
      onMouseEnter={() => r.channelId && onPrefetch(r.channelId)}
      onFocus={() => r.channelId && onPrefetch(r.channelId)}
      onClick={() => openRow(r, me.user.id, org.id)}
    >
      <span className="lab-side__face">
        <AgentAvatar agentId={r.agent.id} name={r.name} size="lg" />
      </span>
      <RowWords row={r} line={r.line ?? (r.agent.role?.trim() || null)} nameClass="lab-side__doug-name" />
    </Link>
  );
}

type PersonShown = NonNullable<ReturnType<typeof usePersonPresence>>["presence"];

/**
 * A row's face: the agent's, the person's, or the group's photo or a round "#". A dot only where it tells what the
 * face doesn't (the owner, 8 December 2026): an agent's bot shows its own state, so it carries none, and a person's
 * shows while they are around (online, away, busy, out of office), never a hollow ring for being offline.
 */
function rowFace(r: Row, person: PersonShown | null, size: "sm" | "md" = "md"): ReactNode {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size={size} />
  ) : r.member ? (
    <Avatar
      name={r.name}
      size={size}
      imageUrl={r.member.image}
      presence={person === "offline" || person === "hidden" ? null : person}
    />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={44} className="lab-side__group-face" />
  ) : (
    // A group with no photo of its own: a round "#", never a boxed icon nor its name's first letter, which reads as a
    // person's (`GROUP_MARK`).
    <Avatar name={r.name} initials={GROUP_MARK} size="md" className="lab-side__group-face" />
  );
}

/**
 * A finger held on something that has a menu and no "…" to open it (a pinned face): after the kit's hold
 * (`TIP_HOLD_MS`, a finger that moved past `TIP_HOLD_SLOP` is scrolling) the menu opens where the finger is, and the
 * tap that ends that press opens nothing. A mouse has its right click and the keys their menu key (`entityMenu`).
 */
function useHoldMenu(build: () => MenuEntry[]) {
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const held = useRef(false);
  const end = useCallback(() => {
    clearTimeout(press.current?.timer);
    press.current = null;
  }, []);
  useEffect(() => end, [end]);
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      held.current = false;
      end();
      if (e.pointerType !== "touch") return;
      const { clientX: x, clientY: y } = e;
      press.current = {
        x,
        y,
        timer: setTimeout(() => {
          press.current = null;
          held.current = true;
          openContextMenu(x, y, build());
        }, TIP_HOLD_MS),
      };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const at = press.current;
      if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > TIP_HOLD_SLOP) end();
    },
    onPointerUp: end,
    onPointerCancel: end,
    onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
      if (!held.current) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
    /** Android answers a held finger with the page's own menu: ours is the one that opens. */
    holdsMenu: () => press.current !== null || held.current,
  };
}

/**
 * What the person pinned, a strip of faces under the Doug (the owner, 8 December 2026): out of the list, each face
 * opening its conversation, its unread count on its corner, the open one on the list's plate, its name under it on
 * hover or the keys' focus (`RailLabel`). A face has no "…": its menu (unpin, a place to the left or the right,
 * category) opens on a right click, the menu key or a finger held on it. The arrows move between the faces. A mouse
 * moves them by hand (`side-drag.ts`): along the strip to another place, down onto the list to take one off, and a
 * row of the list up onto the strip to pin it there. With nothing pinned the strip is still there, out of sight
 * (`data-empty`), for that row to land on.
 */
const PinnedStrip = memo(
  PinnedStripView,
  (a, b) =>
    a.onPrefetch === b.onPrefetch &&
    a.entries === b.entries &&
    a.rows.length === b.rows.length &&
    a.rows.every((r, i) => {
      const other = b.rows[i];
      return other !== undefined && sameRowLook(r, other);
    }),
);

function PinnedStripView({
  rows,
  onPrefetch,
  entries,
}: {
  rows: Row[];
  onPrefetch: (channelId: string) => void;
  /** A face's menu, asked for when it opens. */
  entries: (r: Row) => MenuEntry[];
}) {
  const { t } = useTranslation();
  const stripRef = useRef<HTMLUListElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const faces = [...e.currentTarget.querySelectorAll<HTMLElement>(".lab-side__pin")];
    const at = faces.indexOf(document.activeElement as HTMLElement);
    const to = STRIP_KEYS[e.key]?.(at, faces.length);
    if (to === undefined || at < 0) return;
    e.preventDefault();
    faces[Math.max(0, Math.min(faces.length - 1, to))]?.focus();
  };
  return (
    <>
      <ul
        ref={stripRef}
        className="lab-side__pins"
        aria-label={t("lab.pinned")}
        data-empty={rows.length === 0 || undefined}
        onKeyDown={move}
      >
        {rows.map((r) => (
          <PinnedFace key={r.key} row={r} onPrefetch={onPrefetch} entries={entries} />
        ))}
      </ul>
      <RailLabel rail={stripRef} side="below" />
    </>
  );
}

/** The strip's keys: where each sends the focus, from the face it is on among how many. */
const STRIP_KEYS: Record<string, (at: number, count: number) => number> = {
  ArrowRight: (at) => at + 1,
  ArrowLeft: (at) => at - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** One pinned conversation: its face, which opens it. */
function PinnedFace(props: { row: Row; onPrefetch: (channelId: string) => void; entries: (r: Row) => MenuEntry[] }) {
  if (props.row.member) return <PersonPinnedFace {...props} userId={props.row.member.userId} />;
  return <PinnedFaceBody {...props} personPresence={null} />;
}

function PersonPinnedFace({
  userId,
  ...props
}: {
  row: Row;
  onPrefetch: (channelId: string) => void;
  entries: (r: Row) => MenuEntry[];
  userId: string;
}) {
  const personShown = usePersonPresence(userId);
  return <PinnedFaceBody {...props} personPresence={personShown?.presence ?? null} />;
}

function PinnedFaceBody({
  row: r,
  onPrefetch,
  entries,
  personPresence,
}: {
  row: Row;
  onPrefetch: (channelId: string) => void;
  entries: (r: Row) => MenuEntry[];
  personPresence: PersonShown | null;
}) {
  const { org, me } = useOrg();
  const menu = entityMenu(() => entries(r));
  const { holdsMenu, ...hold } = useHoldMenu(() => entries(r));
  const common = {
    className: "lab-side__pin",
    "data-unread": r.unread > 0,
    "aria-label": r.unread > 0 ? `${r.name} · ${badgeCount(r.unread)}` : r.name,
    "data-rail-label": r.name,
    "data-no-tip": "",
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => openRow(r, me.user.id, org.id),
    ...hold,
    onKeyDown: menu.onKeyDown,
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      if (holdsMenu()) return e.preventDefault();
      menu.onContextMenu(e);
    },
  };
  const face = <FaceWithCount row={r} face={rowFace(r, personPresence)} />;
  return (
    // `data-pin-key`: what a drag takes it by (`side-drag.ts`).
    <li data-pin-key={r.key}>
      {r.agent ? (
        <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
          {face}
        </Link>
      ) : r.member ? (
        <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
          {face}
        </Link>
      ) : (
        <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
          {face}
        </Link>
      )}
    </li>
  );
}

/**
 * The conversations collapsed (the owner, 28 November 2026: the sidebar's toggle and its edge shrink it to a rail
 * instead of hiding it): one column of faces, the Doug first, each with its unread count, its name beside it on hover
 * (`RailLabel`), the chosen one on the list's plate; a quiet "+" at the foot, as the open sidebar's. No face of the
 * person nor settings: the pages' rail on the right has both. The arrows move between the faces.
 */
function ConversationsRail({
  doug,
  rows,
  loading,
  onExpand,
  onPrefetch,
  createItems,
  creating,
}: {
  doug: Row | null;
  rows: Row[];
  loading: boolean;
  onExpand: () => void;
  onPrefetch: (channelId: string) => void;
  createItems: ReactNode[];
  creating: ReactNode;
}) {
  const { t } = useTranslation();
  const custom = useCustomLayout();
  const beside = custom?.layout.chatSide === "right" ? "left" : "right";
  const navRef = useRef<HTMLElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const faces = [...e.currentTarget.querySelectorAll<HTMLElement>(".lab-side__rail-face")];
    const at = faces.indexOf(document.activeElement as HTMLElement);
    const to = RAIL_KEYS[e.key]?.(at, faces.length);
    if (to === undefined || at < 0) return;
    e.preventDefault();
    faces[Math.max(0, Math.min(faces.length - 1, to))]?.focus();
  };
  return (
    <nav
      ref={navRef}
      className="sidebar lab-side lab-side--rail"
      data-avatars={custom?.layout.avatarSize}
      aria-label={t("shell.nav")}
    >
      <Button
        variant="ghost"
        iconOnly
        icon="sidebar"
        className="lab-side__rail-toggle"
        data-sidebar-toggle=""
        aria-label={t("shell.expandNav")}
        data-rail-label={t("shell.expandNav")}
        data-no-tip=""
        onClick={onExpand}
      />
      <ul className="lab-side__rail-list" onKeyDown={move}>
        {loading &&
          GHOST_NAMES.map((name) => (
            <li key={name} className="lab-side__rail-ghost">
              <Skeleton shape="circle" width={44} height={44} />
            </li>
          ))}
        {doug && <RailFace row={doug} onPrefetch={onPrefetch} />}
        {doug && rows.length > 0 && <li aria-hidden="true" className="lab-side__rail-divider" />}
        {rows.map((r) => (
          <RailFace key={r.key} row={r} onPrefetch={onPrefetch} />
        ))}
      </ul>
      <Menu
        align="end"
        side={beside}
        label={t("lab.new")}
        trigger={
          <Button
            variant="ghost"
            iconOnly
            icon="plus"
            className="lab-side__new lab-side__rail-new"
            aria-label={t("lab.new")}
            data-rail-label={t("lab.new")}
            data-no-tip=""
          />
        }
      >
        {createItems}
      </Menu>
      {creating}
      <RailLabel rail={navRef} side={beside} />
    </nav>
  );
}

/** The rail's keys: where each sends the focus, from the face it is on among how many. */
/** One conversation on the rail: its face, which opens it. */
function RailFace(props: { row: Row; onPrefetch: (channelId: string) => void }) {
  if (props.row.member) return <PersonRailFace {...props} userId={props.row.member.userId} />;
  return <RailFaceBody {...props} personPresence={null} />;
}

function PersonRailFace({ userId, ...props }: { row: Row; onPrefetch: (channelId: string) => void; userId: string }) {
  const personShown = usePersonPresence(userId);
  return <RailFaceBody {...props} personPresence={personShown?.presence ?? null} />;
}

function RailFaceBody({
  row: r,
  onPrefetch,
  personPresence,
}: {
  row: Row;
  onPrefetch: (channelId: string) => void;
  personPresence: PersonShown | null;
}) {
  const { org, me } = useOrg();
  const common = {
    className: "lab-side__rail-face",
    "data-unread": r.unread > 0,
    "aria-label": r.unread > 0 ? `${r.name} · ${badgeCount(r.unread)}` : r.name,
    "data-rail-label": r.name,
    "data-no-tip": "",
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => openRow(r, me.user.id, org.id),
  };
  const face = <FaceWithCount row={r} face={rowFace(r, personPresence)} />;
  return (
    <li>
      {r.agent ? (
        <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
          {face}
        </Link>
      ) : r.member ? (
        <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
          {face}
        </Link>
      ) : (
        <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
          {face}
        </Link>
      )}
    </li>
  );
}

const ConversationRow = memo(
  ConversationRowView,
  (a, b) => a.menu === b.menu && a.entries === b.entries && a.onPrefetch === b.onPrefetch && sameRowLook(a.row, b.row),
);

/** A row's menu, drawn when it opens (`Menu` mounts its content then). */
function RowMenu({ row, render }: { row: Row; render: (r: Row) => ReactNode }) {
  return <>{render(row)}</>;
}

interface ConversationRowProps {
  row: Row;
  /** Its items, asked for when the menu opens. */
  menu: (r: Row) => ReactNode;
  /** The same menu for a right click and the menu key, as a pinned face's. */
  entries: (r: Row) => MenuEntry[];
  onPrefetch: (channelId: string) => void;
}

function ConversationRowView(props: ConversationRowProps) {
  if (props.row.agent) return <AgentConversationRow {...props} agentId={props.row.agent.id} />;
  if (props.row.member) return <PersonConversationRow {...props} userId={props.row.member.userId} />;
  return <ConversationRowBody {...props} presence={undefined} personPresence={null} />;
}

function AgentConversationRow({ agentId, ...props }: ConversationRowProps & { agentId: string }) {
  const agentShown = useAgentPresence(agentId);
  return <ConversationRowBody {...props} presence={agentShown?.presence} personPresence={null} />;
}

function PersonConversationRow({ userId, ...props }: ConversationRowProps & { userId: string }) {
  const personShown = usePersonPresence(userId);
  const presence = personShown?.presence;
  return <ConversationRowBody {...props} presence={presence} personPresence={presence ?? null} />;
}

function ConversationRowBody({
  row: r,
  menu,
  entries,
  onPrefetch,
  presence,
  personPresence,
}: ConversationRowProps & {
  presence: NonNullable<ReturnType<typeof useAgentPresence>>["presence"] | PersonShown | undefined;
  personPresence: PersonShown | null;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  // With nothing said yet: an agent's role, whole (no tag beside its name), else how they are.
  const line = r.line ?? (r.agent?.role?.trim() || (presence ? t(`presence.${presence}`) : null));
  // A group is a face and two lines; an agent or a person, smaller, in one.
  const one = kindOfKey(r.key) !== "groups";
  const common = {
    className: cx("lab-side__row", one && "lab-side__row--one"),
    "data-unread": r.unread > 0,
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => openRow(r, me.user.id, org.id),
    ...entityMenu(() => entries(r)),
  };
  const body = (
    <>
      <span className="lab-side__face">{rowFace(r, personPresence, one ? "sm" : "md")}</span>
      {one ? <RowLine row={r} line={line} /> : <RowWords row={r} line={line} />}
    </>
  );
  const link = r.agent ? (
    <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
      {body}
    </Link>
  ) : r.member ? (
    <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
      {body}
    </Link>
  ) : (
    <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
      {body}
    </Link>
  );
  return (
    // `data-row-key`: what a drag takes it by, up onto the pinned (`side-drag.ts`).
    <li className="lab-side__item" data-row-key={r.key}>
      {link}
      <Menu
        align="end"
        label={r.name}
        trigger={
          <button
            type="button"
            className="lab-side__more lab-side__row-more"
            aria-label={t("lab.rowOptions", { name: r.name })}
            title={t("lab.rowOptions", { name: r.name })}
          >
            <Icon name="more" size={16} />
          </button>
        }
      >
        <RowMenu row={r} render={menu} />
      </Menu>
    </li>
  );
}

/** A page of the rail: where it opens, its icon, its name, and how many wait in it. */
interface RailPage {
  id: string;
  to: string;
  search?: Record<string, string>;
  icon: IconName;
  /** Path parameters besides the workspace's (Apps: `section`). */
  params?: Record<string, string>;
  /** A brand's own mark in place of the icon (WhatsApp's logo). */
  mark?: ReactNode;
  label: string;
  count?: number;
  /** What the screen reader hears when it says more than "label · count" (Revisão: what waits, of each kind). */
  aria?: string;
}

/** Every page this person has here, in the default order, with what waits in each, and the bar before any choice. */
function useRailPages(): { pages: RailPage[]; byDefault: readonly string[] } {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const hiddenTools = useHiddenTools();
  const shown = (id: string) => !hiddenTools.includes(id);
  const portalOn = usePortalOn();
  const mediaOn = useMediaOn();
  const localAppsOn = useLocalAppsOn();
  const homeWidgetsOn = useHomeWidgetsOn();
  const reviews = useVideoReviews(orgId);
  const reviewWords = useReviewWords();
  const localAppsWords = useLocalAppsWords();
  const marketplaceWords = useMarketplaceWords();
  // Revisão holds materials and decisions (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-27): its dot is both.
  const inReview = reviewFeedRows(reviews.data ?? [], me.user.id, "all", false).length;
  const decisions = useDecisionsCount() ?? 0;
  const reviewWaits = [
    inReview > 0 ? t("lab.review.waitingMaterials", { count: inReview }) : "",
    decisions > 0 ? t("lab.review.waitingDecisions", { count: decisions }) : "",
  ].filter(Boolean);
  const whatsapp = useWhatsApp(orgId).data;
  const whatsappHere = whatsappShown(whatsapp) && shown("whatsapp");
  const whatsappCount = whatsappHere ? whatsappWaiting(whatsapp) : 0;

  const page = (id: string, to: string, icon: IconName, label: string, count?: number): RailPage[] =>
    shown(id) ? [{ id, to, icon, label, ...(count ? { count } : {}) }] : [];
  // Every page here in `RAIL_PAGES`' order; the person's choice puts each on the bar or under "…" (doug-0045's
  // addendum of 2026-12-08). The owner, 27 November 2026, for the default: Tarefas, WhatsApp and Apps on the rail,
  // Drive and Equipe under "…".
  const pages: RailPage[] = [
    { id: "home", to: "/org/$orgId/home", icon: "home", label: t("shell.home") },
    ...(reviews.isSuccess
      ? page("review", "/org/$orgId/review", "video", reviewWords.title, inReview + decisions).map((p) => ({
          ...p,
          ...(reviewWaits.length > 0 ? { aria: `${p.label} · ${reviewWaits.join(", ")}` } : {}),
        }))
      : []),
    ...(portalOn ? page("portal", "/org/$orgId/portal", "approve", t("shell.portal")) : []),
    ...page("issues", "/org/$orgId/issues", "issues", t("shell.issues")),
    ...page("dev", "/org/$orgId/dev", "code", t("devArea.title")),
    ...(whatsappHere
      ? [
          {
            id: "whatsapp",
            to: "/org/$orgId/whatsapp",
            icon: "phone" as const,
            mark: <WhatsAppMark size={20} />,
            label: "WhatsApp",
            ...(whatsappCount > 0 ? { count: whatsappCount } : {}),
          },
        ]
      : []),
    ...page("marketplace", "/org/$orgId/marketplace", "store", marketplaceWords.title),
    {
      id: "apps",
      to: "/org/$orgId/settings/$section",
      params: { section: "connectors" },
      icon: "plug",
      label: t("lab.apps"),
    },
    ...page("drive", "/org/$orgId/drive", "drive", t("shell.drive")),
    ...page("team", "/org/$orgId/team", "agent", t("shell.team")),
    ...page("routines", "/org/$orgId/routines", "routines", t("shell.routines")),
    { id: "memory", to: "/org/$orgId/memory", icon: "book", label: t("lab.memory") },
    { id: "usage", to: "/org/$orgId/settings/usage", icon: "chart", label: t("lab.usage") },
    ...page("calendar", "/org/$orgId/calendar", "calendar", t("shell.calendar")),
    // Reuniões (docs/adr/doug-0127-meetings-hub.md): the agenda and transcripts of the calls, beside the calendar.
    ...page("calendar", "/org/$orgId/meetings", "video", t("meetings.hub.title")).map((p) => ({
      ...p,
      id: "meetings",
    })),
    ...(localAppsOn ? page("localApps", "/org/$orgId/apps", "layers", localAppsWords.title) : []),
    ...(homeWidgetsOn ? page("widgets", "/org/$orgId/widgets", "grid", t("widgets.tab")) : []),
    ...(mediaOn ? page("media", "/org/$orgId/media", "image", t("shell.media")) : []),
    ...(can(org, "read")
      ? page(
          "studio",
          "/org/$orgId/video-studio",
          "frame",
          i18n.language.startsWith("pt") ? "Studio de Vídeo" : "Video Studio",
        )
      : []),
  ];
  return { pages, byDefault: railDefault(devModeOn(org)) };
}

/**
 * The slim rail of pages, right of the page (or at the window's left edge, `SidebarView.railSide`), or a row at the foot of the phone's drawer (`inline`). Few, well chosen,
 * as the full app's dock was: Início, Revisão and Portal where the workspace has them, Arquivos and Time; "…" holds the
 * rest of the pages, Apps, Ajuda and the other workspaces. Below: the notifications, the person's AI plans
 * (`RailUsage`) and their face. The icons stand straight on the window's ground, no pill around either group
 * (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08).
 */
export function PageRail({ inline = false }: { inline?: boolean }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const compact = useMediaQuery(COMPACT_QUERY);
  const unread = useNotificationCount(orgId).data?.unread ?? 0;
  const saved = useSidebarView(orgId);
  const custom = useCustomLayout();
  const [notice, setNotice] = useState(false);
  const view = custom?.layout ?? saved;
  const { pages: allPages, byDefault } = useRailPages();
  const { bar: pages, more } = railSplit(allPages, view.rail, byDefault);
  // Each page with its name under it and its count (docs/adr/doug-0227-sidebar-choices.md); never the drawer's row.
  const names = !inline && view.railLook === "names";
  // At the window's left edge what the rail opens goes to its right, else to its left; from the drawer's row, up.
  const left = !inline && view.railSide === "left";
  const beside = left ? "right" : "left";
  const opens = inline ? "top" : beside;
  // Novidades (docs/adr/doug-0166-novidades.md): what changed, under "…", with a dot on "…" while some is unseen.
  const [showingUpdates, setShowingUpdates] = useState(false);
  const updates = useUnseenUpdates();
  const updatesWords = useUpdatesWords();
  const railRef = useRef<HTMLElement>(null);
  const mainGroupRef = useRef<HTMLDivElement>(null);
  const endGroupRef = useRef<HTMLDivElement>(null);
  const railSelector = '.lab-rail__button[data-status="active"], .lab-rail__button[aria-expanded="true"]';
  const animateRail = !inline && !compact && !custom?.editing && !simpleModeOf(org.chatPrefs);
  const mainLens = useSlidingIndicator(mainGroupRef, railSelector, "y", animateRail, [
    pages.map((p) => p.id).join(),
    names,
  ]);
  const endLens = useSlidingIndicator(endGroupRef, railSelector, "y", animateRail, [unread, names]);
  if (!inline && compact) return null;

  if (custom?.editing)
    return (
      <nav ref={railRef} className={railClass(view)} aria-label={t("lab.pages")}>
        <RailLabel rail={railRef} side={beside} />
        <EditablePages pages={allPages} byDefault={byDefault} />
      </nav>
    );

  const others = me.organizations.length - 1;
  const go = (to: string, params: Record<string, string> = {}) =>
    void navigate({ to, params: { orgId, ...params } } as never);

  return (
    <nav ref={railRef} className={inline ? "lab-rail lab-rail--inline" : railClass(view)} aria-label={t("lab.pages")}>
      {!inline && <RailLabel rail={railRef} side={beside} />}
      <div ref={mainGroupRef} className="lab-rail__group" data-has-lens={(animateRail && mainLens.active) || undefined}>
        {animateRail && <RailLens lens={mainLens} />}
        {pages.map((p) => (
          <Link
            key={p.id}
            to={p.to}
            params={{ orgId, ...p.params }}
            className="lab-rail__button"
            aria-label={p.aria ?? (p.count ? `${p.label} · ${p.count}` : p.label)}
            data-rail-label={p.label}
            data-no-tip=""
          >
            {p.mark ?? <Icon name={p.icon} />}
            {names && <RailCaption>{p.label}</RailCaption>}
            {!p.count ? null : names ? (
              <CountBadge className="lab-rail__count lab-rail__count--waits">{badgeCount(p.count)}</CountBadge>
            ) : (
              <span className="lab-rail__dot" aria-hidden="true" />
            )}
          </Link>
        ))}
        <Menu
          side={opens}
          align={inline ? "end" : "start"}
          label={t("shell.more")}
          className="profile-menu"
          trigger={
            <button
              type="button"
              className="lab-rail__button"
              aria-label={t("shell.more")}
              data-rail-label={t("shell.more")}
              data-rail-more=""
              data-no-tip=""
            >
              <Icon name="more" />
              {names && <RailCaption>{t("shell.more")}</RailCaption>}
              {updates.unseen > 0 && <span className="lab-rail__dot" aria-hidden="true" />}
            </button>
          }
        >
          {more.map((p) => (
            <MenuItem key={p.id} icon={p.icon} onSelect={() => go(p.to, p.params)}>
              {p.label}
            </MenuItem>
          ))}
          {more.length > 0 && <MenuSeparator />}
          {custom && (
            <MenuItem icon="settings" onSelect={() => setNotice(true)}>
              {t("shell.customMode.title")}
            </MenuItem>
          )}
          <MenuItem icon="edit" onSelect={openRailSetup}>
            {t("shell.customizeSidebar")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon="news"
            hint={updates.unseen > 0 ? String(updates.unseen) : undefined}
            onSelect={() => {
              setShowingUpdates(true);
              updates.markSeen();
            }}
          >
            {updatesWords.title}
          </MenuItem>
          <MenuItem icon="question" onSelect={() => go("/org/$orgId/settings/$section", { section: "support" })}>
            {t("lab.help")}
          </MenuItem>
          {others > 0 && (
            <MenuSub icon="layers" label={t("shell.yourWorkspaces")}>
              <MenuWorkspaces />
            </MenuSub>
          )}
        </Menu>
      </div>
      {/* Doug Wallet's balance right above the foot's buttons, outside their group (the owner, 4 December 2026). */}
      {notice && <LayoutNotice close={() => setNotice(false)} />}
      <RailWallet inline={inline} />
      <div
        ref={endGroupRef}
        className="lab-rail__group lab-rail__end"
        data-has-lens={(animateRail && endLens.active) || undefined}
      >
        {animateRail && <RailLens lens={endLens} />}
        {/* From the top: the usage of every AI connected (one icon, its card on hover), Configurações, the notifications, the face (the owner, 27
            November 2026). */}
        <RailUsage side={opens} names={names} />
        {/* Configurações between the usage and the notifications (the owner, 27 November 2026). */}
        <Link
          to="/org/$orgId/settings"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={t("shell.settings")}
          data-rail-label={t("shell.settings")}
          data-no-tip=""
        >
          <Icon name="cog" />
          {names && <RailCaption>{t("shell.settings")}</RailCaption>}
        </Link>
        <Link
          to="/org/$orgId/notifications"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={unread > 0 ? t("shell.unreadNotifications", { count: unread }) : t("shell.notifications")}
          data-rail-label={t("shell.notifications")}
          data-no-tip=""
        >
          <Icon name="bell" />
          {names && <RailCaption>{t("shell.notifications")}</RailCaption>}
          {unread > 0 && <CountBadge className="lab-rail__count">{badgeCount(unread)}</CountBadge>}
        </Link>
        <AccountMenu face side={opens} names={names} />
      </div>
      {showingUpdates && <UpdatesPanel orgId={orgId} onClose={() => setShowingUpdates(false)} />}
    </nav>
  );
}

/**
 * "Personalizar a barra lateral", opened by `openRailSetup`: outside the rail (org.$orgId.tsx), so what it changes about
 * the rail never closes it.
 */
export function RailSetup({ onClose }: { onClose: () => void }) {
  const { org } = useOrg();
  const { pages, byDefault } = useRailPages();
  return <RailSetupDialog orgId={org.id} pages={pages} byDefault={byDefault} onClose={onClose} />;
}

export function LayoutPanel() {
  const { pages, byDefault } = useRailPages();
  return <LayoutEditor pages={pages} byDefault={byDefault} />;
}

function RailLens({ lens }: { lens: { active: boolean; pos: number; size: number; glide: boolean } }) {
  return (
    <span
      aria-hidden="true"
      className="lab-rail__lens"
      data-active={lens.active || undefined}
      data-glide={lens.glide || undefined}
      style={
        lens.active
          ? ({
              "--lens-y": `${lens.pos}px`,
              "--lens-h": `${lens.size}px`,
            } as CSSProperties)
          : undefined
      }
    />
  );
}
