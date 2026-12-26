import {
  formatFieldValue,
  isCardStale,
  type KanbanBoard,
  type KanbanCard,
  type KanbanLabel,
  type KanbanList,
  useUpdateKanbanCard,
} from "@dougbot/client";
import { AvatarStack, Button, Chip, Icon, Select } from "@dougbot/ui";
import { memo, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useWindowRange } from "@/hooks/useWindowRange";
import { dueWords, KanbanFace, KanbanLabelChip, type KanbanWho, useKanbanFailed } from "./parts";

type KanbanField = NonNullable<KanbanBoard["fields"]>[number];

/** Tables past this many cards viewport-window their rows; smaller boards render every row. */
const KANBAN_WINDOW_OVER = 60;
const KANBAN_ROW_PX = 52;
const NO_FIELDS: readonly KanbanField[] = [];

function SortBtn({
  col,
  label,
  sortBy,
  sortDir,
  onSort,
}: {
  col: string;
  label: string;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSort: (key: string) => void;
}) {
  const active = sortBy === col;
  return (
    <button type="button" className="kb-table__sort" onClick={() => onSort(col)}>
      <span>{label}</span>
      {active && <Icon name={sortDir === "desc" ? "sortDesc" : "sortAsc"} size={14} />}
    </button>
  );
}

