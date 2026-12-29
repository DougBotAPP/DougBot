import { type KanbanBoardSummary, useKanbanBoards } from "@dougbot/client";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { RefreshControl, StyleSheet, View } from "react-native";
import { Button, EmptyState, GroupedList, GroupedRow, IconButton, SkeletonList } from "@/ui";
import { useOrgId, usePullRefresh } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { openKanban, openNewKanban } from "./nav";

const BoardRow = memo(function BoardRow({ board }: { board: KanbanBoardSummary }) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => openKanban(board.id), [board.id]);
  const sub = useMemo(
    () =>
      [
        board.kind === "crm" ? t("mobile.kanban.crmBadge") : null,
        board.audience && board.audience.mode !== "everyone" ? t("mobile.kanban.privateBadge") : null,
        t("mobile.kanban.cards", { count: board.cards }),
        t("mobile.kanban.doneCount", { count: board.done }),
      ]
        .filter(Boolean)
        .join(" · "),
    [board.kind, board.audience, board.cards, board.done, t],
  );
  return <GroupedRow icon="list" label={board.name} labelLines={2} sub={sub} chevron onPress={handlePress} />;
});

/**
 * Quadros on the phone (docs/adr/doug-0050-boards.md), pushed from the home's tools: every board of the workspace, the
 * latest changed first, each with how many cards it holds and how many are done. "+" makes a new one.
 */
export function BoardsScreen() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const boards = useKanbanBoards(orgId);
  const pull = usePullRefresh(boards.refetch);
  const list = useMemo(
    () => [...(boards.data ?? [])].sort((a, b) => (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0)),
    [boards.data],
  );
  return (
    <PushedLargeTitle
      title={t("mobile.kanban.title")}
      grouped
      right={<IconButton icon="plus" label={t("mobile.kanban.newBoard")} onPress={openNewKanban} />}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      <View style={styles.in}>
        {boards.isLoading ? (
          <SkeletonList rows={4} />
        ) : !boards.data ? (
          <RetryLine onRetry={() => void boards.refetch()} />
        ) : list.length === 0 ? (
          <EmptyState
            size="panel"
            icon="list"
            title={t("mobile.kanban.emptyTitle")}
            subtitle={t("mobile.kanban.emptyText")}
            action={<Button variant="primary" label={t("mobile.kanban.newBoard")} onPress={openNewKanban} />}
          />
        ) : (
          <GroupedList>
            {list.map((b) => (
              <BoardRow key={b.id} board={b} />
            ))}
          </GroupedList>
        )}
      </View>
    </PushedLargeTitle>
  );
}

const styles = StyleSheet.create({
  in: { paddingHorizontal: 16, gap: 16 },
});
