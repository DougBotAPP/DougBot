import {
  type AgentGroup,
  type AiLimit,
  type Channel,
  keys,
  type OrgSummary,
  useAgentGroups,
  useAiLimits,
  useArchivedChannels,
  useChannelCategories,
  useChannels,
  useMe,
  useMuteChannel,
  usePortalOverview,
  usePrefetchMessages,
  useServerUpdate,
} from "@dougbot/client";
import { WORK_TICK_MS } from "@dougbot/client/lib/agent-work";
import { canTalk } from "@dougbot/client/lib/audience";
import {
  FOLDER_LIMIT,
  inPartOrder,
  type ListGrouping,
  sectorFolders,
  sectorOfTab,
  sectorTab,
} from "@dougbot/client/lib/lab-list";
import { waitingComputerByAgent } from "@dougbot/client/lib/machine-outages";
import { groupsAreClients } from "@dougbot/client/lib/portal";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { WORKING_POLL_MS } from "@dougbot/client/lib/working";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import { LegendList, type LegendListRef, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { useQueryClient } from "@tanstack/react-query";
import { BlurTargetView } from "expo-blur";
import { useIsFocused, useScrollToTop } from "expo-router";
import {
  type ComponentProps,
  type ComponentRef,
  memo,
  type ReactNode,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  RefreshControl,
  Text as RNText,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, { useSharedValue } from "react-native-reanimated";
import { LivePause } from "@/agent/live";
import { DB_FONTES } from "@/brand/tokens";
import { readValueSync, STORED, writeValue } from "@/lib/storage";
import { useOrg } from "@/providers/org";
import {
  CONVO_INSET,
  FILTER_MARK,
  Filters,
  GroupedRow,
  Icon,
  PULL_TINT,
  PullOrbit,
  SCREEN_X,
  SectorMark,
  SkeletonList,
  SwipeRow,
  TabFoot,
  Text,
  useConvoPreview,
  useTheme,
} from "@/ui";
import { AndroidBlurTargetProvider } from "@/ui/android/BlurContext";
import { androidLiveBlurEnabled } from "@/ui/android/glass-android";
import { liquidHere } from "@/ui/Glass";
import { glassInk } from "@/ui/glass-look";
import type { HeaderAction } from "@/ui/headerActions";
import { useEntranceStyle } from "@/ui/motion/light";
import { PullDoug, useDougRefresh } from "@/ui/motion/PullDoug";
import { router } from "@/ui/navigation";
import { useForm, usePanePart } from "@/ui/pane";
import { PAGE_X } from "@/ui/rhythm";
import { SearchField } from "@/ui/SearchField";
import { Stage } from "@/ui/Stage";
import { useSettledFocus } from "@/ui/settled-focus";
import { useTextScale } from "@/ui/text-scale";
import { useReducedMotion } from "@/ui/theme";
import { HouseTextsNotice } from "../agents/HouseTexts";
import { AiLimitNotices } from "../ai/AiLimitNotices";
import { useCategoryMenus } from "../categories/menus";
import { useFoldMenu } from "../chat/FoldPanels";
import { warmConversation } from "../chat/warm";
import { SetupNotice } from "../computer/SetupWait";
import { HomeWidgets } from "../home/HomeWidgets";
import { SectionLabel } from "../home/SectionLabel";
import { chatHref } from "../links/logic";
import { useOpenStart } from "../me/useStart";
import { useOpenDm } from "../new/useOpenDm";
import { OutageNotices } from "../outages/OutageNotice";
import { useMachineOutages } from "../outages/queries";
import { usePortalOn } from "../portal/hooks";
import type { SearchFilter } from "../search/logic";
import { SearchResults } from "../search/SearchResults";
import { AgentFace } from "../shared/Face";
import { type Directory, useColors, useDirectory, useNow, useOrgId, usePullRefresh, useWhen } from "../shared/hooks";
import { useConversations, useHiddenAgents, useWorkingNow } from "../shared/queries";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";
import { SheetHostProvider } from "../shared/SheetHost";
import { useTabHeader } from "../shared/tabHeader";
import { useReconnectRoom } from "../shell/HeaderStatusPill";
import { searchTabShown } from "../shell/places";
import { LendBlur, TabScreen, TabTop, TitleRow } from "../shell/TabScreen";
import { useTabChrome } from "../shell/tab-chrome";
import { useTabPlaces } from "../shell/useTabPlaces";
import { usePresenceOf } from "../status/hooks";
import { AndroidAppUpdateNotice } from "../updates/AndroidAppUpdateNotice";
import { useLiveUpdateWatcher } from "../updates/live-update";
import { useAndroidUpdateWatcher } from "../updates/useAndroidAppUpdate";
import { useInColumn } from "../wide/column";
import { setListHidden } from "../wide/list-hidden";
import { ConversationRowView, UnreadPill } from "./ConversationRowView";
import {
  buildChatsVirtualItems,
  CHATS_DIRECT_SIZE,
  type ChatsVirtualItem,
  chatsItemKey,
  getChatsItemType,
} from "./chats-list-items";
import { DeletingNotice } from "./DeletingNotice";
import { FirstAgentEmpty } from "./Greeting";
import { CollapsibleSection, HalfLine, SeeAllRow, useCollapsedSections, useHomeCollapsed } from "./HomeSection";
import { HomeServerError, HomeServerNotice } from "./HomeServerError";
import { type LabRow, labHalves, labHome, splitUnreadLab, unreadSectionWords, withoutPinnedLab } from "./lab-list";
import { categoryHref, useLabMenus } from "./lab-menus";
import {
  agentStarters,
  type ConversationRow,
  categoryListKind,
  type HomeBlock,
  homeLayout,
  type ListKind,
  teamLast,
  withoutPinnedAgent,
  withoutQuietGeneral,
  withRightHand,
} from "./logic";
import { PinnedDougCard } from "./PinnedDougCard";
import { shouldShowPinnedDoug } from "./pinned-doug";
import { usePins } from "./pins";
import { type ChatsRowEnv, ChatsRowEnvContext } from "./row-env";
import {
  folderPart,
  groupingOf,
  openSectorOf,
  partOpen,
  partSummary,
  partsOpenByDefault,
  sectorPart,
  sectorsShown,
  setAllParts,
  type TodasPart,
  todasParts,
  togglePart,
} from "./sectors";
import { TodayStrip } from "./TodayStrip";
import { UpdateHero, UpdateHeroChangelog } from "./UpdateHero";
import { dismissUpdateHero, resolveUpdateHero } from "./update-hero";
import { useAgentRowStates } from "./useHomeNow";
import { useHidesQuietGeneral, useLabSource } from "./useLabSource";
import { useWaitingItems } from "./useWaitingItems";

/** A part's mark on Todas, where it is no sector's (sectors.ts `TodasPart`). */
const PART_ICON = {
  pinned: "pin",
  folder: "drive",
  rest: "layers",
  agents: "agent",
  people: "person",
  groups: "hash",
} as const;

/** A section's "Ver todos", pushed: a kind, or one channel category (ADR 0080). */
export const openKindList = (kind: ListKind | `category-${string}`) => router.push(`/conversations/${kind}`);

/**
 * Início, the home (docs/adr/doug-0014-latest-first.md): no large title and no greeting, the bar holds DougBot's
 * signature alone. First the tools (WhatsApp, Mídia, Buscar, Tarefas, and "Mais" with "Novo agente" and the rest),
 * small cards of what the team asks about all day, the agents waiting on your reply, then Agentes, Canais and Pessoas,
 * each collapsible (remembered), five rows and "Ver todos". Agents and people go by their latest message alone, the
 * right hand among them; only a channel may be pinned on top. Above it, the workspace's own computer while it is being
 * prepared, and a notice per computer that went offline with agents waiting for it. An agent's row says it waits on
 * your ok, waits for its computer, or what it is doing. A channel swiped left pins it on top (or takes it off), the
 * long press's menu has the rest. While the list loads, rows of its own shape stand in (no spinner, nothing moves when
 * it lands). Empty, it invites the first agent. Nothing opens over it on its own. When the server doesn't answer it
 * says so (`HomeServerError`), over the kept rows as a card, and tries again on its own. A personal workspace (ADR
 * 0159) calls its channels group conversations and, while its person is alone in it, leaves a quiet #general out.
 */
const OTHER_CHANNELS = "otherChannels";
/** The chips over the lab's list that aren't a category of the person's: Todas and Não lidas. */
const ALL_TAB = "all";
const UNREAD_TAB = "unread";
/** No AI account at its limit: one array for every row, so a memoized row never sees a new one for nothing. */
const NO_LIMITS: readonly AiLimit[] = [];
/** Android 12 (API 31) is where the system blurs a view behind another one (`BlurTargetView`), when `ANDROID_LIVE_BLUR` is enabled. */
const BLUR_TARGETS = androidLiveBlurEnabled(Platform.OS, Platform.Version);
const NO_GROUPS: AgentGroup[] = [];
/** A closed part's faces of who works in it: at most this many. */
const PART_FACES = 3;

export function ChatsScreen() {
  return (
    <SheetHostProvider>
      <Home />
    </SheetHostProvider>
  );
}

function Home() {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const orgId = useOrgId();
  const { org } = useOrg();
  const personal = isPersonal(org);
  const hideGeneral = useHidesQuietGeneral();
  // What rests while another screen covers the list; what must know at once is in `WhileOnShow`.
  const focused = useSettledFocus();
  // The bar holds DougBot's signature alone: Buscar is one of the tools, "+" is in their "Mais".
  const header = useTabHeader();
  const places = useTabPlaces();
  // Procurar in place: the roster and the messages that match, as the words come; a chip keeps one kind.
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<SearchFilter>("all");
  const kinds: { key: SearchFilter; label: string }[] = [
    { key: "all", label: t("mobile.find.filter.all") },
    { key: "chats", label: t("mobile.find.conversations") },
    { key: "messages", label: t("mobile.find.messages") },
    { key: "files", label: t("mobile.find.files") },
  ];
  const searchChips = <Filters items={kinds} value={kind} onChange={(k) => setKind(k as SearchFilter)} />;
  const dir = useDirectory();
  const list = useConversations();
  const work = useWorkingNow();
  const waiting = useWaitingItems();
  const { collapsed, toggle } = useHomeCollapsed();
  const categories = useChannelCategories(orgId);
  // An administrator reads every channel (ADR 0151): the ones they aren't in wait at the end of the home.
  const allChannels = useChannels(orgId).data;
  const others = (allChannels ?? []).filter((c) => c.seenAsAdmin);
  // "Clientes" or "Grupos": the web's rule (`groupsAreClients`), a group matched to one of the portal's clients.
  const portalOn = usePortalOn();
  const portal = usePortalOverview(orgId, !personal && portalOn);
  const clientsHere = groupsAreClients(allChannels ?? [], {
    team: !personal,
    portalOn,
    clients: portal.data?.clients,
    failed: portal.isError,
  });
  const archived = useArchivedChannels(orgId).data?.length ?? 0;
  const mute = useMuteChannel(orgId);
  const toggleMute = useCallback((channelId: string, muted: boolean) => mute.mutate({ channelId, muted }), [mute]);
  const menus = useCategoryMenus(toggleMute);
  // The workspace's AI accounts at their limit, read once here for every row (one query, not one per row).
  const aiLimits = useAiLimits(orgId).data?.alerts ?? NO_LIMITS;

  const outages = useMachineOutages();
  const offline = useMemo(() => waitingComputerByAgent(outages.outages), [outages.outages]);
  const { hidden } = useHiddenAgents();
  const agentStates = useAgentRowStates(list.rows, work, waiting.items, offline);
  const pull = usePullRefresh(() => Promise.allSettled([list.refetch(), waiting.refetch(), outages.refetch()]));
  const openDm = useOpenDm();
  const startDm = useCallback((agentId: string) => void openDm({ agentId }), [openDm]);
  // The right hand (ADR 0137) is one of Agentes' rows, by its latest message as every agent; before its first
  // conversation it waits at the list's end, to start one. Outside its audience, none.
  const rightHand = rightHandOf(dir.agents);
  // Doug is pinned above the tools (docs/adr/doug-0016-doug-pinned.md): its row leaves Agentes while it is there.
  const pinnedId = rightHand && canTalk(rightHand) ? rightHand.id : undefined;
  const foldMenu = useFoldMenu(pinnedId ? () => startDm(pinnedId) : undefined);
  const foldPick = useRef(foldMenu.pick);
  foldPick.current = foldMenu.pick;
  // On a big screen the layout is the device's own: the list has the way to a new conversation, and an iPad's, the way
  // to put it away.
  const form = useForm();
  const inColumn = useInColumn();
  const foldActions = useMemo<HeaderAction[]>(
    () =>
      form === "phone"
        ? [{ icon: "more", sf: "ellipsis", label: foldMenu.label, onPress: () => foldPick.current() }]
        : [
            ...(form === "ipad" && inColumn
              ? [
                  {
                    icon: "sidebar",
                    sf: "sidebar.left",
                    label: t("shell.collapseNav"),
                    onPress: () => setListHidden(true),
                  } satisfies HeaderAction,
                ]
              : []),
            {
              icon: "plus",
              sf: "plus",
              label: t("mobile.find.action.newConversation"),
              onPress: () => router.push("/new-chat"),
            },
          ],
    [foldMenu.label, form, inColumn, t],
  );
  const allRows = withRightHand(list.rows, rightHand && canTalk(rightHand) ? rightHand : undefined);
  const rows = withoutPinnedAgent(allRows, pinnedId);
  const starters = useMemo(
    () => withoutPinnedAgent(agentStarters(dir.agents, hidden), pinnedId),
    [dir.agents, hidden, pinnedId],
  );
  const pins = usePins();
  // The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26), the web's rule: one list as a chat
  // app's, the Doug first, the pins, then everything by its last message, no sections; the person's categories are
  // chips over the list (the owner, 29 November 2026).
  // Modo Dev and a personal workspace keep the sections below.
  const lab = labShape(org);
  const labMenus = useLabMenus(pinnedId, toggleMute);
  const labSource = useLabSource();
  const pinnedRow = pinnedId
    ? (allRows.find(
        (r): r is Extract<ConversationRow, { kind: "dm" }> =>
          r.kind === "dm" && r.with.type === "agent" && r.with.id === pinnedId,
      ) ??
      (lab
        ? labSource.find(
            (r): r is Extract<ConversationRow, { kind: "dm" }> =>
              r.kind === "dm" && r.with.type === "agent" && r.with.id === pinnedId,
          )
        : undefined))
    : undefined;
  // The team's sectors (agent groups, ADR 0083; docs/adr/doug-0045-simple-mode.md, addendum 2026-12-09): a chip each
  // after Não lidas and, on Todas, parts of the list that close. Only the ones with an agent the list shows.
  const groups = useAgentGroups(orgId).data ?? NO_GROUPS;
  const sectors = lab ? sectorsShown(groups, labSource) : NO_GROUPS;
  // The chip chosen over the list, as the web's tabs: Todas (null), Não lidas, a sector, or one of the person's
  // categories; one that went falls back to Todas.
  const [labTab, setLabTab] = useState<string | null>(null);
  const unreadOnly = labTab === UNREAD_TAB;
  const openSector = unreadOnly ? null : openSectorOf(labTab, sectors);
  const openFolder = labTab && !unreadOnly ? (labMenus.folders.find((f) => f.id === labTab) ?? null) : null;
  const chosenTab = unreadOnly ? UNREAD_TAB : openSector ? sectorTab(openSector.id) : (openFolder?.id ?? ALL_TAB);
  // A press answers in the chips and in the lists already drawn at once (`usePressedTab`); the rest of the screen
  // follows in a transition.
  const [pressed] = useState(createPressedTab);
  const [picks, setPicks] = useState(0);
  const pickTab = useCallback(
    (k: string) => {
      pressed.set(k);
      startTransition(() => {
        setLabTab(k === ALL_TAB ? null : k);
        setPicks((n) => n + 1);
      });
    },
    [pressed],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: each press the screen caught up with, the same chip again too.
  useEffect(() => {
    // One pressed since is still on its way.
    if (pressed.get() === chosenTab) pressed.set(null);
  }, [picks, chosenTab, pressed]);
  const unreadCount = allRows.filter((r) => r.unread > 0).length;
  const showPinnedDoug = shouldShowPinnedDoug({
    hasPinnedRow: Boolean(pinnedRow),
    pinnedUnread: pinnedRow?.unread ?? 0,
    lab,
    unreadOnly,
    hasOpenFolder: Boolean(openFolder || openSector),
  });
  // A sector's chip: its agents alone, newest first, its pinned on top, never the Doug (the web's).
  const everyLab = !lab
    ? null
    : openSector
      ? withoutPinnedLab(
          labHome(
            labSource,
            pins.pins,
            sectorFolders([openSector]),
            pinnedId,
            labMenus.nameOf,
            sectorTab(openSector.id),
            pins.pinOrder,
          ),
          pinnedId,
        )
      : labHome(
          labSource,
          pins.pins,
          labMenus.folders,
          pinnedId,
          labMenus.nameOf,
          openFolder?.id ?? null,
          pins.pinOrder,
        );
  const baseLab = everyLab && showPinnedDoug ? withoutPinnedLab(everyLab, pinnedId) : everyLab;
  const onTodas = !unreadOnly && !openFolder && !openSector;
  // The pinned rows Todas shows, for "Mover para cima" / "Mover para baixo" (only there, where all of them are).
  labMenus.shownPins.current =
    onTodas && baseLab ? baseLab.pinned.filter((r) => r.key !== `a:${pinnedId}`).map((r) => r.key) : [];
  // Não lidas: only what has something new in it, the pinned rows too, still newest first.
  const labList =
    baseLab && unreadOnly
      ? { pinned: baseLab.pinned.filter((r) => r.row.unread > 0), rest: baseLab.rest.filter((r) => r.row.unread > 0) }
      : baseLab;
  // Agents and people by their latest message alone, as WhatsApp's chats (docs/adr/doug-0014-latest-first.md): a pin
  // keeps only channels on top.
  const laid = homeLayout(withoutQuietGeneral(rows, hideGeneral), categories.data ?? [], undefined, starters, {
    ...pins.pins,
    agents: [],
    people: [],
  });
  // The redesign's order (rule 3's roster): Fixado (Doug), Clientes (channels and their categories), then Time.
  const sections = teamLast(laid);
  // A section's title: a fixed one by its key (a personal workspace's channels are its group conversations), a
  // category by its name.
  const sectionTitle = (b: HomeBlock) =>
    b.name !== undefined
      ? b.name
      : personal && b.key === "channels"
        ? t("shell.channelsPersonal")
        : b.key === "channels"
          ? clientsHere
            ? t("mobile.vidro.home.clients")
            : t("shell.channels")
          : b.key === "agents"
            ? t("mobile.vidro.home.team")
            : t(`mobile.chats.section.${b.key as ListKind}`);
  // A category's, or a personal workspace's group conversations': the plain "See all" under the section's title.
  const seeAllLabel = (b: HomeBlock) =>
    b.categoryId || (personal && b.key === "channels")
      ? t("mobile.categories.seeAll")
      : t(`mobile.chats.seeAll.${b.key}`);
  // A list that failed to load isn't an empty workspace: it says the server didn't answer.
  const failed = list.failed && list.rows.length === 0;
  // Agents already in the team fill the home (Agentes) instead of the invitation to create the first one.
  const empty = !list.loading && !failed && allRows.length === 0 && starters.length === 0 && !pinnedId;
  // Both iOS and Android use one virtualized LegendList (below) instead of 4× hidden ScrollView copies; web and
  // loading/failed/empty/deletion states keep `TabScreen`.
  const virtualList =
    (Platform.OS === "android" || Platform.OS === "ios") && !failed && !empty && !list.loading && !org?.deletion;
  // One conversation's row: its long press (the lab's menu or the sections'), and swiped left Fixar no topo (or
  // Desafixar) and on a channel Silenciar (or Reativar), on panes.
  const rowMenus = lab ? labMenus : menus;
  // The long press reads the menus of the moment through a ref, so every row keeps one function and its memo holds.
  const rowMenusRef = useRef(rowMenus);
  rowMenusRef.current = rowMenus;
  const openRowMenu = useCallback((r: ConversationRow) => rowMenusRef.current.openRowMenu(r), []);
  const stableRowActions = useCallback((r: ConversationRow) => rowMenusRef.current.rowActionsOf(r), []);
  // iOS's own menu too: its actions are asked for as the row is held, so they are the moment's (`useHeldMenu`).
  const holdActions = stableRowActions;
  const holdLabel = t("sidebarPins.pin");
  const pinLabel = t("sidebarPins.pin");
  const unpinLabel = t("sidebarPins.unpin");
  const muteLabel = t("mobile.chats.swipe.mute");
  const unmuteLabel = t("mobile.chats.swipe.unmute");
  const channelIds = useMemo(() => new Set((allChannels ?? []).map((ch) => ch.id)), [allChannels]);
  const pinTargetOf = useCallback(
    (r: ConversationRow): { kind: "channels" | "agents" | "people"; id: string } | null => {
      if (lab) {
        if (r.kind === "channel") return { kind: "channels", id: r.channelId };
        if (r.kind !== "dm") return null;
        if (r.with.type === "agent" && r.with.id === pinnedId) return null;
        return { kind: r.with.type === "agent" ? "agents" : "people", id: r.with.id };
      }
      return r.kind === "channel" && channelIds.has(r.channelId) ? { kind: "channels", id: r.channelId } : null;
    },
    [lab, pinnedId, channelIds],
  );
  const swipeActionsRef = useRef({ pinTargetOf, pins, toggleMute });
  swipeActionsRef.current = { pinTargetOf, pins, toggleMute };
  const handleSwipePin = useCallback((r: ConversationRow) => {
    const target = swipeActionsRef.current.pinTargetOf(r);
    if (target) swipeActionsRef.current.pins.toggle(target.kind, target.id);
  }, []);
  const handleSwipeMute = useCallback((r: ConversationRow) => {
    if (r.kind === "channel") swipeActionsRef.current.toggleMute(r.channelId, !r.muted);
  }, []);
  // Every visible row joins the shared mobile live-avatar budget (working agents first, capped at MOBILE_ALIVE_MAX).
  const rowOf = (r: ConversationRow, shown: boolean, pinned: boolean) => {
    const view = (
      <ConversationRowView
        key={r.key}
        row={r}
        live={shown}
        agent={agentStates.get(r.key)}
        pinned={pinned}
        onHold={openRowMenu}
        holdLabel={holdLabel}
        holdActions={holdActions}
        aiLimits={aiLimits}
        {...(r.kind === "dm" && !r.channelId ? { onStart: startDm } : {})}
      />
    );
    const target = pinTargetOf(r);
    if (!target) return view;
    return (
      <SwipeableChatRow
        key={r.key}
        row={r}
        isPinned={pins.isPinned(target.kind, target.id)}
        pinLabel={pinLabel}
        unpinLabel={unpinLabel}
        muteLabel={muteLabel}
        unmuteLabel={unmuteLabel}
        agentColor={c.agent}
        onAgentColor={c.onAgent}
        mutedColor={c.muted}
        bgColor={c.bg}
        onPin={handleSwipePin}
        onMute={handleSwipeMute}
      >
        {view}
      </SwipeableChatRow>
    );
  };
  // The lab's list (the owner's passes of 4 December 2026): one list, the unread conversations grouped on top when
  // viewing Todas, the pinned rows, and the rest by latest message, a thin line where one stretch ends. Over it, the web's tabs
  // as the kit's chips from the first day: Todas, Não lidas, the person's categories (held: Editar, Excluir) and the
  // round "+" that makes one, choosing its conversations as it is made (or from a conversation's long press, "Mover
  // para categoria").
  // A chip shows its first screen of conversations at once and the rest right after, and stays drawn once seen.
  const keptTabs = useKeptTabs(chosenTab, !virtualList);
  let room = keptTabs.includes(chosenTab) ? Number.POSITIVE_INFINITY : FIRST_ROWS;
  const labRowsOf = (rows: readonly LabRow[], pinned: boolean) => {
    const now = rows.slice(0, room);
    room -= now.length;
    return now.map((r) => rowOf(r.row, true, pinned && !(r.row.kind === "dm" && r.row.with.id === pinnedId)));
  };
  // The pinned, the groups, then the agents and people, a hairline between them (addendum 2026-12-24).
  // `marked`: the pinned rows carry the pin; under "Fixadas" the head says it once for all of them.
  const labHalvesOf = (list: { pinned: readonly LabRow[]; rest: readonly LabRow[] }, mixed: boolean, marked = true) =>
    labHalves(list, mixed).map((half, i) => {
      const drawn = labRowsOf(half.rows, marked && half.pinned && pins.chosen);
      return drawn.length > 0 ? (
        <View key={half.pinned ? "pinned" : (half.rows[0]?.row.kind ?? "rest")}>
          {i > 0 ? <HalfLine /> : null}
          {drawn}
        </View>
      ) : null;
    });
  const unreadWords = unreadSectionWords(i18n.language);
  // Todas in parts as the person chose (the web's, docs/adr/doug-0045-simple-mode.md addendum 2026-12-18): "Fixadas",
  // then by category the person's categories, the team's sectors and "Outras conversas", or by kind Agentes, Pessoas
  // and Grupos, each a part that closes; or one list. In parts the unread conversations stay in their own part instead
  // of a group on top: each conversation in one place, a closed part saying on its head how many messages wait in it
  // and who of it works.
  const [grouping, setGroupingNow] = useState<ListGrouping>(() => groupingOf(readValueSync(STORED.listGrouping)));
  const arrange = {
    value: grouping,
    set: (g: ListGrouping) => {
      setGroupingNow(g);
      void writeValue(STORED.listGrouping, g);
    },
  };
  const parts =
    labList && onTodas
      ? todasParts(labList.pinned, labList.rest, grouping, labMenus.folders, sectors, labMenus.partOrder)
      : null;
  labMenus.shownOrder.current = (parts ?? []).flatMap((p) =>
    p.kind === "folder" || p.kind === "sector" ? [p.id] : [],
  );
  const unreadSplit = labList && onTodas && !parts ? splitUnreadLab(labList.pinned, labList.rest) : null;
  const partState = useCollapsedSections<string>(STORED.sectorParts, null);
  const agentsShown = new Set(labSource.flatMap((r) => (r.kind === "dm" && r.with.type === "agent" ? [r.with.id] : [])))
    .size;
  // A long team's sectors start closed, as the web's; "Outras conversas" starts open.
  const sectorsOpen = partsOpenByDefault(agentsShown);
  const partIds = (parts ?? []).map((p) => p.id);
  const setAllOpen = (open: boolean) => partState.change((list) => setAllParts(list, partIds, open));
  const atWork = useMemo(() => new Set(work.map((w) => w.agentId)), [work]);
  const isOpen = (part: TodasPart<AgentGroup>) =>
    partOpen(partState.collapsed, part.id, part.kind === "sector" ? sectorsOpen : true);
  const partOf = (part: TodasPart<AgentGroup>, children: ReactNode) => {
    const { id, rows } = part;
    const sector = part.kind === "sector" ? part.sector : undefined;
    const title =
      part.kind === "pinned"
        ? t("lab.pinned")
        : part.kind === "folder"
          ? part.folder.name
          : part.kind === "sector"
            ? part.sector.name
            : part.kind === "kind"
              ? t(`lab.kinds.${part.of}`)
              : t("lab.sectors.rest");
    const mark =
      part.kind === "sector" ? (
        <SectorMark group={part.sector} />
      ) : (
        <Icon name={PART_ICON[part.kind === "kind" ? part.of : part.kind]} />
      );
    const byDefault = sector ? sectorsOpen : true;
    const open = isOpen(part);
    const sum = partSummary(rows, atWork);
    const said = [
      sum.working.length > 0 ? t("sidebarAgents.working", { count: sum.working.length }) : null,
      sum.unread > 0 ? t("mobile.chats.unreadLabel", { count: sum.unread }) : null,
    ].filter((x): x is string => x !== null);
    return (
      <CollapsibleSection
        key={id}
        title={title}
        count={rows.length}
        collapsed={!open}
        onToggle={() => partState.change((list) => togglePart(list, id, byDefault))}
        mark={mark}
        menuDots={false}
        menu={{
          label: t("lab.folders.options", { name: title }),
          onPress: () => labMenus.partsMenu(title, setAllOpen, sector?.id, arrange, id),
        }}
        summary={
          said.length > 0
            ? {
                label: said.join(", "),
                node: (
                  <View style={styles.partSummary}>
                    {sum.working.slice(0, PART_FACES).map((agentId) => (
                      <AgentFace key={agentId} agentId={agentId} size={20} live={false} />
                    ))}
                    {sum.unread > 0 ? <UnreadPill value={sum.unread} mention={sum.mention} /> : null}
                  </View>
                ),
              }
            : null
        }
      >
        {children}
      </CollapsibleSection>
    );
  };
  const unreadPillBg = scheme === "dark" ? "#9CFA05" : "#CFF57F";
  const unreadPillInk = scheme === "dark" ? "#0A0A0A" : "#173A00";
  const labReady = lab && !org?.deletion && !failed && !empty && !list.loading;
  const labChips = labReady ? (
    <View style={styles.chips}>
      <TabFilters
        pressed={pressed}
        items={[
          { key: ALL_TAB, label: t("lab.all") },
          { key: UNREAD_TAB, label: t("lab.unread"), ...(unreadCount > 0 ? { count: unreadCount } : {}) },
          // The team's sectors, each with its mark, then the person's own categories, or in the person's own order.
          ...inPartOrder(
            [
              ...sectors.map((g) => ({
                part: sectorPart(g.id) as string,
                item: { key: sectorTab(g.id), label: g.name, mark: <SectorMark group={g} size={FILTER_MARK} /> },
              })),
              ...labMenus.folders.map((f) => ({ part: folderPart(f.id), item: { key: f.id, label: f.name } })),
            ],
            (x) => x.part,
            labMenus.partOrder,
          ).map((x) => x.item),
        ]}
        value={chosenTab}
        onChange={pickTab}
        onHold={{
          keys: [ALL_TAB, ...sectors.map((g) => sectorTab(g.id)), ...labMenus.folders.map((f) => f.id)],
          label: (k) => {
            if (k === ALL_TAB) return t("lab.arrange.title");
            const id = sectorOfTab(k);
            const name = id ? sectors.find((g) => g.id === id)?.name : labMenus.folders.find((f) => f.id === k)?.name;
            return t("lab.folders.options", { name: name ?? "" });
          },
          run: (k) => {
            if (k === ALL_TAB) {
              labMenus.arrangeMenu(arrange);
              return;
            }
            const sector = openSectorOf(k, sectors);
            if (sector) {
              labMenus.partsMenu(sector.name, setAllOpen, sector.id, undefined, sectorPart(sector.id));
              return;
            }
            const folder = labMenus.folders.find((f) => f.id === k);
            if (folder) labMenus.folderMenu(folder);
          },
        }}
        // At the most categories there may be (`FOLDER_LIMIT`), no "+": one goes before another comes.
        {...(labMenus.folders.length < FOLDER_LIMIT
          ? { add: { label: t("lab.folders.new"), onPress: labMenus.newFolder } }
          : {})}
      />
    </View>
  ) : undefined;
  const labNothing = !showPinnedDoug && (labList ? labList.pinned.length === 0 && labList.rest.length === 0 : false);
  const labView =
    labList && !virtualList ? (
      <>
        {unreadSplit && unreadSplit.unread.length > 0 ? (
          <View>
            <View style={styles.unreadHead}>
              <RNText
                accessibilityRole="header"
                maxFontSizeMultiplier={1.3}
                style={[styles.unreadLabel, { color: ink.ink3 }]}
              >
                {unreadWords.unread.toUpperCase()}
              </RNText>
              <View style={[styles.unreadCountPill, { backgroundColor: unreadPillBg }]}>
                <RNText maxFontSizeMultiplier={1.2} style={[styles.unreadCountText, { color: unreadPillInk }]}>
                  {String(unreadSplit.unread.length)}
                </RNText>
              </View>
            </View>
            {labRowsOf(unreadSplit.unread, false)}
            {unreadSplit.pinned.length > 0 || unreadSplit.rest.length > 0 ? (
              <SectionLabel text={unreadWords.all} />
            ) : null}
            {labHalvesOf(unreadSplit, true)}
          </View>
        ) : parts ? (
          <>
            {parts.map((part) =>
              partOf(
                part,
                isOpen(part)
                  ? labHalvesOf(
                      part.kind === "pinned" ? { pinned: part.rows, rest: [] } : { pinned: [], rest: part.rows },
                      false,
                      false,
                    )
                  : null,
              ),
            )}
          </>
        ) : (
          labHalvesOf(labList, !(openFolder || openSector))
        )}
        {labNothing && (openFolder || unreadOnly) ? (
          <Text variant="small" tone="faint" style={styles.folderEmpty}>
            {openFolder ? t("lab.folders.empty") : t("lab.noUnread")}
          </Text>
        ) : null}
        {/* An empty category's way to fill it, as the web's: the screen that made it. */}
        {labNothing && openFolder ? (
          <SeeAllRow
            inset={CONVO_INSET}
            label={t("lab.folders.edit")}
            onPress={() => router.push(categoryHref({ id: openFolder.id }))}
          />
        ) : null}
      </>
    ) : null;

  useAndroidUpdateWatcher();
  useLiveUpdateWatcher();
  const me = useMe();
  const serverUpdate = useServerUpdate();
  const [, setHeroRev] = useState(0);
  const [notesOpen, setNotesOpen] = useState(false);
  const heroModel = resolveUpdateHero({
    notice: me.data?.updateAvailable ?? null,
    serverUpdate: serverUpdate.data ?? null,
    locale: i18n.language,
  });
  const showHero = Boolean(heroModel && !query.trim() && !org?.deletion && !failed && !list.loading);

  useEffect(() => {
    if (!showHero) setNotesOpen(false);
  }, [showHero]);

  const dismissHero = useCallback(() => {
    if (!heroModel) return;
    setNotesOpen(false);
    dismissUpdateHero(heroModel.key);
    setHeroRev((n) => n + 1);
  }, [heroModel]);

  const todayStripNode = labReady ? (
    <SectionErrorBoundary component="TodayStrip" screen="/">
      <View style={styles.widgets}>
        <TodayStrip />
      </View>
    </SectionErrorBoundary>
  ) : undefined;

  const tabScreen = virtualList ? null : (
    <TabScreen
      title={t("mobile.vidro.place.chats")}
      bare
      {...header}
      actions={foldActions}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={PULL_TINT} />}
      pullMark={<PullOrbit refreshing={pull.refreshing} />}
      hidePullDoug={showHero}
      find={{
        query,
        onQuery: setQuery,
        chips: searchChips,
      }}
      // The owner on 4 December 2026: over the large title, "Hoje" closed to one line, its chevron opening the
      // person's own widgets small (each one's choice, the web's), the search a round glass button in the top bar.
      large={lab}
      // Where Buscar is the system's search tab beside the tab bar: no second search at the top.
      noSearch={lab && form === "phone" && searchTabShown(liquidHere, places.length)}
      {...(todayStripNode && !showHero ? { above: todayStripNode } : {})}
      below={query.trim() ? undefined : labChips}
      aboveWithScroll={
        showHero && heroModel
          ? (scrollY) => (
              <>
                <UpdateHero
                  model={heroModel}
                  scrollY={scrollY}
                  notesOpen={notesOpen}
                  paused={notesOpen}
                  onToggleNotes={() => setNotesOpen((prev) => !prev)}
                  onDismiss={dismissHero}
                />
                {todayStripNode}
              </>
            )
          : undefined
      }
    >
      {query.trim() ? (
        <SearchResults q={query.trim()} filter={kind} onFilter={setKind} />
      ) : (
        <>
          {/* Being deleted, its line comes first and alone: its work stopped, nothing else is news (ADR 0088 §7). */}
          {org?.deletion ? (
            <DeletingNotice />
          ) : (
            <>
              <AndroidAppUpdateNotice />
              <SetupNotice />
              {lab ? null : <HouseTextsNotice />}
              {/* In the lab's list what stopped work is a row inside "Hoje" (`TodayStrip`), its notices whole in a
                  sheet: nothing pushes the conversations down. */}
              {lab ? null : <OutageNotices />}
              {lab ? null : <AiLimitNotices />}
            </>
          )}
          {list.stale && !failed ? <HomeServerNotice retry={list.refetch} /> : null}
          {failed || empty || list.loading ? null : (
            <>
              {/* The redesign's widgets (rule 11): Decisões and Alterações first, two to a page, hold to edit. The
                  lab's list has them over its title. */}
              {inColumn ? null : (
                <>
                  {lab ? null : (
                    <SectionErrorBoundary component="HomeWidgets" screen="/">
                      <HomeWidgets />
                    </SectionErrorBoundary>
                  )}
                </>
              )}
              {/* Fixado: Doug pinned #1 at the top in a compact green Liquid Glass card (never duplicated below). */}
              {showPinnedDoug && pinnedRow ? (
                <PinnedDougCard
                  row={pinnedRow}
                  agent={agentStates.get(pinnedRow.key)}
                  onStart={startDm}
                  onHold={rowMenus.openRowMenu}
                  holdLabel={t("sidebarPins.pin")}
                />
              ) : null}
            </>
          )}
          {failed ? (
            <HomeServerError retry={list.refetch} />
          ) : empty ? (
            <FirstAgentEmpty />
          ) : list.loading ? (
            // While the list loads: the redesign's labels over quiet rows, never a count (a "0" read as nothing there).
            <>
              <CollapsibleSection
                title={t("mobile.chats.section.agents")}
                count={0}
                collapsed={false}
                onToggle={() => {}}
                panel
              >
                <SkeletonList convo rows={4} />
              </CollapsibleSection>
              {/* A personal workspace's person alone in it rarely has a group conversation: no rows stand in for one. */}
              {hideGeneral ? null : (
                <CollapsibleSection
                  title={personal ? t("shell.channelsPersonal") : t("mobile.chats.section.channels")}
                  count={0}
                  collapsed={false}
                  onToggle={() => {}}
                  panel
                >
                  <SkeletonList convo rows={2} />
                </CollapsibleSection>
              )}
            </>
          ) : labView ? (
            <KeptLists shown={chosenTab} kept={keptTabs} pressed={pressed}>
              {labView}
            </KeptLists>
          ) : (
            sections.map((s) => {
              const off = collapsed.includes(s.key);
              const row = (r: ConversationRow, i: number, shown: boolean) =>
                // The pin mark only for what the person pinned, not day one's default (every agent they made).
                rowOf(r, shown, pins.chosen && i < (s.pinned ?? 0));
              const hold = s.categoryId ? menus.categoryMenu(s.categoryId, s.name ?? "") : undefined;
              return (
                <CollapsibleSection
                  key={s.key}
                  title={sectionTitle(s)}
                  count={s.total}
                  collapsed={off}
                  onToggle={() => toggle(s.key)}
                  panel
                  // A closed category keeps its unread channels in sight, as on the web.
                  {...(s.categoryId && s.unread.length > 0 ? { kept: s.unread.map((r, i) => row(r, i, true)) } : {})}
                  {...(hold
                    ? { menu: { label: t("channelCategories.options", { name: s.name ?? "" }), onPress: hold } }
                    : {})}
                >
                  {s.rows.map((r, i) => row(r, i, !off))}
                  {s.more ? (
                    <SeeAllRow
                      inset={CONVO_INSET}
                      label={seeAllLabel(s)}
                      onPress={() => openKindList(s.categoryId ? categoryListKind(s.categoryId) : (s.key as ListKind))}
                    />
                  ) : null}
                </CollapsibleSection>
              );
            })
          )}
          {others.length > 0 ? (
            <CollapsibleSection
              title={t(modeKey(org, "shell.otherChannels"))}
              count={others.length}
              collapsed={collapsed.includes(OTHER_CHANNELS)}
              onToggle={() => toggle(OTHER_CHANNELS)}
            >
              {others.map((o) => (
                <GroupedRow key={o.id} icon="lock" label={`#${o.name}`} onPress={() => router.push(chatHref(o.id))} />
              ))}
            </CollapsibleSection>
          ) : null}
          {archived > 0 && !failed && !list.loading ? (
            <SeeAllRow
              inset={CONVO_INSET}
              label={t("channel.archivedCount", { count: archived })}
              onPress={() => router.push("/archived-channels")}
            />
          ) : null}
        </>
      )}
    </TabScreen>
  );

  // Native home (iOS & Android): one virtualized LegendList, only the rows on screen and a few past them, recycled by
  // their type (avoiding 4× hidden ScrollView copies on iOS). Its top is the same as the tab's (the title, the chips,
  // the notices, Doug's card) in the list's header; the top bar and the tab bar's foot sit over it. Loading, a failure,
  // an empty workspace, one being deleted, and web keep the tab's page. A search stays in this list (its results in the
  // header), so the field keeps the keyboard as the words come.
  const chrome = useTabChrome();
  const panePart = usePanePart();
  const foot = useContext(TabFoot);
  const scrollY = useSharedValue(0);
  // The list goes down with the reconnect banner, which covers nothing of it (as `TabScreen`'s page).
  const reconnect = useReconnectRoom();
  const listRef = useRef<LegendListRef>(null);
  // A press on the tab already on show takes the list back to the top, as the tab's page does.
  useScrollToTop(listRef as never);
  const blurTargetRef = useRef<ComponentRef<typeof View>>(null);
  const headIn = useEntranceStyle(0, focused);
  const bodyIn = useEntranceStyle(1, focused);
  const androidPull = useDougRefresh(
    <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={PULL_TINT} />,
  );

  // Remember each filter chip's scroll offset across switches without keeping 4 hidden ScrollViews mounted.
  const tabOffsetsRef = useRef(new Map<string, number>());
  const chosenTabRef = useRef(chosenTab);
  chosenTabRef.current = chosenTab;
  const prevTabRef = useRef(chosenTab);
  useEffect(() => {
    if (!virtualList) return;
    if (prevTabRef.current === chosenTab) return;
    prevTabRef.current = chosenTab;
    const saved = tabOffsetsRef.current.get(chosenTab) ?? 0;
    listRef.current?.scrollToOffset({ offset: saved, animated: false });
  }, [chosenTab, virtualList]);

  const lastScrollYRef = useRef(0);
  const scrollCap = showHero ? 240 : 24;
  const scrollFloor = showHero ? -240 : 0;
  const onListScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      // A finite number only: a list hands a `NaN` offset for a frame as it settles (as `useTabScroll`).
      // Clamp & deduplicate writes so scrolling past the header hairline threshold stays silent to Reanimated.
      const y = e?.nativeEvent?.contentOffset?.y;
      const finite = typeof y === "number" && Number.isFinite(y) ? y : 0;
      tabOffsetsRef.current.set(chosenTabRef.current, finite > 0 ? finite : 0);
      const clamped = finite < scrollFloor ? scrollFloor : finite > scrollCap ? scrollCap : finite;
      if (clamped === lastScrollYRef.current) return;
      lastScrollYRef.current = clamped;
      scrollY.value = clamped;
    },
    [scrollY, scrollCap, scrollFloor],
  );
  const searching = Boolean(query.trim());
  const listParts =
    parts?.map((part) => ({ id: part.id, pinned: part.kind === "pinned", open: isOpen(part), rows: part.rows })) ??
    null;
  const virtualItems: ChatsVirtualItem[] = useMemo(
    () =>
      virtualList && !searching
        ? buildChatsVirtualItems({
            unreadSplit,
            parts: listParts,
            halves: Boolean(openFolder || openSector),
            labList,
            sections,
            others,
            archived,
            collapsed,
            lab,
            pinsChosen: pins.chosen,
            pinnedId,
            openFolder,
            unreadOnly,
            showPinnedDoug,
          })
        : [],
    [
      virtualList,
      searching,
      unreadSplit,
      listParts,
      openSector,
      labList,
      sections,
      others,
      archived,
      collapsed,
      lab,
      pins.chosen,
      pinnedId,
      openFolder,
      unreadOnly,
      showPinnedDoug,
    ],
  );
  const agentStatesRef = useRef(agentStates);
  agentStatesRef.current = agentStates;
  const virtualActionsRef = useRef({
    toggle,
    categoryMenu: menus.categoryMenu,
    sectionTitle,
    seeAllLabel,
    openFolder,
    parts,
    partOf,
  });
  virtualActionsRef.current = {
    toggle,
    categoryMenu: menus.categoryMenu,
    sectionTitle,
    seeAllLabel,
    openFolder,
    parts,
    partOf,
  };
  const listExtraData = useMemo(
    // A part's head says who of it works and how much waits in it while closed.
    () => ({
      agentStates,
      collapsed,
      clientsHere,
      folders: labMenus.folders,
      parts: partState.collapsed,
      atWork,
      rows,
      pins: pins.pins,
    }),
    [agentStates, collapsed, clientsHere, labMenus.folders, partState.collapsed, atWork, rows, pins.pins],
  );
  const renderVirtualItem = useCallback(
    ({ item }: LegendListRenderItemProps<ChatsVirtualItem>) => {
      switch (item.type) {
        case "unread-header":
          return (
            <View style={styles.unreadHead}>
              <RNText
                accessibilityRole="header"
                maxFontSizeMultiplier={1.3}
                style={[styles.unreadLabel, { color: ink.ink3 }]}
              >
                {unreadWords.unread.toUpperCase()}
              </RNText>
              <View style={[styles.unreadCountPill, { backgroundColor: unreadPillBg }]}>
                <RNText maxFontSizeMultiplier={1.2} style={[styles.unreadCountText, { color: unreadPillInk }]}>
                  {String(item.count)}
                </RNText>
              </View>
            </View>
          );
        case "section-header": {
          const { toggle: toggleSection, categoryMenu, sectionTitle: titleOf } = virtualActionsRef.current;
          if (item.kind === "all") return <SectionLabel text={unreadWords.all} />;
          if (item.kind === "others")
            return (
              <CollapsibleSection
                title={t(modeKey(org, "shell.otherChannels"))}
                count={item.count}
                collapsed={item.collapsed}
                onToggle={() => toggleSection(OTHER_CHANNELS)}
              >
                {null}
              </CollapsibleSection>
            );
          const s = item.block;
          if (!s) return null;
          const hold = s.categoryId ? categoryMenu(s.categoryId, s.name ?? "") : undefined;
          // The section's header alone: its rows follow as items of their own.
          return (
            <CollapsibleSection
              title={titleOf(s)}
              count={s.total}
              collapsed={item.collapsed}
              onToggle={() => toggleSection(s.key)}
              panel
              {...(hold
                ? { menu: { label: t("channelCategories.options", { name: s.name ?? "" }), onPress: hold } }
                : {})}
            >
              {null}
            </CollapsibleSection>
          );
        }
        case "part-header": {
          const { parts: now, partOf: headOf } = virtualActionsRef.current;
          const part = now?.find((p) => p.id === item.id);
          // The part's head alone: its rows follow as items of their own.
          return part ? headOf(part, null) : null;
        }
        case "half-line":
          return <HalfLine />;
        case "row": {
          // Recycled rows omit `key=` so LegendList pools native row views; Android skips swipe wrappers (long press
          // holds Pin/Mute), while iOS wraps in the memoized `SwipeableChatRow` with stabilized callbacks/panes.
          const rowView = (
            <ConversationRowView
              row={item.row}
              live={item.live}
              agent={agentStatesRef.current.get(item.row.key)}
              pinned={item.pinned}
              onHold={openRowMenu}
              holdLabel={holdLabel}
              holdActions={holdActions}
              aiLimits={aiLimits}
              {...(item.row.kind === "dm" && !item.row.channelId ? { onStart: startDm } : {})}
            />
          );
          if (Platform.OS !== "ios") return rowView;
          const target = swipeActionsRef.current.pinTargetOf(item.row);
          if (!target) return rowView;
          return (
            <SwipeableChatRow
              row={item.row}
              isPinned={swipeActionsRef.current.pins.isPinned(target.kind, target.id)}
              pinLabel={pinLabel}
              unpinLabel={unpinLabel}
              muteLabel={muteLabel}
              unmuteLabel={unmuteLabel}
              agentColor={c.agent}
              onAgentColor={c.onAgent}
              mutedColor={c.muted}
              bgColor={c.bg}
              onPin={handleSwipePin}
              onMute={handleSwipeMute}
            >
              {rowView}
            </SwipeableChatRow>
          );
        }
        case "see-all": {
          const { seeAllLabel: seeAllOf, openFolder: folder } = virtualActionsRef.current;
          const s = item.block;
          if (item.kind === "section" && s)
            return (
              <SeeAllRow
                inset={CONVO_INSET}
                label={seeAllOf(s)}
                onPress={() => openKindList(s.categoryId ? categoryListKind(s.categoryId) : (s.key as ListKind))}
              />
            );
          if (item.kind === "archived")
            return (
              <SeeAllRow
                inset={CONVO_INSET}
                label={t("channel.archivedCount", { count: item.count ?? 0 })}
                onPress={() => router.push("/archived-channels")}
              />
            );
          return folder ? (
            <SeeAllRow
              inset={CONVO_INSET}
              label={t("lab.folders.edit")}
              onPress={() => router.push(categoryHref({ id: folder.id }))}
            />
          ) : null;
        }
        case "other-channel":
          return (
            <GroupedRow
              icon="lock"
              label={`#${item.channel.name}`}
              onPress={() => router.push(chatHref(item.channel.id))}
            />
          );
        case "empty-folder":
          return (
            <Text variant="small" tone="faint" style={styles.folderEmpty}>
              {item.folder ? t("lab.folders.empty") : t("lab.noUnread")}
            </Text>
          );
      }
    },
    [
      t,
      org,
      unreadWords,
      ink.ink3,
      unreadPillBg,
      unreadPillInk,
      openRowMenu,
      holdLabel,
      holdActions,
      aiLimits,
      startDm,
      pinLabel,
      unpinLabel,
      muteLabel,
      unmuteLabel,
      c.agent,
      c.onAgent,
      c.muted,
      c.bg,
      handleSwipePin,
      handleSwipeMute,
    ],
  );
  // The page's search: a large title's field of its own under it, else the field beside the small title.
  const androidSearchField = !(lab && form === "phone" && searchTabShown(liquidHere, places.length));
  const androidHeader = useMemo(
    () => (
      <>
        <Animated.View style={headIn}>
          {showHero && heroModel ? (
            <>
              <UpdateHero
                model={heroModel}
                scrollY={scrollY}
                notesOpen={notesOpen}
                paused={notesOpen}
                onToggleNotes={() => setNotesOpen((prev) => !prev)}
                onDismiss={dismissHero}
              />
              {todayStripNode}
            </>
          ) : (
            todayStripNode
          )}
          <TitleRow
            actions={foldActions}
            title={t("mobile.vidro.place.chats")}
            large={lab}
            {...(!lab ? { find: { query, onQuery: setQuery, chips: searchChips } } : {})}
            search={androidSearchField && !lab}
          />
          {lab && androidSearchField ? (
            <View style={styles.searchUnder}>
              <SearchField
                value={query}
                onChangeText={setQuery}
                placeholder={t("mobile.vidro.search")}
                onCancel={() => setQuery("")}
                returnKeyType="search"
                autoCorrect={false}
                autoCapitalize="none"
              />
              {searching ? <View style={styles.searchChips}>{searchChips}</View> : null}
            </View>
          ) : null}
          {searching ? undefined : labChips}
        </Animated.View>
        <Animated.View style={bodyIn}>
          {searching ? (
            <SearchResults q={query.trim()} filter={kind} onFilter={setKind} />
          ) : (
            <>
              <AndroidAppUpdateNotice />
              <SetupNotice />
              {lab ? null : <HouseTextsNotice />}
              {lab ? null : <OutageNotices />}
              {lab ? null : <AiLimitNotices />}
              {list.stale ? <HomeServerNotice retry={list.refetch} /> : null}
              {inColumn ? null : (
                <>
                  {lab ? null : (
                    <SectionErrorBoundary component="HomeWidgets" screen="/">
                      <HomeWidgets />
                    </SectionErrorBoundary>
                  )}
                </>
              )}
              {showPinnedDoug && pinnedRow ? (
                <PinnedDougCard
                  row={pinnedRow}
                  agent={agentStates.get(pinnedRow.key)}
                  onStart={startDm}
                  onHold={openRowMenu}
                  holdLabel={holdLabel}
                />
              ) : null}
            </>
          )}
        </Animated.View>
      </>
    ),
    [
      headIn,
      showHero,
      heroModel,
      scrollY,
      notesOpen,
      dismissHero,
      todayStripNode,
      foldActions,
      t,
      lab,
      inColumn,
      query,
      searchChips,
      androidSearchField,
      searching,
      labChips,
      bodyIn,
      kind,
      list.stale,
      list.refetch,
      showPinnedDoug,
      pinnedRow,
      agentStates,
      startDm,
      openRowMenu,
      holdLabel,
    ],
  );
  const listContentStyle = useMemo(
    () => ({
      paddingTop: chrome.top,
      paddingBottom: chrome.end + (foot?.height ?? 0),
    }),
    [chrome.top, chrome.end, foot?.height],
  );
  const androidBody = (
    <>
      {BLUR_TARGETS ? <LendBlur target={blurTargetRef} /> : null}
      {panePart === "column" ? null : <Stage />}
      <LivePause paused={!focused}>
        <ChatsRowEnvProvider org={org ?? null} orgId={orgId} dir={dir} allChannels={allChannels} aiLimits={aiLimits}>
          <SectionErrorBoundary component="ChatsList" screen="/">
            <Animated.View style={[styles.root, reconnect.style]}>
              <LegendList
                ref={listRef}
                data={virtualItems}
                renderItem={renderVirtualItem}
                keyExtractor={chatsItemKey}
                getItemType={getChatsItemType}
                estimatedItemSize={CHATS_DIRECT_SIZE}
                drawDistance={450}
                recycleItems
                maintainVisibleContentPosition={false}
                extraData={listExtraData}
                ListHeaderComponent={androidHeader}
                onScroll={onListScroll}
                scrollEventThrottle={16}
                refreshControl={androidPull.refreshControl}
                contentInsetAdjustmentBehavior="never"
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={listContentStyle}
              />
            </Animated.View>
          </SectionErrorBoundary>
        </ChatsRowEnvProvider>
      </LivePause>
    </>
  );
  // The list under the top bar is what the bar's glass blurs on Android 12 and later; the bar and the foot sit beside
  // it, never inside what they blur.
  const androidHome = (
    <View style={styles.root}>
      {BLUR_TARGETS ? (
        <BlurTargetView ref={blurTargetRef} style={styles.root}>
          <AndroidBlurTargetProvider value={null}>{androidBody}</AndroidBlurTargetProvider>
        </BlurTargetView>
      ) : (
        <View ref={blurTargetRef} style={styles.root}>
          {androidBody}
        </View>
      )}
      <AndroidBlurTargetProvider value={BLUR_TARGETS ? blurTargetRef : null}>
        {showHero ? null : (
          <SectionErrorBoundary component="PullDoug" screen="/" silent>
            <PullDoug y={scrollY} top={chrome.top} refreshing={androidPull.refreshing} done={androidPull.done} />
          </SectionErrorBoundary>
        )}
        <TabTop y={scrollY} paused={!focused} room={reconnect.room} />
        {foot?.node}
      </AndroidBlurTargetProvider>
    </View>
  );

  const notesShown = Boolean(showHero && heroModel && notesOpen);
  return (
    <View style={styles.root}>
      <WhileOnShow orgId={orgId} />
      {/* Under the open release notes the page rests: its loops stop and
          a screen reader stays in the notes. */}
      <LivePause paused={notesShown}>
        <View
          style={styles.root}
          accessibilityElementsHidden={notesShown}
          importantForAccessibility={notesShown ? "no-hide-descendants" : "auto"}
        >
          {/* The rows read who is here, the clock and the channels from one place: each on its own, a dozen reads a row
              was most of what drawing the list cost. */}
          {virtualList ? (
            androidHome
          ) : (
            <ChatsRowEnvProvider
              org={org ?? null}
              orgId={orgId}
              dir={dir}
              allChannels={allChannels}
              aiLimits={aiLimits}
            >
              {tabScreen}
            </ChatsRowEnvProvider>
          )}
        </View>
      </LivePause>
      {showHero && heroModel && notesOpen ? (
        <LivePause paused={!focused}>
          <UpdateHeroChangelog
            model={heroModel}
            paused={!focused}
            onClose={() => setNotesOpen(false)}
            onDismiss={dismissHero}
          />
        </LivePause>
      ) : null}
    </View>
  );
}

