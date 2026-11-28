import {
  keys,
  useArchivedChannels,
  useChannelCategories,
  useChannels,
  useMuteChannel,
  usePortalOverview,
} from "@dougbot/client";
import { canTalk } from "@dougbot/client/lib/audience";
import { waitingComputerByAgent } from "@dougbot/client/lib/machine-outages";
import { groupsAreClients } from "@dougbot/client/lib/portal";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { WORKING_POLL_MS } from "@dougbot/client/lib/working";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import { useQueryClient } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, RefreshControl, StyleSheet, View } from "react-native";
import Animated, { Easing, FadeIn } from "react-native-reanimated";
import { useOrg } from "@/providers/org";
import { Filters, GroupedRow, Icon, PULL_TINT, PullOrbit, SkeletonList, SwipeRow, Text, useReducedMotion } from "@/ui";
import { router } from "@/ui/navigation";
import { AiLimitNotices } from "../ai/AiLimitNotices";
import { useCategoryMenus } from "../categories/menus";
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
import { useColors, useDirectory, useMeId, useOrgId, usePullRefresh } from "../shared/hooks";
import { useConversations, useHiddenAgents, useWorkingNow } from "../shared/queries";
import { SheetHostProvider } from "../shared/SheetHost";
import { useTabHeader } from "../shared/tabHeader";
import { TabScreen } from "../shell/TabScreen";
import { ConversationRowView } from "./ConversationRowView";
import { DeletingNotice } from "./DeletingNotice";
import { FirstAgentEmpty } from "./Greeting";
import { CollapsibleSection, SeeAllRow, useHomeCollapsed } from "./HomeSection";
import { HomeServerError, HomeServerNotice } from "./HomeServerError";
import { type LabRow, labHome } from "./lab-list";
import { useLabMenus } from "./lab-menus";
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
import { usePins } from "./pins";
import { useAgentRowStates } from "./useHomeNow";
import { useWaitingItems } from "./useWaitingItems";

/** Rows of the home whose agent moves (a long list stays light). */
const LIVE_ROWS = 6;

/** A section's "Ver todos", pushed: a kind, or one channel category (ADR 0080). */
/** The loaded rows coming in over the quiet rows they replace: short, an ease out, never a pop. */
const ROWS_IN = FadeIn.duration(180).easing(Easing.bezier(0.23, 1, 0.32, 1));

export const openKindList = (kind: ListKind | `category-${string}`) => router.push(`/conversations/${kind}`);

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

export function ChatsScreen() {
  return (
    <SheetHostProvider>
      <Home />
    </SheetHostProvider>
  );
}

