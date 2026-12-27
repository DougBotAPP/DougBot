import type {
  PortalBoard as Board,
  PortalBoardCard,
  PortalCard,
  PortalCardState,
  PortalColumn,
  PortalItem,
} from "@dougbot/client";
import {
  useArchivePortalItem,
  useDeletePortalCard,
  useMovePortalCardAcross,
  useMovePortalCardStage,
  usePortalArchived,
  useRestorePortalItem,
} from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import {
  PORTAL_BOARD_COLUMNS,
  PORTAL_STATUS_LOOK,
  type PortalBoardColumn,
  portalBoardCards,
  portalCardApprovalReadiness,
  portalErrorText,
  portalItemInApproval,
  portalMovedAcross,
  portalScheduling,
  portalWhen,
} from "@dougbot/client/lib/portal";
import {
  Button,
  Chip,
  Dialog,
  DialogFooter,
  FactLine,
  Icon,
  type LineFact,
  Menu,
  MenuItem,
  MenuSeparator,
} from "@dougbot/ui";
import { lazy, Suspense, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { awayOf } from "@/lib/drop-away";
import { useToast } from "@/lib/toast";
import { useIssueDrag } from "@/pages/issue-drag";
import {
  BoardColumn,
  BoardFrame,
  type CardDrag,
  CardFace,
  type CardMove,
  CardSlots,
  type DropResult,
} from "./board-parts";
import { useCopyCardLink } from "./card-link";
import { COLUMN_ICON } from "./PortalOverview";
import { resolvePortalLink, usePortalClientLinks } from "./portal-link";
import { InPortalApproval, StageChip } from "./stage";

const ApproveForClientDialog = lazy(() =>
  import("./ApproveForClientDialog").then((m) => ({ default: m.ApproveForClientDialog })),
);
const ExternalApprovalDialog = lazy(() =>
  import("./ExternalApprovalDialog").then((m) => ({ default: m.ExternalApprovalDialog })),
);
const ItemDialog = lazy(() => import("./ItemDialog").then((m) => ({ default: m.ItemDialog })));
const PostHistoryDialog = lazy(() => import("./PostHistoryDialog").then((m) => ({ default: m.PostHistoryDialog })));
const ScheduleDialog = lazy(() => import("./ScheduleDialog").then((m) => ({ default: m.ScheduleDialog })));

/** The two columns always open for team cards, even when a client requires sending via Portal. */
const TEAM_COLUMNS: readonly PortalCardState[] = ["todo", "doing"];
const isTeam = (column: string): column is PortalCardState => (TEAM_COLUMNS as readonly string[]).includes(column);
const isBoardColumn = (column: string): column is PortalBoardColumn =>
  (PORTAL_BOARD_COLUMNS as readonly string[]).includes(column);

/** A card the team approved in Review (ADR 9001, addendum 2026-11-18): it sits under Approved, ready to go up. */
const teamApproved = (card: PortalBoardCard) => !card.manualStage && card.review?.status === "approved";

/**
 * One client's board (ADR 9001), in the task board's columns: To do and In production hold the team's cards, the
 * other four the posts as the portal has them (Waiting for approval: the client's turn; Adjustment asked and
 * Approved: the team's, to change it or to schedule it; Scheduled: nobody's). A team card is dragged between its two
 * columns (a mouse, a finger, or Space and the arrows), shown there at once and put back when the portal refuses;
 * while one moves, the portal's columns show they take none, since the portal decides what is in them. The board's
 * empty space drags it sideways. `changes`: the person may give agents work, so the cards carry their actions and
 * move; everyone else reads.
 *
 * A card the team approved in Review and nobody sent yet leaves its column for Approved, above the posts the client
 * approved, with "Approved by the team" and "Send for approval" (ADR 9001, addendum 2026-11-18): what is ready to go
 * up is where a person looks for what was approved.
 */
export function PortalBoard({
  board,
  changes,
  onOpen,
  onSend,
  clientLinks,
}: {
  board: Board;
  changes: boolean;
  /** A team card pressed: it opens in the card's dialog. */
  onOpen: (cardId: string) => void;
  onSend: (card: PortalCard) => void;
  clientLinks?: Record<string, string>;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const fallbackLinks = usePortalClientLinks();
  const links = clientLinks ?? fallbackLinks;
  const toast = useToast();
  const helpId = useId();
  const moveStage = useMovePortalCardStage(org.id, board.client);
  const across = useMovePortalCardAcross(org.id, board.client);
  const [deleting, setDeleting] = useState<PortalCard | null>(null);
  const [externalApproving, setExternalApproving] = useState<PortalCard | null>(null);
  const [editingItem, setEditingItem] = useState<PortalItem | null>(null);
  const [deletingItem, setDeletingItem] = useState<PortalItem | null>(null);
  const [scheduling, setScheduling] = useState<PortalItem | null>(null);
  const [approving, setApproving] = useState<PortalItem | null>(null);
  const [historyOf, setHistoryOf] = useState<PortalItem | null>(null);
  // Approving in the client's place is an administrator's last resort (ADR 9001 §19).
  const approves = can(org, "administrator");
  const allowManual = (board.portalPolicy ?? "optional") === "optional";
  const moveStageTo = (card: PortalCard, stage: PortalColumn) =>
    moveStage.mutate(
      { cardId: card.id, stage },
      {
        onSuccess: () => {
          if (stage === "posted") toast.show(t("portal.manualStage.deliveredDone", { title: card.title }));
        },
        onError: (error) => toast.show(portalErrorText(t, error, i18n.language), "error"),
      },
    );
  const columnCards: Record<PortalBoardColumn, PortalBoardCard[]> = {
    todo: board.cards.todo.filter((c) => !teamApproved(c)),
    doing: board.cards.doing.filter((c) => !teamApproved(c)),
    approval: portalBoardCards(board, "approval"),
    adjusting: portalBoardCards(board, "adjusting"),
    approved: portalBoardCards(board, "approved"),
    scheduled: portalBoardCards(board, "scheduled"),
  };
  const ready = [...board.cards.todo, ...board.cards.doing].filter(teamApproved);
  const dragColumns: readonly PortalBoardColumn[] = allowManual ? PORTAL_BOARD_COLUMNS : TEAM_COLUMNS;
  const draggableCards = dragColumns.flatMap((col) => columnCards[col]);
  const onDrop = ({ id, from, to }: CardMove): DropResult => {
    const card = draggableCards.find((c) => c.id === id);
    // Dropped on the "Materiais do cliente" tab: it leaves the board for the client's materials (ADR 9001 §20).
    if (changes && card && awayOf(to) === "materials") {
      across.mutate(
        { cardId: card.id, kind: "materials", newList: t("portal.materials.newListName") },
        {
          onError: (error) => toast.show(portalErrorText(t, error, i18n.language), "error"),
          onSuccess: (list) => toast.show(portalMovedAcross(t, "materials", card.title, list)),
        },
      );
      return { changed: true };
    }
    // Inside a column the order is the board's own: only a change of column is a move.
    if (!changes || !card || from === to || !isBoardColumn(to)) return { changed: false };
    if (!allowManual && !isTeam(to)) return { changed: false };
    moveStageTo(card, to);
    return { changed: true };
  };
  const name = (column: string) => t(`portal.columns.${column as PortalColumn}`);
  const dnd = useIssueDrag<PortalBoardCard>({
    groups: dragColumns.map((id) => ({ id, items: columnCards[id] })),
    layout: "board",
    onDrop,
    away: changes,
    words: {
      picked: (c) => t("portal.plan.drag.picked", { title: c.title }),
      moved: (c, group, position, total) =>
        t("portal.plan.drag.moved", { title: c.title, group: name(group), position, total }),
      dropped: (c, group) => t("portal.plan.drag.dropped", { title: c.title, group: name(group) }),
      canceled: (c) => t("portal.plan.drag.canceled", { title: c.title }),
    },
  });
  const renderPostCard = (item: PortalItem, column: Exclude<PortalBoardColumn, PortalCardState>) => (
    <PostCard
      key={item.id}
      item={item}
      link={resolvePortalLink(item.link, { orgId: org.id, client: item.client, links })}
      onEdit={changes ? () => setEditingItem(item) : undefined}
      // A post can leave the portal until it is released for publication: after that it is the
      // publishing service's, and the portal refuses.
      onDelete={changes && deletable(item) ? () => setDeletingItem(item) : undefined}
      // Only what the client approved can be scheduled, only by who may change the board, and only
      // once: the portal refuses to release a post again.
      onSchedule={changes && column === "approved" && !item.released ? () => setScheduling(item) : undefined}
      onApprove={approves && column === "approval" ? () => setApproving(item) : undefined}
      onHistory={() => setHistoryOf(item)}
    />
  );
  return (
    <div ref={dnd.root} className="portal-quadro">
      <p id={helpId} className="ac-visually-hidden">
        {t("portal.plan.drag.help")}
      </p>
      <p className="ac-visually-hidden" aria-live="assertive">
        {dnd.live}
      </p>
      <BoardFrame>
        {PORTAL_BOARD_COLUMNS.map((column) => {
          const items = isTeam(column) ? [] : board.items[column];
          const readyCards = column === "approved" ? ready : [];
          const acceptsDrag = allowManual || isTeam(column);
          if (acceptsDrag) {
            return (
              <BoardColumn
                key={column}
                name={name(column)}
                icon={COLUMN_ICON[column]}
                count={dnd.count(column) + items.length + readyCards.length}
                countKey={column}
                over={dnd.over === column}
                data-attention={(column === "adjusting" && (items.length > 0 || dnd.count(column) > 0)) || undefined}
              >
                <CardSlots
                  group={column}
                  dnd={dnd}
                  empty={t("portal.empty.column")}
                  hasMore={items.length > 0 || readyCards.length > 0}
                  before={
                    readyCards.length > 0
                      ? readyCards.map((card) => (
                          <TeamCard
                            key={card.id}
                            card={card}
                            column={column}
                            changes={changes}
                            allowManual={allowManual}
                            picked={false}
                            onOpen={() => onOpen(card.id)}
                            onMoveStage={(stage) => moveStageTo(card, stage)}
                            onExternalApprove={() => setExternalApproving(card)}
                            onDelete={() => setDeleting(card)}
                            onSend={() => onSend(card)}
                          />
                        ))
                      : undefined
                  }
                  after={
                    !isTeam(column) && items.length > 0 ? items.map((item) => renderPostCard(item, column)) : undefined
                  }
                  render={(card, picked) => (
                    <TeamCard
                      card={card}
                      column={column}
                      changes={changes}
                      allowManual={allowManual}
                      picked={picked}
                      drag={changes ? { ...dnd.card(card, column), help: helpId } : undefined}
                      onOpen={() => onOpen(card.id)}
                      onMoveStage={(stage) => moveStageTo(card, stage)}
                      onExternalApprove={() => setExternalApproving(card)}
                      onDelete={() => setDeleting(card)}
                      onSend={() => onSend(card)}
                    />
                  )}
                />
              </BoardColumn>
            );
          }
          const manualInCol = columnCards[column];
          const hasAny = items.length > 0 || readyCards.length > 0 || manualInCol.length > 0;
          return (
            <BoardColumn
              key={column}
              name={name(column)}
              icon={COLUMN_ICON[column]}
              count={items.length + readyCards.length + manualInCol.length}
              closed={dnd.active}
              data-attention={(column === "adjusting" && (items.length > 0 || manualInCol.length > 0)) || undefined}
            >
              <div className="issues-col__cards">
                {dnd.active && <p className="portal-col__gated">{t("portal.policy.gatedHint")}</p>}
                {readyCards.map((card) => (
                  <TeamCard
                    key={card.id}
                    card={card}
                    column={column}
                    changes={changes}
                    allowManual={allowManual}
                    picked={false}
                    onOpen={() => onOpen(card.id)}
                    onMoveStage={(stage) => moveStageTo(card, stage)}
                    onExternalApprove={() => setExternalApproving(card)}
                    onDelete={() => setDeleting(card)}
                    onSend={() => onSend(card)}
                  />
                ))}
                {manualInCol.map((card) => (
                  <TeamCard
                    key={card.id}
                    card={card}
                    column={column}
                    changes={changes}
                    allowManual={allowManual}
                    picked={false}
                    onOpen={() => onOpen(card.id)}
                    onMoveStage={(stage) => moveStageTo(card, stage)}
                    onExternalApprove={() => setExternalApproving(card)}
                    onDelete={() => setDeleting(card)}
                    onSend={() => onSend(card)}
                  />
                ))}
                {hasAny ? (
                  items.map((item) => renderPostCard(item, column))
                ) : (
                  <p className="issues-col__empty">{t("portal.empty.column")}</p>
                )}
              </div>
            </BoardColumn>
          );
        })}
      </BoardFrame>
      {externalApproving && (
        <Suspense fallback={null}>
          <ExternalApprovalDialog card={externalApproving} onClose={() => setExternalApproving(null)} />
        </Suspense>
      )}
      {editingItem && (
        <Suspense fallback={null}>
          <ItemDialog item={editingItem} onClose={() => setEditingItem(null)} />
        </Suspense>
      )}
      {scheduling && (
        <Suspense fallback={null}>
          <ScheduleDialog item={scheduling} onClose={() => setScheduling(null)} />
        </Suspense>
      )}
      {approving && (
        <Suspense fallback={null}>
          <ApproveForClientDialog item={approving} onClose={() => setApproving(null)} />
        </Suspense>
      )}
      {historyOf && (
        <Suspense fallback={null}>
          <PostHistoryDialog item={historyOf} onClose={() => setHistoryOf(null)} />
        </Suspense>
      )}
      <DeleteCardDialog card={deleting} onClose={() => setDeleting(null)} />
      {/* Posts on the board are taken off the portal (recoverable below the board), never hard-deleted here. */}
      <ArchivePostDialog item={deletingItem} onClose={() => setDeletingItem(null)} />
      <ArchivedPosts client={board.client} changes={changes} />
    </div>
  );
}

/**
 * A team card on the board: draggable across columns allowed by the client's portal policy, with equivalent stage
 * move, external approval, and manual delivery actions in its menu (keyboard and touch accessible).
 */
function TeamCard({
  card,
  column,
  changes,
  allowManual,
  picked,
  drag,
  onOpen,
  onMoveStage,
  onExternalApprove,
  onDelete,
  onSend,
}: {
  card: PortalBoardCard;
  column: PortalBoardColumn;
  changes: boolean;
  allowManual: boolean;
  picked: boolean;
  drag?: CardDrag;
  onOpen: () => void;
  onMoveStage: (stage: PortalColumn) => void;
  onExternalApprove: () => void;
  onDelete: () => void;
  onSend: () => void;
}) {
  const { t, i18n } = useTranslation();
  const copyLink = useCopyCardLink();
  const currentStage: PortalColumn = card.stage ?? column;
  const moveTargets: PortalColumn[] = allowManual
    ? PORTAL_BOARD_COLUMNS.filter((c) => c !== currentStage)
    : !teamApproved(card)
      ? [card.state === "todo" ? "doing" : "todo"]
      : [];
  // Highlighted once everything the post needs is on the card (docs/adr/doug-0162-manual-client-approval-upload.md).
  const ready = portalCardApprovalReadiness(card).ready;
  const when = portalWhen(i18n.language, card.date);
  const facts: LineFact[] = [
    ...(when ? [{ key: "date", icon: "calendar" as const, text: when }] : []),
    ...(card.owner ? [{ key: "owner", icon: "person" as const, text: card.owner }] : []),
    ...(card.files.length > 0
      ? [{ key: "files", icon: "attach" as const, text: t("portal.files", { count: card.files.length }) }]
      : []),
    // What it says is read once it is open: the closed card only says there is something to read.
    ...(card.note || card.description
      ? [{ key: "desc", icon: "document" as const, text: "", title: t("portal.plan.hasDescription") }]
      : []),
  ];
  const isPostApprovalManual =
    allowManual && card.manualStage && (currentStage === "approved" || currentStage === "scheduled");
  return (
    <CardFace
      id={card.id}
      title={card.title}
      picked={picked}
      drag={drag}
      onOpen={onOpen}
      headEnd={
        <>
          {changes && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="trash"
              aria-label={t("portal.card.deleteOf", { title: card.title })}
              title={t("portal.delete")}
              onClick={onDelete}
            />
          )}
          <Menu
            align="end"
            trigger={
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon="more"
                aria-label={t("portal.actionsOf", { title: card.title })}
              />
            }
          >
            <MenuItem icon="link" onSelect={() => copyLink(card)}>
              {t("portal.card.copyLink")}
            </MenuItem>
            {changes &&
              moveTargets.length > 0 &&
              moveTargets.map((target) => (
                <MenuItem key={target} icon="move" onSelect={() => onMoveStage(target)}>
                  {t("portal.moveTo", { column: t(`portal.columns.${target}`) })}
                </MenuItem>
              ))}
            {changes && allowManual && (
              <>
                <MenuSeparator />
                {!card.item && (
                  <MenuItem icon="check" onSelect={onExternalApprove}>
                    {t("portal.externalApproval.action")}
                  </MenuItem>
                )}
                <MenuItem icon="stageDone" onSelect={() => onMoveStage("posted")}>
                  {t("portal.manualStage.markDelivered")}
                </MenuItem>
              </>
            )}
            {changes && (
              <>
                <MenuSeparator />
                <MenuItem icon="edit" onSelect={onOpen}>
                  {t("portal.edit")}
                </MenuItem>
                <MenuSeparator />
                <MenuItem icon="trash" danger onSelect={onDelete}>
                  {t("portal.delete")}
                </MenuItem>
              </>
            )}
          </Menu>
        </>
      }
      chips={
        <>
          <Chip>{t(`portal.types.${card.type}`)}</Chip>
          {card.review && <StageChip stage={teamApproved(card) ? "approved" : "doing"} review={card.review} />}
          {card.approvalChannel && (
            <Chip icon="check" tone="done">
              {t("portal.externalApproval.badge", {
                channel: t(`portal.externalApproval.channels.${card.approvalChannel}`),
              })}
            </Chip>
          )}
          {!card.approvalChannel && card.manualStage && currentStage === "approved" && (
            <Chip icon="check" tone="done">
              {t("portal.externalApproval.approvedManually")}
            </Chip>
          )}
        </>
      }
      facts={facts}
    >
      {card.approvalNote && <p className="portal-card__note">{card.approvalNote}</p>}
      {changes &&
        (isPostApprovalManual ? (
          <Button size="sm" icon="stageDone" block onClick={() => onMoveStage("posted")}>
            {t("portal.manualStage.markDelivered")}
          </Button>
        ) : ready ? (
          <Button size="sm" variant="primary" icon="send" block onClick={onSend} data-ready="true">
            {t("portal.sendToClient")}
          </Button>
        ) : (
          <Button size="sm" icon="send" block onClick={onSend}>
            {t("portal.send")}
          </Button>
        ))}
    </CardFace>
  );
}

/**
 * A post at the portal: its title, type and where it stands, its date, what it still lacks, and for one the client
 * sent back, what they asked. Everything typed at the portal (title, note, who wrote it) is outside text: plain
 * words only, never formatted. The link opens the post there, in another tab. An approved post carries "Schedule
 * post" (`onSchedule`), with or without a proposed date; one already released (`released`) shows "scheduling…"
 * instead, until the publishing service has it and it moves to Scheduled, which takes a few minutes. A post waiting
 * on the client carries "Approve for the client" (`onApprove`) for an administrator, when the client went quiet.
 */
function PostCard({
  item,
  link,
  onEdit,
  onDelete,
  onSchedule,
  onApprove,
  onHistory,
}: {
  item: PortalItem;
  link: string | null;
  onHistory: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onSchedule?: () => void;
  onApprove?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const look = PORTAL_STATUS_LOOK[item.status];
  const when = portalWhen(i18n.language, item.scheduledFor);
  const facts: LineFact[] = [
    ...(when ? [{ key: "date", icon: "calendar" as const, text: when }] : []),
    ...(item.editor ? [{ key: "editor", icon: "person" as const, text: item.editor }] : []),
    ...(item.files > 0
      ? [{ key: "files", icon: "attach" as const, text: t("portal.files", { count: item.files }) }]
      : []),
  ];
  const asked = item.lastNote && (item.status === "adjust_requested" || item.status === "adjusting");
  return (
    <article className="issue-card portal-card" aria-label={item.title} data-status={item.status}>
      <div className="portal-card__head">
        <span className="issue-card__title">{item.title}</span>
        {onDelete && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="archiveBox"
            aria-label={t("portal.post.archiveOf", { title: item.title })}
            title={t("portal.post.archive")}
            onClick={onDelete}
          />
        )}
        {onEdit && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="edit"
            aria-label={`${t("portal.edit")}: ${item.title}`}
            title={t("portal.edit")}
            onClick={onEdit}
          />
        )}
      </div>
      <div className="portal-card__chips">
        <Chip>{t(`portal.types.${item.type}`)}</Chip>
        <Chip icon={look.icon} tone={look.tone}>
          {t(`portal.status.${item.status}`)}
        </Chip>
        {portalScheduling(item) && (
          // Neutral, as every state nobody has to act on: the clock and the word say it, in both themes.
          <Chip icon="clock">{t("portal.schedule.pending")}</Chip>
        )}
        {item.missing.map((what) => (
          <Chip key={what} icon="alert">
            {t(`portal.missing.${what}`)}
          </Chip>
        ))}
      </div>
      <FactLine facts={facts} />
      {asked && item.lastNote && (
        <p className="portal-card__note portal-card__note--asked">
          <b>{item.lastNote.by || t("portal.clientAsked")}</b>
          {item.lastNote.text}
        </p>
      )}
      <div className="portal-card__links">
        <button
          type="button"
          className="ac-link small portal-card__link"
          aria-label={`${t("portal.history.open")}: ${item.title}`}
          onClick={onHistory}
        >
          {t("portal.history.open")}
        </button>
        {link && (
          <a className="ac-link small portal-card__link" href={link} target="_blank" rel="noopener noreferrer">
            {t("portal.openAtPortal")}
            <Icon name="external" size={14} />
          </a>
        )}
      </div>
      {portalItemInApproval(item) && <InPortalApproval />}
      {onSchedule && (
        <Button size="sm" variant="primary" icon="calendar" block onClick={onSchedule}>
          {t("portal.schedule.action")}
        </Button>
      )}
      {onApprove && (
        <Button size="sm" icon="check" block onClick={onApprove}>
          {t("portal.approveForClient.action")}
        </Button>
      )}
    </article>
  );
}