/** Conversations drawn in the frame a chip is pressed: a tall phone's screen of them. */
const FIRST_ROWS = 12;

/** Lists kept drawn behind the one on show: the last chips the person was in. */
const KEPT_TABS = 4;

/**
 * The chips whose whole list is drawn, the latest first. A chip pressed for the first time draws its first rows now and
 * joins them right after, in a transition: the tap answers in the next frame however long the list is.
 */
function useKeptTabs(tab: string, enabled = true): readonly string[] {
  const [kept, setKept] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const frame = requestAnimationFrame(() =>
      startTransition(() =>
        setKept((k) => (k[0] === tab ? k : [tab, ...k.filter((x) => x !== tab)].slice(0, KEPT_TABS))),
      ),
    );
    return () => cancelAnimationFrame(frame);
  }, [tab, enabled]);
  return kept;
}

/**
 * Memoized swipe wrapper for conversation rows: stabilizes `pinPane`, `mutePane`, and `onAction` handlers across
 * renders without querying `rowActionsOf()` for every row on every list update.
 */
const SwipeableChatRow = memo(function SwipeableChatRow({
  row,
  isPinned,
  pinLabel,
  unpinLabel,
  muteLabel,
  unmuteLabel,
  agentColor,
  onAgentColor,
  mutedColor,
  bgColor,
  onPin,
  onMute,
  children,
}: {
  row: ConversationRow;
  isPinned: boolean;
  pinLabel: string;
  unpinLabel: string;
  muteLabel: string;
  unmuteLabel: string;
  agentColor: string;
  onAgentColor: string;
  mutedColor: string;
  bgColor: string;
  onPin: (row: ConversationRow) => void;
  onMute: (row: ConversationRow) => void;
  children: ReactNode;
}) {
  const latest = useRef({ row, onPin, onMute });
  latest.current = { row, onPin, onMute };
  const handlePin = useCallback(() => latest.current.onPin(latest.current.row), []);
  const handleMute = useCallback(() => latest.current.onMute(latest.current.row), []);
  const isChannel = row.kind === "channel";
  const isMuted = isChannel && row.muted;
  const right = useMemo(() => {
    const pinPane = {
      label: isPinned ? unpinLabel : pinLabel,
      icon: "pin" as const,
      color: agentColor,
      ink: onAgentColor,
      onAction: handlePin,
    };
    if (!isChannel) return pinPane;
    const mutePane = {
      label: isMuted ? unmuteLabel : muteLabel,
      icon: "mute" as const,
      color: mutedColor,
      ink: bgColor,
      onAction: handleMute,
    };
    return [pinPane, mutePane];
  }, [
    isPinned,
    isChannel,
    isMuted,
    pinLabel,
    unpinLabel,
    muteLabel,
    unmuteLabel,
    agentColor,
    onAgentColor,
    mutedColor,
    bgColor,
    handlePin,
    handleMute,
  ]);
  return (
    <SwipeRow right={right}>
      {/* On the stage itself (its lights show through), the swipe's panes hidden until it moves. */}
      <View>{children}</View>
    </SwipeRow>
  );
});