function Home() {
  const reduced = useReducedMotion();
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const { org } = useOrg();
  const personal = isPersonal(org);
  const hideGeneral = useHidesQuietGeneral();
  const qc = useQueryClient();
  const focused = useIsFocused();
  // What the person chose to open when the app starts goes over Conversas, once (ADR 0108).
  useOpenStart(focused);
  // The bar holds DougBot's signature alone: Buscar is one of the tools, "+" is in their "Mais".
  const header = useTabHeader();
  // Procurar in place: the roster and the messages that match, as the words come; a chip keeps one kind.
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<SearchFilter>("all");
  const kinds: { key: SearchFilter; label: string }[] = [
    { key: "all", label: t("mobile.find.filter.all") },
    { key: "chats", label: t("mobile.find.conversations") },
    { key: "messages", label: t("mobile.find.messages") },
    { key: "files", label: t("mobile.find.files") },
  ];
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
  const menus = useCategoryMenus();
  const mute = useMuteChannel(orgId);

  useEffect(() => {
    if (!focused) return;
    const timer = setInterval(() => void qc.invalidateQueries({ queryKey: keys.working(orgId) }), WORKING_POLL_MS);
    return () => clearInterval(timer);
  }, [focused, qc, orgId]);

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
  const allRows = withRightHand(list.rows, rightHand && canTalk(rightHand) ? rightHand : undefined);
  const rows = withoutPinnedAgent(allRows, pinnedId);
  const pinnedRow = pinnedId
    ? allRows.find((r) => r.kind === "dm" && r.with.type === "agent" && r.with.id === pinnedId)
    : undefined;
  const starters = useMemo(
    () => withoutPinnedAgent(agentStarters(dir.agents, hidden), pinnedId),
    [dir.agents, hidden, pinnedId],
  );
  const pins = usePins();
  // The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26), the web's rule: one list as a chat
  // app's, the Doug first, the pins, then everything by its last message; sections only for the person's categories.
  // Modo Dev and a personal workspace keep the sections below.
  const lab = labShape(org);
  const labMenus = useLabMenus(pinnedId);
  const labList = lab
    ? labHome(
        [
          ...withoutQuietGeneral(allRows, hideGeneral).filter(
            (r) => !(r.kind === "dm" && r.with.type === "agent" && hidden.has(r.with.id)),
          ),
          ...agentStarters(dir.agents, hidden),
        ],
        pins.pins,
        labMenus.folders,
        pinnedId,
        labMenus.nameOf,
      )
    : null;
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
  // One conversation's row: its long press (the lab's menu or the sections'), and swiped left Fixar no topo (or
  // Desafixar) and on a channel Silenciar (or Reativar), on panes.
  const rowMenus = lab ? labMenus : menus;
  // Rows whose agent moves, counted as they are drawn (a long list stays light).
  let live = 0;
  const rowOf = (r: ConversationRow, i: number, shown: boolean, pinned: boolean) => {
    const view = (
      <ConversationRowView
        key={r.key}
        row={r}
        divider={i > 0}
        compact
        live={shown && live++ < LIVE_ROWS}
        agent={agentStates.get(r.key)}
        pinned={pinned}
        onHold={rowMenus.openRowMenu}
        holdLabel={t("sidebarPins.pin")}
        holdActions={rowMenus.rowActionsOf}
        {...(r.kind === "dm" && !r.channelId ? { onStart: startDm } : {})}
      />
    );
    // Swiped left: Fixar no topo (or Desafixar), the menu's first action, and on a channel Silenciar (or
    // Reativar) beside it, on panes; the row stays opaque over them (the hairline and the sky never show).
    const pin = rowMenus.rowActionsOf(r).find((a) => a.key === "pin");
    if (!pin) return view;
    const pinPane = {
      label: pin.label,
      icon: "pin" as const,
      color: c.agent,
      ink: c.onAgent,
      onAction: pin.run,
    };
    const mutePane =
      r.kind === "channel"
        ? {
            label: t(r.muted ? "mobile.chats.swipe.unmute" : "mobile.chats.swipe.mute"),
            icon: "mute" as const,
            color: c.muted,
            ink: c.bg,
            onAction: () => mute.mutate({ channelId: r.channelId, muted: !r.muted }),
          }
        : null;
    return (
      <SwipeRow key={r.key} right={mutePane ? [pinPane, mutePane] : pinPane}>
        {/* On the stage itself (its lights show through), the swipe's panes hidden until it moves. */}
        <View>{view}</View>
      </SwipeRow>
    );
  };
  // The lab's list: the pinned rows, each of the person's categories under its name (its "⋯" renames or deletes it),
  // then the rest, under "Conversas" only once a category exists.
  const labRowsOf = (rows: readonly LabRow[], pinned: boolean) =>
    rows.map((r, i) => rowOf(r.row, i, true, pinned && !(r.row.kind === "dm" && r.row.with.id === pinnedId)));
  const labView = labList ? (
    <>
      {labList.pinned.length > 0 ? <View>{labRowsOf(labList.pinned, pins.chosen)}</View> : null}
      {labList.folders.map(({ folder, rows }) => (
        <View key={folder.id}>
          <View style={styles.folderHead}>
            <SectionLabel text={folder.name} />
            <Pressable
              onPress={() => labMenus.folderMenu(folder)}
              accessibilityRole="button"
              accessibilityLabel={t("lab.folders.options", { name: folder.name })}
              hitSlop={10}
              style={styles.folderMore}
            >
              <Icon name="more" size={18} color={c.muted} />
            </Pressable>
          </View>
          {rows.length > 0 ? (
            labRowsOf(rows, false)
          ) : (
            <Text variant="small" tone="faint" style={styles.folderEmpty}>
              {t("lab.folders.empty")}
            </Text>
          )}
        </View>
      ))}
      {labList.rest.length > 0 ? (
        <View>
          {labList.folders.length > 0 ? <SectionLabel text={t("lab.conversations")} /> : null}
          {labRowsOf(labList.rest, false)}
        </View>
      ) : null}
      <SeeAllRow label={t("lab.folders.new")} onPress={labMenus.newFolder} />
    </>
  ) : null;

  return (
    <TabScreen
      title={t("mobile.vidro.place.chats")}
      // No large title and no greeting: the signature in the island says where you are, the tools lead.
      bare
      {...header}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={PULL_TINT} />}
      pullMark={<PullOrbit refreshing={pull.refreshing} />}
      find={{
        query,
        onQuery: setQuery,
        chips: <Filters items={kinds} value={kind} onChange={(k) => setKind(k as SearchFilter)} />,
      }}
    >
      {query.trim() ? (
        <SearchResults q={query.trim()} filter={kind} />
      ) : (
        <>
          {/* Being deleted, its line comes first and alone: its work stopped, nothing else is news (ADR 0088 §7). */}
          {org?.deletion ? (
            <DeletingNotice />
          ) : (
            <>
              <SetupNotice />
              <OutageNotices />
              <AiLimitNotices />
            </>
          )}
          {list.stale && !failed ? <HomeServerNotice retry={list.refetch} /> : null}
          {failed || empty || list.loading ? null : (
            <>
              {/* The redesign's widgets (rule 11): Decisões and Alterações first, two to a page, hold to edit. The
                  lab's list is the conversations alone, as a chat app's. */}
              {lab ? null : <HomeWidgets />}
              {/* Fixado: Doug's conversation, his logo for a face (rule 6). The lab's list puts him first itself. */}
              {pinnedRow && !lab ? (
                <View>
                  <SectionLabel text={t("mobile.vidro.home.pinned")} />
                  <ConversationRowView
                    row={pinnedRow}
                    compact={false}
                    live
                    agent={agentStates.get(pinnedRow.key)}
                    {...(pinnedRow.kind === "dm" && !pinnedRow.channelId ? { onStart: startDm } : {})}
                  />
                </View>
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
                <SkeletonList rows={4} />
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
                  <SkeletonList rows={2} />
                </CollapsibleSection>
              )}
            </>
          ) : (
            // The rows land where the quiet rows stood (the same 76 high): a short fade, never a jump or a pop.
            <Animated.View entering={reduced ? undefined : ROWS_IN}>
              {labView ??
                sections.map((s) => {
                  const off = collapsed.includes(s.key);
                  const row = (r: ConversationRow, i: number, shown: boolean) =>
                    // The pin mark only for what the person pinned, not day one's default (every agent they made).
                    rowOf(r, i, shown, pins.chosen && i < (s.pinned ?? 0));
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
                      {...(s.categoryId && s.unread.length > 0
                        ? { kept: s.unread.map((r, i) => row(r, i, true)) }
                        : {})}
                      {...(hold
                        ? { menu: { label: t("channelCategories.options", { name: s.name ?? "" }), onPress: hold } }
                        : {})}
                    >
                      {s.rows.map((r, i) => row(r, i, !off))}
                      {s.more ? (
                        <SeeAllRow
                          label={seeAllLabel(s)}
                          onPress={() =>
                            openKindList(s.categoryId ? categoryListKind(s.categoryId) : (s.key as ListKind))
                          }
                        />
                      ) : null}
                    </CollapsibleSection>
                  );
                })}
            </Animated.View>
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
              label={t("channel.archivedCount", { count: archived })}
              onPress={() => router.push("/archived-channels")}
            />
          ) : null}
        </>
      )}
    </TabScreen>
  );
}

const styles = StyleSheet.create({
  folderHead: { flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", paddingRight: 16 },
  folderMore: { paddingBottom: 2 },
  folderEmpty: { paddingHorizontal: 22, paddingVertical: 8 },
});