/** "Delete this card?": its files stay in the Drive, only the card leaves the board. `onDeleted` once it left. */
export function DeleteCardDialog({
  card,
  onClose,
  onDeleted,
}: {
  card: Pick<PortalCard, "id" | "title"> | null;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const remove = useDeletePortalCard(org.id);
  return (
    <Dialog
      open={card !== null}
      onOpenChange={(o) => !o && !remove.isPending && onClose()}
      title={t("portal.card.deleteTitle")}
      description={card ? t("portal.card.deleteText", { title: card.title }) : undefined}
      closeLabel={t("common.close")}
      width={440}
    >
      <DialogFooter>
        <Button disabled={remove.isPending} onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="danger"
          loading={remove.isPending}
          onClick={() =>
            card &&
            remove.mutate(card.id, {
              onSuccess: () => {
                onClose();
                onDeleted?.();
                toast.show(t("portal.card.deleted"));
              },
              onError: (error) => toast.show(portalErrorText(t, error, i18n.language), "error"),
            })
          }
        >
          {t("portal.delete")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** A post the portal still lets go: not yet released to the publishing service, nor scheduled or published. */
export const deletable = (item: Pick<PortalItem, "status" | "released">) =>
  !item.released && item.status !== "scheduled" && item.status !== "published";

/** "Take this post off the portal?": the client stops seeing it, nothing is deleted, and it can be undone. */
export function ArchivePostDialog({ item, onClose }: { item: PortalItem | null; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const archive = useArchivePortalItem(org.id);
  return (
    <Dialog
      open={item !== null}
      onOpenChange={(o) => !o && !archive.isPending && onClose()}
      title={t("portal.post.archiveTitle")}
      description={item ? t("portal.post.archiveText", { title: item.title }) : undefined}
      closeLabel={t("common.close")}
      width={460}
    >
      <DialogFooter>
        <Button disabled={archive.isPending} onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="danger"
          icon="archiveBox"
          loading={archive.isPending}
          onClick={() =>
            item &&
            archive.mutate(
              { client: item.client, itemId: item.id },
              {
                onSuccess: () => {
                  onClose();
                  toast.show(t("portal.post.archived"));
                },
                onError: (error) => toast.show(portalErrorText(t, error, i18n.language), "error"),
              },
            )
          }
        >
          {t("portal.post.archive")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The client's posts taken off the portal, shown below the board with an Undo action for editors. */
function ArchivedPosts({ client, changes }: { client: string; changes: boolean }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const archived = usePortalArchived(org.id, client);
  const restore = useRestorePortalItem(org.id);
  const items = archived.data ?? [];
  if (items.length === 0) return null;
  return (
    <details className="portal-archived">
      <summary className="portal-archived__summary">{t("portal.post.archivedList", { count: items.length })}</summary>
      <ul className="portal-archived__list">
        {items.map((item) => (
          <li key={item.id} className="portal-archived__item">
            <span className="portal-archived__title">{item.title}</span>
            <Chip>{t(`portal.types.${item.type}`)}</Chip>
            {item.archivedAt && (
              <span className="small portal-archived__when">
                {t("portal.post.archivedWhen")} {portalWhen(i18n.language, item.archivedAt) ?? ""}
              </span>
            )}
            {changes && (
              <Button
                size="sm"
                icon="unarchive"
                aria-label={t("portal.post.restoreOf", { title: item.title })}
                loading={restore.isPending && restore.variables?.itemId === item.id}
                onClick={() =>
                  restore.mutate(
                    { client: item.client, itemId: item.id },
                    {
                      onSuccess: () => toast.show(t("portal.post.restored")),
                      onError: (error) => toast.show(portalErrorText(t, error, i18n.language), "error"),
                    },
                  )
                }
              >
                {t("portal.post.restore")}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