/**
 * The chosen chip's list, the ones seen before drawn out of sight as they were left: going back to Todas shows rows
 * that already exist instead of making each again. A hidden one costs nothing meanwhile (its element is the same, its
 * loops rest) and is brought up to date as it shows.
 */
function KeptLists({
  shown,
  kept,
  pressed,
  children,
}: {
  shown: string;
  kept: readonly string[];
  pressed: PressedTab;
  children: ReactNode;
}) {
  const lists = useRef(new Map<string, ReactNode>());
  lists.current.set(shown, children);
  for (const tab of lists.current.keys()) if (tab !== shown && !kept.includes(tab)) lists.current.delete(tab);
  const now = usePressedTab(pressed, shown);
  const front = lists.current.has(now) ? now : shown;
  return [...lists.current].map(([tab, list]) => (
    <View key={tab} style={tab === front ? null : styles.away}>
      <LivePause paused={tab !== front}>{list}</LivePause>
    </View>
  ));
}

/** The chip just pressed, until the screen has caught up with it: read by the two parts that answer the press. */
type PressedTab = ReturnType<typeof createPressedTab>;
function createPressedTab() {
  let tab: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => tab,
    set: (next: string | null) => {
      if (next === tab) return;
      tab = next;
      for (const l of listeners) l();
    },
    follow: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const usePressedTab = (pressed: PressedTab, chosen: string) =>
  useSyncExternalStore(pressed.follow, pressed.get, pressed.get) ?? chosen;

/** The chips, the one pressed lit in the frame of the press. */
function TabFilters({
  pressed,
  value,
  ...rest
}: ComponentProps<typeof Filters> & { value: string; pressed: PressedTab }) {
  return <Filters {...rest} value={usePressedTab(pressed, value)} />;
}

/**
 * What follows the screen's focus at once, drawing nothing: the screen the person chose to open when the app starts
 * goes over Conversas, once (ADR 0108), and who is working is asked again while the list shows. Read in the list
 * itself, the focus drew every row again in the middle of opening a conversation.
 */
function WhileOnShow({ orgId }: { orgId: string }) {
  const qc = useQueryClient();
  const focused = useIsFocused();
  useOpenStart(focused);
  useEffect(() => {
    if (!focused) return;
    const timer = setInterval(() => void qc.invalidateQueries({ queryKey: keys.working(orgId) }), WORKING_POLL_MS);
    return () => clearInterval(timer);
  }, [focused, qc, orgId]);
  // The first conversation opens as fast as the next ones.
  useEffect(() => (focused ? warmConversation() : undefined), [focused]);
  return null;
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  away: { display: "none" },
  folderEmpty: { paddingHorizontal: 22, paddingVertical: 8 },
  // Android's field under the large title: the page's sides, 8 under the title and 8 over what follows.
  searchUnder: { paddingHorizontal: PAGE_X, paddingTop: 8, paddingBottom: 8 },
  searchChips: { paddingTop: 8 },
  // The chips sit 4 under the title's row and 8 over the first conversation.
  chips: { paddingTop: 0, paddingBottom: 6 },
  // The widgets 8 under the top bar.
  widgets: { paddingTop: 8 },
  // A closed part's faces of who works and its unread count, 4 apart.
  partSummary: { flexDirection: "row", alignItems: "center", gap: 4 },
  unreadHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: SCREEN_X + 6,
    paddingTop: 12,
    paddingBottom: 4,
  },
  unreadLabel: {
    fontFamily: DB_FONTES.texto500,
    fontSize: 10.5,
    letterSpacing: 1.5,
  },
  unreadCountPill: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 6,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  unreadCountText: {
    fontFamily: DB_FONTES.texto700,
    fontSize: 10.5,
    lineHeight: 13,
    fontVariant: ["tabular-nums"],
  },
});

