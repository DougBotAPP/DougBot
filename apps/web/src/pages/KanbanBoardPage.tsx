import {
  ApiError,
  checklistCount,
  dueState,
  type KanbanBoard,
  type KanbanCard,
  type KanbanList,
  useCreateKanbanCard,
  useCreateKanbanList,
  useDeleteKanbanBoard,
  useDeleteKanbanCard,
  useDeleteKanbanList,
  useKanbanBoard,
  useUpdateKanbanBoard,
  useUpdateKanbanCard,
  useUpdateKanbanList,
} from "@dougbot/client";
import {
  Button,
  Chip,
  Dialog,
  DialogFooter,
  DougCheer,
  EmptyState,
  Icon,
  Input,
  type LineFact,
  Menu,
  MenuItem,
  MenuSeparator,
  PageHeader,
  Segmented,
} from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KanbanCalendar } from "@/components/kanban/KanbanCalendar";
import { KanbanCardDialog } from "@/components/kanban/KanbanCardDialog";
import { KanbanLabelsDialog } from "@/components/kanban/KanbanLabelsDialog";
import {
  DeleteCardDialog,
  dueWords,
  KanbanFaces,
  KanbanLabelChip,
  useCopyKanbanLink,
  useKanbanFailed,
} from "@/components/kanban/parts";
import { ErrorState, LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import {
  BoardColumn,
  BoardFrame,
  type CardDrag,
  CardFace,
  CardSlots,
  orderAfterDrop,
  useListDrag,
} from "@/components/portal/board-parts";
import { contextMenuHandler, type MenuEntry } from "@/lib/context-menu";
import { useOpenParam } from "@/lib/open-param";
import { type CardMove, type DropResult, useIssueDrag } from "./issue-drag";
import "./issues.css";
import "./portal.css";
import "./kanban.css";

/**
 * One board (Quadros, docs/adr/doug-0050-boards.md): its lists side by side, scrolled sideways, each with its cards
 * and "Adicionar cartão" at its foot, then "Adicionar lista". Cards move inside and between lists and lists move by
 * their head, with the same drag as the schedule's board (a mouse, a finger, or Space and the arrows); a card's
 * dialog moves it too. `?card=<id>` opens a card (its link), `?view=calendar` shows the cards by due date. Every
 * member who may post changes everything here.
 */
export function KanbanBoardPage({ boardId }: { boardId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const query = useKanbanBoard(org.id, boardId);
  const [cardId, setCardId] = useOpenParam("card");
  const [view, setView] = useOpenParam("view");
  const board = query.data;
  if (query.isLoading)
    return (
      <div className="page page--list kanban">
        <LoadingCards count={3} />
      </div>
    );
  if (!board)
    return (
      <div className="page page--list kanban">
        <BackCrumb />
        {query.error instanceof ApiError && query.error.status === 404 ? (
          <EmptyState size="page" icon="table" title={t("kanban.board.notFound")} />
        ) : (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        )}
      </div>
    );
  return (
    <div className="page page--list kanban kb-page">
      <Head board={board} calendar={view === "calendar"} onView={(v) => setView(v === "calendar" ? v : null)} />
      {view === "calendar" ? (
        <KanbanCalendar board={board} onOpen={setCardId} />
      ) : (
        <Board board={board} onOpen={setCardId} />
      )}
      <KanbanCardDialog board={board} cardId={cardId} onClose={() => setCardId(null)} />
    </div>
  );
}

function BackCrumb() {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <Link to="/org/$orgId/kanban" params={{ orgId: org.id }} className="kb-crumb">
      <Icon name="chevronLeft" size={16} />
      {t("kanban.board.all")}
    </Link>
  );
}

/** The board's head: the way back, its name (renamed in place), the view, and its menu (labels, delete). */
function Head({
  board,
  calendar,
  onView,
}: {
  board: KanbanBoard;
  calendar: boolean;
  onView: (view: "board" | "calendar") => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const failed = useKanbanFailed();
  const update = useUpdateKanbanBoard(org.id, board.id);
  const remove = useDeleteKanbanBoard(org.id);
  const [renaming, setRenaming] = useState(false);
  const [labels, setLabels] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const cards = board.lists.reduce((n, l) => n + l.cards.length, 0);
  const done = board.lists.reduce((n, l) => n + l.cards.filter((c) => c.done).length, 0);
  return (
    <div className="kb-head">
      <BackCrumb />
      <PageHeader
        title={
          renaming ? (
            <NameField
              label={t("kanban.board.name")}
              start={board.name}
              className="kb-head__rename"
              onDone={(name) => {
                setRenaming(false);
                if (name && name !== board.name) update.mutate({ name }, { onError: failed });
              }}
            />
          ) : (
            <button
              type="button"
              className="kb-head__name"
              title={t("kanban.board.rename")}
              onClick={() => setRenaming(true)}
            >
              {board.name}
            </button>
          )
        }
        meta={[
          board.description,
          [
            t("kanban.meta.cards", { count: cards }),
            ...(done > 0 ? [t("kanban.meta.done", { count: done })] : []),
          ].join(" · "),
        ]
          .filter(Boolean)
          .join(" · ")}
        actions={
          <>
            <Segmented
              size="sm"
              label={t("kanban.board.views")}
              value={calendar ? "calendar" : "board"}
              onValueChange={onView}
              options={[
                { value: "board", label: t("kanban.board.viewBoard") },
                { value: "calendar", label: t("kanban.board.viewCalendar") },
              ]}
            />
            <Menu
              align="end"
              label={t("kanban.board.actions")}
              trigger={<Button size="sm" iconOnly icon="more" aria-label={t("kanban.board.actions")} />}
            >
              <MenuItem icon="edit" onSelect={() => setRenaming(true)}>
                {t("kanban.board.rename")}
              </MenuItem>
              <MenuItem icon="flag" onSelect={() => setLabels(true)}>
                {t("kanban.board.labels")}
              </MenuItem>
              <MenuSeparator />
              <MenuItem icon="trash" danger onSelect={() => setDeleting(true)}>
                {t("kanban.board.delete")}
              </MenuItem>
            </Menu>
          </>
        }
      />
      <KanbanLabelsDialog open={labels} board={board} onClose={() => setLabels(false)} />
      <Dialog
        open={deleting}
        onOpenChange={(o) => !o && setDeleting(false)}
        title={t("kanban.board.deleteTitle")}
        description={t("kanban.board.deleteText", { name: board.name })}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button disabled={remove.isPending} onClick={() => setDeleting(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            loading={remove.isPending}
            onClick={() =>
              remove.mutate(board.id, {
                onError: failed,
                onSuccess: () => void navigate({ to: "/org/$orgId/kanban", params: { orgId: org.id } }),
              })
            }
          >
            {t("kanban.board.delete")}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}

const byPosition = <T extends { position: number }>(items: readonly T[]) =>
  [...items].sort((a, b) => a.position - b.position);

/** The lists and their cards, with the drags and "Adicionar lista" at the end. */
function Board({ board, onOpen }: { board: KanbanBoard; onOpen: (cardId: string) => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const failed = useKanbanFailed();
  const helpId = useId();
  const updateCard = useUpdateKanbanCard(org.id, board.id);
  const updateList = useUpdateKanbanList(org.id, board.id);
  const createList = useCreateKanbanList(org.id, board.id);
  const removeList = useDeleteKanbanList(org.id, board.id);
  const removeCard = useDeleteKanbanCard(org.id, board.id);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deletingList, setDeletingList] = useState<KanbanList | null>(null);
  const [deletingCard, setDeletingCard] = useState<KanbanCard | null>(null);
  const lists = byPosition(board.lists).map((l) => ({ ...l, cards: byPosition(l.cards) }));
  const nameOf = (id: string) => lists.find((l) => l.id === id)?.name ?? "";

  const moveCard = (card: KanbanCard, listId: string, position: number) =>
    updateCard.mutate({ cardId: card.id, listId, position }, { onError: failed });
  const onDrop = ({ id, from, to, index, fromIndex }: CardMove): DropResult => {
    const card = lists.flatMap((l) => l.cards).find((c) => c.id === id);
    if (!card || (from === to && index === fromIndex)) return { changed: false };
    moveCard(card, to, index);
    return { changed: true };
  };
  const dnd = useIssueDrag<KanbanCard>({
    groups: lists.map((l) => ({ id: l.id, items: l.cards })),
    layout: "board",
    onDrop,
    words: {
      picked: (c) => t("kanban.drag.picked", { title: c.title }),
      moved: (c, group, position, total) =>
        t("kanban.drag.moved", { title: c.title, group: nameOf(group), position, total }),
      dropped: (c, group) => t("kanban.drag.dropped", { title: c.title, group: nameOf(group) }),
      canceled: (c) => t("kanban.drag.canceled", { title: c.title }),
    },
  });

  const ids = lists.map((l) => l.id);
  const moveList = (id: string, position: number) => updateList.mutate({ listId: id, position }, { onError: failed });
  const listDrag = useListDrag({
    ids,
    enabled: true,
    onOrder: (next) => {
      const moved = ids.find((id) => orderAfterDrop(ids, id, next.indexOf(id)).join() === next.join());
      if (moved) moveList(moved, next.indexOf(moved));
    },
  });

  return (
    <div ref={dnd.root} className="kb-boardview">
      <p id={helpId} className="ac-visually-hidden">
        {t("kanban.drag.help")}
      </p>
      <p className="ac-visually-hidden" aria-live="assertive">
        {dnd.live}
      </p>
      <BoardFrame className="plan-board">
        {lists.map((list, i) => (
          <BoardColumn
            key={list.id}
            className="plan-col"
            name={list.name}
            count={dnd.count(list.id)}
            countKey={list.id}
            over={dnd.over === list.id}
            data-list={list.id}
            data-lifted={listDrag.lifted === list.id || undefined}
            data-list-drop={listDrag.drop?.id === list.id ? listDrag.drop.where : undefined}
            headProps={renaming === list.id ? undefined : { ...listDrag.head(list.id), "data-grab": "" }}
            title={
              renaming === list.id ? (
                <NameField
                  label={t("kanban.list.name")}
                  start={list.name}
                  className="issues-col__rename"
                  onDone={(name) => {
                    setRenaming(null);
                    if (name && name !== list.name) updateList.mutate({ listId: list.id, name }, { onError: failed });
                  }}
                />
              ) : (
                <h2>
                  <button
                    type="button"
                    className="plan-col__name"
                    title={t("kanban.list.rename")}
                    onClick={() => setRenaming(list.id)}
                  >
                    {list.name}
                  </button>
                </h2>
              )
            }
            headEnd={
              renaming !== list.id && (
                <Menu
                  align="end"
                  trigger={
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon="more"
                      aria-label={t("kanban.list.actions", { name: list.name })}
                    />
                  }
                >
                  <MenuItem icon="edit" onSelect={() => setRenaming(list.id)}>
                    {t("kanban.list.rename")}
                  </MenuItem>
                  <MenuItem icon="chevronLeft" disabled={i === 0} onSelect={() => moveList(list.id, i - 1)}>
                    {t("kanban.list.moveLeft")}
                  </MenuItem>
                  <MenuItem
                    icon="chevronRight"
                    disabled={i === lists.length - 1}
                    onSelect={() => moveList(list.id, i + 1)}
                  >
                    {t("kanban.list.moveRight")}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem icon="trash" danger onSelect={() => setDeletingList(list)}>
                    {t("kanban.list.delete")}
                  </MenuItem>
                </Menu>
              )
            }
          >
            <CardSlots
              group={list.id}
              dnd={dnd}
              empty={t("kanban.list.empty")}
              render={(card, picked) => (
                <KanbanCardFace
                  card={card}
                  board={board}
                  picked={picked}
                  drag={{ ...dnd.card(card, list.id), help: helpId }}
                  onOpen={() => onOpen(card.id)}
                  onDelete={() => setDeletingCard(card)}
                  moves={lists
                    .filter((l) => l.id !== list.id)
                    .map((l) => ({ id: l.id, name: l.name, go: () => moveCard(card, l.id, l.cards.length) }))}
                />
              )}
            />
            <AddCard boardId={board.id} listId={list.id} />
          </BoardColumn>
        ))}
        <section className="plan-add" aria-label={t("kanban.list.add")}>
          <AddList onAdd={(name) => createList.mutate({ name }, { onError: failed })} />
        </section>
      </BoardFrame>
      <Dialog
        open={deletingList !== null}
        onOpenChange={(o) => !o && setDeletingList(null)}
        title={t("kanban.list.deleteTitle")}
        description={deletingList ? t("kanban.list.deleteText", { name: deletingList.name }) : undefined}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button onClick={() => setDeletingList(null)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            onClick={() => {
              if (deletingList) removeList.mutate(deletingList.id, { onError: failed });
              setDeletingList(null);
            }}
          >
            {t("kanban.list.delete")}
          </Button>
        </DialogFooter>
      </Dialog>
      <DeleteCardDialog
        card={deletingCard}
        onClose={() => setDeletingCard(null)}
        onDelete={(card) => removeCard.mutate(card.id, { onError: failed })}
      />
    </div>
  );
}

/** A name being typed in place (a board's, a list's): Enter or leaving the field keeps it, Esc gives it up. */
function NameField({
  label,
  start,
  className,
  onDone,
}: {
  label: string;
  start: string;
  className?: string;
  onDone: (name: string | null) => void;
}) {
  const [name, setName] = useState(start);
  const gone = useRef(false);
  const done = (value: string | null) => {
    if (gone.current) return;
    gone.current = true;
    onDone(value);
  };
  return (
    <Input
      className={className}
      aria-label={label}
      value={name}
      maxLength={80}
      autoFocus
      onChange={(e) => setName(e.target.value)}
      onBlur={() => done(name.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") done(name.trim() || null);
        if (e.key === "Escape") done(null);
      }}
    />
  );
}

/** "Adicionar lista" at the board's end: a name, Enter adds it; it stays open for the next one. */
function AddList({ onAdd }: { onAdd: (name: string) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  if (!open) {
    return (
      <Button variant="ghost" icon="plus" block onClick={() => setOpen(true)}>
        {t("kanban.list.add")}
      </Button>
    );
  }
  return (
    <form
      className="plan-add__form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        onAdd(name.trim());
        setName("");
      }}
    >
      <Input
        aria-label={t("kanban.list.name")}
        placeholder={t("kanban.list.name")}
        value={name}
        maxLength={80}
        autoFocus
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
      />
      <span className="plan-add__acts">
        <Button type="submit" size="sm" disabled={!name.trim()}>
          {t("kanban.list.add")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="close"
          aria-label={t("common.close")}
          onClick={() => setOpen(false)}
        />
      </span>
    </form>
  );
}

/** "Adicionar cartão" at a list's foot: a title, Enter adds it at the list's end; it stays open for the next one. */
function AddCard({ boardId, listId }: { boardId: string; listId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const failed = useKanbanFailed();
  const create = useCreateKanbanCard(org.id, boardId);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  if (!open) {
    return (
      <Button size="sm" variant="ghost" icon="plus" className="plan-col__add" onClick={() => setOpen(true)}>
        {t("kanban.card.add")}
      </Button>
    );
  }
  return (
    <form
      className="plan-add__form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!title.trim()) return;
        create.mutate({ title: title.trim(), listId }, { onError: failed });
        setTitle("");
      }}
    >
      <Input
        aria-label={t("kanban.card.title")}
        placeholder={t("kanban.card.title")}
        value={title}
        maxLength={200}
        autoFocus
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
      />
      <span className="plan-add__acts">
        <Button type="submit" size="sm" disabled={!title.trim()}>
          {t("kanban.card.add")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="close"
          aria-label={t("common.close")}
          onClick={() => setOpen(false)}
        />
      </span>
    </form>
  );
}

/**
 * A card on the board: "Feito" when it is, its labels and its due day (red once late, amber today and tomorrow) as
 * chips, its title, then a quiet line (checklist, comments, a description) with the faces of who is on it. A press
 * opens it; its menu (the "…" and a right click) copies its link, moves it to another list and deletes it.
 */
export function KanbanCardFace({
  card,
  board,
  picked = false,
  drag,
  moves = [],
  onOpen,
  onDelete,
}: {
  card: KanbanCard;
  board: KanbanBoard;
  picked?: boolean;
  drag?: CardDrag;
  moves?: { id: string; name: string; go: () => void }[];
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { t, i18n } = useTranslation();
  const copyLink = useCopyKanbanLink();
  const labels = card.labels.flatMap((id) => board.labels.find((l) => l.id === id) ?? []);
  const checks = checklistCount(card);
  const due = dueState(card.due, card.done);
  const dueDay = card.due ? dueWords(i18n.language, card.due) : null;
  const rightClick = contextMenuHandler(() => {
    const entries: MenuEntry[] = [
      { kind: "item", id: "link", label: t("kanban.card.copyLink"), icon: "link", run: () => copyLink(card) },
    ];
    if (moves.length > 0) entries.push({ kind: "separator" });
    for (const m of moves)
      entries.push({
        kind: "item",
        id: `move-${m.id}`,
        label: t("kanban.card.moveTo", { list: m.name }),
        icon: "move",
        run: m.go,
      });
    entries.push(
      { kind: "separator" },
      { kind: "item", id: "delete", label: t("kanban.card.delete"), icon: "trash", danger: true, run: onDelete },
    );
    return entries;
  });
  const facts: LineFact[] = [
    ...(checks
      ? [
          {
            key: "checks",
            icon: "checks" as const,
            text: `${checks.done}/${checks.total}`,
            title: t("kanban.card.checks", checks),
            ...(checks.done === checks.total ? { tone: "ok" as const } : {}),
          },
        ]
      : []),
    ...(card.comments.length > 0
      ? [
          {
            key: "comments",
            icon: "message" as const,
            text: card.comments.length,
            title: t("kanban.card.comments", { count: card.comments.length }),
          },
        ]
      : []),
    ...(card.description.trim()
      ? [{ key: "desc", icon: "document" as const, text: "", title: t("kanban.card.hasDescription") }]
      : []),
  ];
  const chips = card.done || labels.length > 0 || dueDay;
  // Done just now (here or by anyone, live): the Doug rises in its corner and smiles (docs/adr/doug-0060-animations.md).
  const wasDone = useRef(card.done);
  const [cheer, setCheer] = useState(false);
  useEffect(() => {
    if (card.done && !wasDone.current) setCheer(true);
    wasDone.current = card.done;
  }, [card.done]);
  return (
    <CardFace
      id={card.id}
      title={card.title}
      className="kb-card"
      data-done={card.done ? "" : undefined}
      picked={picked}
      drag={drag}
      onOpen={onOpen}
      onContextMenu={rightClick}
      headEnd={
        <Menu
          align="end"
          label={t("kanban.card.actions", { title: card.title })}
          trigger={
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="more"
              aria-label={t("kanban.card.actions", { title: card.title })}
            />
          }
        >
          <MenuItem icon="link" onSelect={() => copyLink(card)}>
            {t("kanban.card.copyLink")}
          </MenuItem>
          {moves.length > 0 && <MenuSeparator />}
          {moves.map((m) => (
            <MenuItem key={m.id} icon="move" onSelect={m.go}>
              {t("kanban.card.moveTo", { list: m.name })}
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuItem icon="trash" danger onSelect={onDelete}>
            {t("kanban.card.delete")}
          </MenuItem>
        </Menu>
      }
      chips={
        chips && (
          <>
            {card.done && (
              <Chip icon="check" tone="done">
                {t("kanban.card.done")}
              </Chip>
            )}
            {dueDay && (
              <Chip
                icon="calendar"
                className="kb-due"
                data-due={due ?? undefined}
                title={t(due === "late" ? "kanban.card.late" : "kanban.card.due", { date: dueDay })}
              >
                {dueDay}
              </Chip>
            )}
            {labels.map((label) => (
              <KanbanLabelChip key={label.id} label={label} />
            ))}
          </>
        )
      }
      facts={facts}
      people={<KanbanFaces members={card.members} />}
    >
      {cheer && (
        <span className="kb-card__cheer">
          <DougCheer onDone={() => setCheer(false)} />
        </span>
      )}
    </CardFace>
  );
}
