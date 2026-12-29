import {
  type AiLimit,
  type Channel,
  type OrgSummary,
  useAiLimits,
  useChannelCategories,
  useChannels,
  usePrefetchMessages,
} from "@dougbot/client";
import { WORK_TICK_MS } from "@dougbot/client/lib/agent-work";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { LegendList } from "@legendapp/list/react-native";
import { memo, type ReactNode, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { RefreshControl, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { SkeletonList, useConvoPreview, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { useTextScale } from "@/ui/text-scale";
import { useReducedMotion } from "@/ui/theme";
import { mayCreate } from "../new/logic";
import { FirstUse, LoadFailed } from "../shared/FirstUse";
import { type Directory, useColors, useDirectory, useNow, useOrgId, usePullRefresh, useWhen } from "../shared/hooks";
import { FocusLive, PushedHeader } from "../shared/parts";
import { useConversations, useWorkingNow } from "../shared/queries";
import { usePresenceOf } from "../status/hooks";
import { ConversationRowView } from "./ConversationRowView";
import { type ConversationRow, type ListKind, rowsOfKind, withoutQuietGeneral, withRightHand } from "./logic";
import { type ChatsRowEnv, ChatsRowEnvContext } from "./row-env";
import { useAgentRowStates } from "./useHomeNow";
import { useHidesQuietGeneral } from "./useLabSource";
import { useWaitingItems } from "./useWaitingItems";

/** A row's height (`ListRow`'s 76): the list's guess before it measures, so a long list opens at once. */
const ROW_HEIGHT = 62;
const NO_LIMITS: readonly AiLimit[] = [];
const conversationRowKey = (r: ConversationRow) => r.key;
const conversationRowType = (r: ConversationRow) => r.kind;

/**
 * Every conversation of one kind, pushed from a section's "Ver todos" on Conversas (agents, channels,
 * people), by latest activity, in Conversas' rows (an agent's says it waits on you, or what it is doing). A personal
 * workspace (ADR 0159) titles its channels as group conversations and, as on the home, leaves a quiet #general out
 * while its person is alone in it.
 */
export function ConversationListScreen({ kind, categoryId }: { kind: ListKind; categoryId?: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const list = useConversations();
  const dir = useDirectory();
  const orgId = useOrgId();
  const categories = useChannelCategories(orgId);
  const allChannels = useChannels(orgId).data;
  const aiLimits = useAiLimits(orgId).data?.alerts ?? NO_LIMITS;
  // One channel category's "Ver todos": its channels, titled with its name.
  const category = categoryId ? categories.data?.find((x) => x.id === categoryId) : undefined;
  const inCategory = (r: ConversationRow) => r.kind === "channel" && r.categoryId === categoryId;
  const hideGeneral = useHidesQuietGeneral();
  // The right hand is one of Agentes' rows, by its latest message (docs/adr/doug-0014-latest-first.md).
  const all = withoutQuietGeneral(withRightHand(list.rows, rightHandOf(dir.agents)), hideGeneral);
  const rows = categoryId ? rowsOfKind(all, "channels").filter(inCategory) : rowsOfKind(all, kind);
  const work = useWorkingNow();
  const waiting = useWaitingItems();
  const agentStates = useAgentRowStates(list.rows, work, waiting.items);
  const agentStatesRef = useRef(agentStates);
  agentStatesRef.current = agentStates;
  const pull = usePullRefresh(list.refetch);
  const renderRow = useCallback(
    ({ item }: { item: ConversationRow }) => (
      <ConversationRowView row={item} live agent={agentStatesRef.current.get(item.key)} aiLimits={aiLimits} />
    ),
    [aiLimits],
  );
  const { org } = useOrg();
  const personal = isPersonal(org);
  const title = categoryId
    ? (category?.name ?? "")
    : kind === "channels" && personal
      ? t("shell.channelsPersonal")
      : t(`mobile.chats.section.${kind}`);
  const firstStep =
    categoryId || kind === "channels"
      ? {
          place: "channels" as const,
          acts: mayCreate(org, "channel"),
          label: t(personal ? "shell.sidebarMenu.newChannelPersonal" : "mobile.empty.channels.action"),
          onPress: () => router.push("/new-channel"),
        }
      : kind === "people"
        ? {
            place: "people" as const,
            acts: mayCreate(org, "invite"),
            label: t("members.inviteTitle"),
            onPress: () => router.push("/invite-people"),
          }
        : {
            place: "chats" as const,
            acts: true,
            label: t("mobile.empty.chats.action"),
            icon: "chat" as const,
            onPress: () => router.push("/new-chat"),
          };
  return (
    <View style={[styles.screen, { backgroundColor: c.bg }]}>
      <PushedHeader title={title} solid={false} />
      <FocusLive>
        <ConversationListEnvProvider
          org={org ?? null}
          orgId={orgId}
          dir={dir}
          allChannels={allChannels}
          aiLimits={aiLimits}
        >
          {/* Virtualized and recycled: only visible rows stay mounted, pooling native row views across scroll. */}
          <LegendList
            data={list.loading || (list.failed && rows.length === 0) ? [] : rows}
            keyExtractor={conversationRowKey}
            getItemType={conversationRowType}
            renderItem={renderRow}
            estimatedItemSize={ROW_HEIGHT}
            recycleItems={true}
            extraData={agentStates}
            contentInsetAdjustmentBehavior="automatic"
            refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
            contentContainerStyle={{ paddingTop: 4, paddingBottom: insets.bottom + 24 }}
            ListEmptyComponent={
              list.loading ? (
                // The quiet rows of the list, the same height as the ones that replace them.
                <SkeletonList convo rows={6} />
              ) : list.failed ? (
                <LoadFailed onRetry={() => void list.refetch()} />
              ) : (
                <FirstUse {...firstStep} />
              )
            }
          />
        </ConversationListEnvProvider>
      </FocusLive>
    </View>
  );
}

const ConversationListEnvProvider = memo(function ConversationListEnvProvider({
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
  const colors = useColors();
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
  const env = useMemo<ChatsRowEnv>(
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
      colors,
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
      colors,
      scheme,
      preview,
      fontScale,
      appScale,
      reduced,
    ],
  );
  return <ChatsRowEnvContext.Provider value={env}>{children}</ChatsRowEnvContext.Provider>;
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
});