/**
 * Isolates reactive list environment subscriptions (`useNow`, `usePresenceOf`, `useWhen`, text scale) inside a
 * memoized subtree boundary so periodic heartbeats never re-render `Home` or rebuild its header callbacks.
 */
const ChatsRowEnvProvider = memo(function ChatsRowEnvProvider({
  org,
  orgId,
  dir,
  allChannels,
  aiLimits,
  children,
}: {
  org: OrgSummary | null;
  orgId: string;
  dir: Directory;
  allChannels: readonly Channel[] | undefined;
  aiLimits: readonly AiLimit[];
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const { scheme } = useTheme();
  const reduced = useReducedMotion();
  const { fontScale } = useWindowDimensions();
  const appScale = useTextScale();
  const when = useWhen();
  const presenceOf = usePresenceOf();
  const now = useNow(WORK_TICK_MS);
  const preview = useConvoPreview();
  const prefetch = usePrefetchMessages(orgId);
  const channelById = useMemo(() => new Map((allChannels ?? []).map((ch) => [ch.id, ch])), [allChannels]);
  const rowEnv = useMemo<ChatsRowEnv>(
    () => ({
      org,
      dir,
      presenceOf,
      when,
      channelById,
      now,
      aiLimits,
      prefetch,
      t,
      language: i18n.language,
      colors: c,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    }),
    [
      org,
      dir,
      presenceOf,
      when,
      channelById,
      now,
      aiLimits,
      prefetch,
      t,
      i18n.language,
      c,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    ],
  );
  return <ChatsRowEnvContext.Provider value={rowEnv}>{children}</ChatsRowEnvContext.Provider>;
});
