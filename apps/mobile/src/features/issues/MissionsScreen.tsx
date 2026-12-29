import { LegendList, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { RefreshControl } from "react-native";
import { SkeletonList } from "@/ui";
import { ConversationRowView } from "../chats/ConversationRowView";
import { type ConversationRow, threadRows, threadSections } from "../chats/logic";
import { ChatsRowEnvHost } from "../chats/row-env-host";
import { usePullRefresh } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { useConversations } from "../shared/queries";
import { RetryLine, TeamSkyEmpty } from "../shared/TeamSkyEmpty";

/** Rows whose agent moves (a long list stays light). */
const LIVE_ROWS = 8;
/** Estimated mission row height (includes "Missão · #canal" over-line). */
const MISSION_ROW_HEIGHT = 76;

const keyOf = (r: ConversationRow) => r.key;

/**
 * Missões, pushed from Tarefas (ADR doug-0018): a mission is a task an agent runs with a plan, so it lives with the
 * tasks, not under a list of conversations. Conversas' rows, each with its faint line ("Missão · #produto") over the
 * name and its state as words (amber for what waits on you, the orbit for who works); what ended at the end.
 * Loading: rows of its own shape. Empty: the sky with the team.
 */
export function MissionsScreen() {
  const { t } = useTranslation();
  const list = useConversations();
  const rows = useMemo(
    () => threadSections(threadRows(list.rows)).find((s) => s.key === "missions")?.rows ?? [],
    [list.rows],
  );
  const pull = usePullRefresh(() => list.refetch());
  const renderRow = useCallback(
    ({ item, index }: LegendListRenderItemProps<ConversationRow>) => (
      <ConversationRowView row={item} live={index < LIVE_ROWS} />
    ),
    [],
  );
  const data = list.loading || (list.failed && rows.length === 0) ? [] : rows;
  return (
    <PushedLargeTitle
      title={t("missions.title")}
      renderContent={({ header, onScroll, contentContainerStyle }) => (
        <ChatsRowEnvHost>
          <LegendList
            data={data}
            keyExtractor={keyOf}
            renderItem={renderRow}
            estimatedItemSize={MISSION_ROW_HEIGHT}
            recycleItems
            onScroll={onScroll}
            scrollEventThrottle={16}
            contentInsetAdjustmentBehavior="automatic"
            refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
            contentContainerStyle={contentContainerStyle}
            ListHeaderComponent={header}
            ListEmptyComponent={
              list.loading ? (
                <SkeletonList convo rows={3} />
              ) : list.failed && rows.length === 0 ? (
                <RetryLine onRetry={() => void list.refetch()} />
              ) : (
                <TeamSkyEmpty title={t("mobile.missions.emptyTitle")} text={t("mobile.missions.emptyText")} />
              )
            }
          />
        </ChatsRowEnvHost>
      )}
    />
  );
}