const KanbanTableRow = memo(function KanbanTableRow({
  card,
  list,
  listOptions,
  labelById,
  customFields,
  people,
  onOpen,
  onToggleDone,
  onChangeList,
}: {
  card: KanbanCard;
  list: KanbanList | undefined;
  listOptions: readonly { value: string; label: string }[];
  labelById: ReadonlyMap<string, KanbanLabel>;
  customFields: readonly KanbanField[];
  people: readonly KanbanWho[];
  onOpen: (cardId: string) => void;
  onToggleDone: (cardId: string, done: boolean) => void;
  onChangeList: (cardId: string, listId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const stale = list ? isCardStale(card, list) : false;
  return (
    <tr data-archived={card.archivedAt ? "true" : undefined}>
      <td className="kb-table__title-cell">
        <div className="kb-table__title-row">
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon={card.done ? "stageDone" : "stageTodo"}
            aria-label={card.done ? t("kanban.card.markOpen") : t("kanban.card.markDone")}
            onClick={() => onToggleDone(card.id, !card.done)}
          />
          <button type="button" className="kb-table__open" onClick={() => onOpen(card.id)}>
            {card.title}
          </button>
          {stale && <Chip icon="clock">{t("kanban.detail.staleBadge")}</Chip>}
          {card.archivedAt && <Chip icon="archiveBox">{t("kanban.detail.archivedBadge")}</Chip>}
        </div>
      </td>
      <td className="kb-table__stage-cell">
        <Select
          aria-label={`${card.title}: ${t("kanban.detail.list")}`}
          value={card.listId}
          options={listOptions as { value: string; label: string }[]}
          onValueChange={(next) => next !== card.listId && onChangeList(card.id, next)}
        />
      </td>
      <td>
        {people.length > 0 ? (
          <AvatarStack className="portal-card__who">
            {people.slice(0, 3).map((w) => (
              <KanbanFace key={`${w.type}:${w.id}`} who={w} size="xs" title={w.name} labelled />
            ))}
          </AvatarStack>
        ) : null}
      </td>
      <td>{card.due ? dueWords(i18n.language, card.due) : <span className="muted">—</span>}</td>
      <td>
        {card.contact || card.company ? (
          <span className="kb-table__crm">
            {card.contact?.name ?? ""}
            {card.contact && (card.company?.name || card.contact.companyName) ? " · " : ""}
            {card.company?.name ?? card.contact?.companyName ?? ""}
          </span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td>
        <div className="kb-table__labels">
          {card.labels.flatMap((id) => {
            const label = labelById.get(id);
            return label ? [<KanbanLabelChip key={id} label={label} />] : [];
          })}
        </div>
      </td>
      {customFields.map((f) => {
        const formatted = formatFieldValue(f, card.values?.[f.id], i18n.language);
        return <td key={f.id}>{formatted || <span className="muted">—</span>}</td>;
      })}
    </tr>
  );
});

/** Tabular view (`?view=table`) of filtered/sorted board cards with inline stage changes. */
export function KanbanTable({
  board,
  cards,
  onOpen,
  sortBy,
  sortDir,
  onSort,
}: {
  board: KanbanBoard;
  cards: readonly KanbanCard[];
  onOpen: (cardId: string) => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSort: (key: string) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const failed = useKanbanFailed();
  const updateCard = useUpdateKanbanCard(org.id, board.id);
  const dir = useDirectory(org.id);
  const bodyRef = useRef<HTMLTableSectionElement>(null);

  const listById = useMemo(() => new Map(board.lists.map((l) => [l.id, l])), [board.lists]);
  const listOptions = useMemo(() => board.lists.map((l) => ({ value: l.id, label: l.name })), [board.lists]);
  const labelById = useMemo(() => new Map(board.labels.map((l) => [l.id, l])), [board.labels]);
  const customFields = board.fields ?? NO_FIELDS;

  const actionsRef = useRef({ onOpen, updateCard, failed });
  actionsRef.current = { onOpen, updateCard, failed };
  const handleOpen = useCallback((cardId: string) => actionsRef.current.onOpen(cardId), []);
  const handleToggleDone = useCallback(
    (cardId: string, done: boolean) =>
      actionsRef.current.updateCard.mutate({ cardId, done }, { onError: actionsRef.current.failed }),
    [],
  );
  const handleChangeList = useCallback(
    (cardId: string, listId: string) =>
      actionsRef.current.updateCard.mutate({ cardId, listId }, { onError: actionsRef.current.failed }),
    [],
  );

  const win = useWindowRange({
    count: cards.length,
    rowHeight: KANBAN_ROW_PX,
    overscan: 10,
    threshold: KANBAN_WINDOW_OVER,
    containerRef: bodyRef,
  });
  const visibleCards = win.windowed ? cards.slice(win.start, win.end) : cards;
  // Cache resolved `people` per `card.members` array keyed on stable `dir` so updating one card skips untouched rows.
  const peopleByMembers = useMemo(() => {
    const cache = new WeakMap<readonly KanbanCard["members"][number][], readonly KanbanWho[]>();
    return (members: readonly KanbanCard["members"][number][]) => {
      let known = cache.get(members);
      if (!known) {
        const resolved: KanbanWho[] = [];
        for (const a of members) {
          if (a.type === "person") {
            const person = dir.memberById.get(a.id);
            if (person) resolved.push({ ...a, name: person.name });
          } else {
            const agent = dir.anyAgent(a.id);
            if (agent) resolved.push({ ...a, name: agent.name });
          }
        }
        known = resolved;
        cache.set(members, known);
      }
      return known;
    };
  }, [dir]);

  if (cards.length === 0) {
    return (
      <div className="kb-table__empty">
        <p className="muted">{t("kanban.board.noResults")}</p>
      </div>
    );
  }

  const colCount = 6 + customFields.length;

  return (
    <div className="kb-table-wrap">
      <table className="kb-table">
        <thead>
          <tr>
            <th>
              <SortBtn col="title" label={t("kanban.card.title")} sortBy={sortBy} sortDir={sortDir} onSort={onSort} />
            </th>
            <th>{t("kanban.detail.list")}</th>
            <th>{t("kanban.detail.members")}</th>
            <th>
              <SortBtn col="due" label={t("kanban.detail.due")} sortBy={sortBy} sortDir={sortDir} onSort={onSort} />
            </th>
            <th>{t("kanban.detail.contact")}</th>
            <th>{t("kanban.detail.labels")}</th>
            {customFields.map((f) => (
              <th key={f.id}>
                <SortBtn col={`field:${f.id}`} label={f.name} sortBy={sortBy} sortDir={sortDir} onSort={onSort} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody ref={bodyRef}>
          {win.topPx > 0 && (
            <tr>
              <td colSpan={colCount} style={{ height: win.topPx, padding: 0, border: 0 }} />
            </tr>
          )}
          {visibleCards.map((card) => (
            <KanbanTableRow
              key={card.id}
              card={card}
              list={listById.get(card.listId)}
              listOptions={listOptions}
              labelById={labelById}
              customFields={customFields}
              people={peopleByMembers(card.members)}
              onOpen={handleOpen}
              onToggleDone={handleToggleDone}
              onChangeList={handleChangeList}
            />
          ))}
          {win.bottomPx > 0 && (
            <tr>
              <td colSpan={colCount} style={{ height: win.bottomPx, padding: 0, border: 0 }} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
