import { type KanbanBoardSummary, useKanbanBoards } from "@dougbot/client";
import { relativeTime } from "@dougbot/client/lib/format";
import { Button, EmptyState, Icon, PageHeader } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { NewBoardDialog } from "@/components/kanban/NewBoardDialog";
import { ErrorState, LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useNow } from "@/hooks/useNow";
import "./kanban.css";

/**
 * Quadros (docs/adr/doug-0050-boards.md): the workspace's boards, newest change first, each a card with its name, its
 * description, how many cards and how many are done, and when it last changed. "Novo quadro" makes one from a
 * template. Every member who may post sees and edits them all.
 */
export function KanbanPage() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const boards = useKanbanBoards(org.id);
  const [creating, setCreating] = useState(false);
  const list = [...(boards.data ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const empty = boards.data !== undefined && list.length === 0;
  return (
    <div className="page page--list kanban">
      <PageHeader
        title={t("kanban.title")}
        meta={t("kanban.subtitle")}
        actions={
          !empty && (
            <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
              {t("kanban.new")}
            </Button>
          )
        }
      />
      {boards.isLoading && <LoadingCards count={3} />}
      {boards.isError && !boards.data && <ErrorState error={boards.error} onRetry={() => void boards.refetch()} />}
      {empty && (
        <EmptyState
          size="page"
          icon="table"
          title={t("kanban.empty.title")}
          actions={
            <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
              {t("kanban.new")}
            </Button>
          }
        >
          {t("kanban.empty.text")}
        </EmptyState>
      )}
      {list.length > 0 && (
        <ul className="kb-boards" aria-label={t("kanban.title")}>
          {list.map((b) => (
            <li key={b.id}>
              <BoardCard board={b} />
            </li>
          ))}
        </ul>
      )}
      <NewBoardDialog open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

/** A board on the list: its name, its description's first line, its cards and when it last changed. */
function BoardCard({ board: b }: { board: KanbanBoardSummary }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const now = useNow(60_000);
  return (
    <Link
      to="/org/$orgId/kanban/$boardId"
      params={{ orgId: org.id, boardId: b.id }}
      className="ac-card ac-card--interactive kb-board"
      aria-label={b.name}
    >
      <span className="kb-board__name">
        <Icon name="table" size={16} />
        <span>{b.name}</span>
      </span>
      {b.description && <span className="kb-board__about">{b.description}</span>}
      <span className="kb-board__meta">
        {[
          t("kanban.meta.cards", { count: b.cards }),
          ...(b.done > 0 ? [t("kanban.meta.done", { count: b.done })] : []),
          t("kanban.meta.updated", { when: relativeTime(t, i18n.language, b.updatedAt, new Date(now)) }),
        ].join(" · ")}
      </span>
    </Link>
  );
}
