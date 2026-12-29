import type {
  PlanCard,
  PortalAgentWork,
  PortalLabel,
  PortalList,
  PortalListKind,
  PortalPlan,
  PortalWeek,
} from "@dougbot/client";
import {
  useMovePortalCard,
  useMovePortalCardAcross,
  usePortalLists,
  usePortalTasks,
  useSavePortalCard,
} from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import {
  PORTAL_NO_LIST,
  portalCardApprovalReadiness,
  portalCardInApproval,
  portalChecks,
  portalDayOf,
  portalErrorText,
  portalMovedAcross,
  portalOrderAt,
  portalPlaceAt,
  portalReadyToSend,
  portalTaskWork,
  portalWhen,
} from "@dougbot/client/lib/portal";
import { outsideWeek, weekMoveFor } from "@dougbot/client/lib/portal-week";
import { dateFormat } from "@dougbot/i18n/format";
import {
  Button,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  type LineFact,
  Menu,
  MenuItem,
  MenuSeparator,
} from "@dougbot/ui";
import { Fragment, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { contextMenuHandler, type MenuEntry } from "@/lib/context-menu";
import { awayOf } from "@/lib/drop-away";
import { useToast } from "@/lib/toast";
import { useIssueDrag } from "@/pages/issue-drag";
import {
  BoardAdd,
  BoardColumn,
  BoardFrame,
  type CardDrag,
  CardFace,
  type CardMove,
  CardSlots,
  type DropResult,
  MoveItems,
  NameField,
  orderAfterDrop,
  useListDrag,
} from "./board-parts";
import { useCopyCardLink } from "./card-link";
import { AgentWorkChip, MemberFaces } from "./members";
import { DeleteCardDialog } from "./PortalBoard";
import { resolvePortalLink, usePortalClientLinks } from "./portal-link";
import { InPortalApproval, LabelChip, stageWords } from "./stage";

type Column = {
  id: string;
  name: string;
  cards: PlanCard[];
  list: boolean;
  week?: PortalWeek | null;
  kind?: PortalListKind;
};

const dayParts = (day: string) => {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  return { y, m, d, date: new Date(y, m - 1, d) };
};

/** A day as the redesign's badge says it, short and without dots ("3 dez", "Dec 3"); another year's keeps its year. */
export function shortDay(locale: string, date: string | null | undefined, now = new Date()): string | null {
  const day = portalDayOf(date);
  if (!day) return portalWhen(locale, date, now);
  const { y, date: at } = dayParts(day);
  if (y !== now.getFullYear()) return portalWhen(locale, date, now);
  return dateFormat(locale, { day: "numeric", month: "short" })
    .formatToParts(at)
    .filter((p) => p.type === "day" || p.type === "month")
    .map((p) => p.value.replace(/\.$/, ""))
    .join(" ");
}

const monthShort = (locale: string, at: Date) => dateFormat(locale, { month: "short" }).format(at).replace(/\.$/, "");

/**
 * The days a schedule list covers, beside its name (the mock's "Semana 1 · 1–7 dez"): its own week
 * (`PortalList.week`, docs/adr/doug-0057-redesign-vidro-celular.md, addendum 2026-11-22), never its cards' dates.
 * Nothing for a list with no week set.
 */
export function listDays(locale: string, week: PortalWeek | null | undefined): string | null {
  if (!week) return null;
  const a = dayParts(week.from);
  const b = dayParts(week.to);
  if (week.from === week.to) return shortDay(locale, week.from);
  return a.y === b.y && a.m === b.m
    ? `${a.d}–${b.d} ${monthShort(locale, a.date)}`
    : `${shortDay(locale, week.from)} – ${shortDay(locale, week.to)}`;
}

/** The card whose post goes out first from today on (not yet posted): the schedule marks its day in lime. */
function soonestOf(cards: readonly PlanCard[], now = new Date()): string | null {
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  let best: { id: string; day: string } | null = null;
  for (const c of cards) {
    const day = portalDayOf(c.postOn);
    if (!day || day < today || c.stage === "posted" || c.material) continue;
    if (!best || day < best.day) best = { id: c.id, day };
  }
  return best?.id ?? null;
}

/** Where a card can go from its menus: a list, and the part of the page it is in (the schedule or the materials). */
export type CardMoveTo = { id: string; name: string; group: string; away: boolean; go: () => void };

/**
 * The strategic schedule as a board (ADR 9001 §8), in the very columns and cards of the client's board: a column per
 * list the team named (usually a week), in the team's order, then the cards in no list when there are some, then
 * "Add a list". Cards move between and inside lists as on the task board (a mouse, a finger, or Space and the
 * arrows; a well shows where one lands, the board scrolls near its edges, Esc gives up), shown where they land at
 * once and put back when the portal refuses. Lists move by their head, or from their menu. The board's empty space
 * drags it sideways. `changes`: the person may give agents work; everyone else reads.
 *
 * The same board draws the client's materials (ADR 9001 §20, `section="materials"`): `plan` then holds only the lists
 * of that part, and `elsewhere` the other part's, so a card's menus (its "…" and a right click) move it to any list of
 * either, and a list's menu moves it, with its cards, to the other part. Dragged onto the other part's tab, a card
 * goes there (`useMovePortalCardAcross`) and a list goes there with its cards.
 *
 * A client's finance lists (ADR 9001 §21; the server sends them to an administrator alone) end the schedule's board
 * under their own heading, in the same drag; an administrator moves a list there, or back, from its menu. On a
 * production board (`production`) the lists are the work's states: no week, no dates, no stage on a card.
 */
export function PlanBoard({
  plan,
  changes,
  onOpen,
  onSend,
  section = "plan",
  elsewhere = [],
  production = false,
  clientLinks,
}: {
  plan: PortalPlan;
  changes: boolean;
  onOpen: (cardId: string) => void;
  /** "Send for approval" on a card the team approved in Review: the send dialog, with the card's files. */
  onSend?: (card: PlanCard) => void;
  section?: PortalListKind;
  elsewhere?: (PortalList & { cards: PlanCard[] })[];
  /** The client's board is one of production states, with no dates (ADR 9001 §21). */
  production?: boolean;
  clientLinks?: Record<string, string>;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const fallbackLinks = usePortalClientLinks();
  const links = clientLinks ?? fallbackLinks;
  const toast = useToast();
  const helpId = useId();
  const save = useSavePortalCard(org.id);
  const move = useMovePortalCard(org.id, plan.client);
  const across = useMovePortalCardAcross(org.id, plan.client);
  const lists = usePortalLists(org.id, plan.client);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Column | null>(null);
  const [deletingCard, setDeletingCard] = useState<PlanCard | null>(null);
  const [weekOf, setWeekOf] = useState<Column | null>(null);
  const failed = (error: unknown) => toast.show(portalErrorText(t, error, i18n.language), "error");

  const columns: Column[] = [
    ...plan.lists.map((l) => ({ ...l, list: true })),
    ...(plan.unlisted.length > 0
      ? [{ id: PORTAL_NO_LIST, name: t("portal.plan.noList"), cards: plan.unlisted, list: false }]
      : []),
  ];
  const tasks = usePortalTasks(
    org.id,
    columns.some((col) => col.cards.some((c) => c.task !== null)),
  ).data;
  const work = useMemo(() => portalTaskWork(tasks), [tasks]);
  const nameOf = (id: string) => columns.find((c) => c.id === id)?.name ?? "";
  const soonest = section === "plan" && !production ? soonestOf(columns.flatMap((c) => c.cards)) : null;
  const admin = can(org, "administrator");
  const firstFinance = columns.find((c) => c.kind === "finance")?.id ?? null;
  /** A list into the client's finance, or out of it back to the schedule (administrators: ADR 9001 §21). */
  const sendFinance = (list: { id: string; name: string }, into: boolean) =>
    lists.kind.mutate(
      { listId: list.id, kind: into ? "finance" : "plan" },
      {
        onError: failed,
        onSuccess: () =>
          toast.show(
            t(into ? "portal.production.movedToFinance" : "portal.production.movedToProduction", { name: list.name }),
          ),
      },
    );
  const here = t(section === "materials" ? "portal.materials.tab" : "portal.plan.tab");
  const there = t(section === "materials" ? "portal.plan.tab" : "portal.materials.tab");
  const otherKind: PortalListKind = section === "materials" ? "plan" : "materials";
  /** A day as the toasts say it: "24/11" (the person's order of day and month). */
  const dayMonth = (date: string) => {
    const [, m = "1", d = "1"] = date.slice(0, 10).split("-");
    return dateFormat(i18n.language, { day: "2-digit", month: "2-digit" }).format(
      new Date(2000, Number(m) - 1, Number(d)),
    );
  };
  const moveTo = (card: PlanCard, to: string, index: number) => {
    const target = [...columns, ...elsewhere].find((c) => c.id === to);
    const others = (target?.cards ?? []).filter((c) => c.id !== card.id);
    const list = to === PORTAL_NO_LIST ? null : to;
    // Carried to another week's list: the same weekday and time in that list's own week, the phone's one rule
    // (`weekMoveFor`, docs/adr/doug-0057-redesign-vidro-celular.md item 9); inside its own list the date stays. A card
    // already with the client keeps its date, and the toast says so.
    const outcome = list !== null && list !== card.list ? weekMoveFor(card, target?.week) : null;
    const date = outcome?.kind === "moved" ? outcome.date : null;
    // Back where it was, with the date it had (none, for a card that had none).
    const undo = {
      label: t("portal.plan.drag.undo"),
      run: () =>
        move.mutate(
          {
            cardId: card.id,
            list: card.list ?? null,
            order: card.order,
            ...(date ? { date: card.date ?? null } : {}),
          },
          { onError: failed },
        ),
    };
    move.mutate(
      { cardId: card.id, list, ...portalPlaceAt(others, index), ...(date ? { date } : {}) },
      {
        onError: failed,
        onSuccess: () => {
          if (outcome?.kind === "moved")
            toast.show(t("portal.plan.drag.dateMoved", { day: dayMonth(outcome.date) }), "success", undo);
          else if (outcome?.kind === "kept")
            toast.show(t("portal.plan.drag.kept", { day: dayMonth(outcome.day) }), "info", undo);
        },
      },
    );
  };
  /** A list, with its cards, to the other part of the page. */
  const sendList = (list: { id: string; name: string }) =>
    lists.kind.mutate(
      { listId: list.id, kind: otherKind },
      {
        onError: failed,
        onSuccess: () =>
          toast.show(
            t(otherKind === "materials" ? "portal.materials.movedToMaterials" : "portal.materials.movedToPlan", {
              name: list.name,
            }),
          ),
      },
    );
  const onDrop = ({ from, to, index, fromIndex }: CardMove, card: PlanCard): DropResult => {
    if (!changes || (from === to && index === fromIndex)) return { changed: false };
    const away = awayOf(to);
    if (away === "plan" || away === "materials") {
      across.mutate(
        { cardId: card.id, kind: away, newList: t("portal.materials.newListName") },
        { onError: failed, onSuccess: (list) => toast.show(portalMovedAcross(t, away, card.title, list)) },
      );
      return { changed: true };
    }
    moveTo(card, to, index);
    return { changed: true };
  };
  const dnd = useIssueDrag<PlanCard>({
    groups: columns.map((c) => ({ id: c.id, items: c.cards })),
    layout: "board",
    onDrop,
    away: changes,
    words: {
      picked: (c) => t("portal.plan.drag.picked", { title: c.title }),
      moved: (c, group, position, total) =>
        t("portal.plan.drag.moved", { title: c.title, group: nameOf(group), position, total }),
      dropped: (c, group) => t("portal.plan.drag.dropped", { title: c.title, group: nameOf(group) }),
      canceled: (c) => t("portal.plan.drag.canceled", { title: c.title }),
    },
  });

  const ids = plan.lists.map((l) => l.id);
  const reorder = (id: string, position: number) =>
    lists.order.mutate(orderAfterDrop(ids, id, position), { onError: failed });
  const listDrag = useListDrag({
    ids,
    enabled: changes,
    onOrder: reorder,
    onAway: (id, where) => {
      const list = plan.lists.find((l) => l.id === id);
      if (list && where === otherKind) sendList(list);
    },
  });

  return (
    <div ref={dnd.root} className="plan">
      <p id={helpId} className="ac-visually-hidden">
        {t("portal.plan.drag.help")}
      </p>
      <p className="ac-visually-hidden" aria-live="assertive">
        {dnd.live}
      </p>
      <BoardFrame className="plan-board">
        {columns.map((col, i) => {
          const movable = changes && col.list && renaming !== col.id;
          const finance = col.kind === "finance";
          return (
            <Fragment key={col.id}>
              {col.id === firstFinance && (
                <section className="plan-finance-head" aria-label={t("portal.production.finance")}>
                  <span className="plan-finance-head__name">{t("portal.production.finance")}</span>
                  <span className="plan-finance-head__hint">{t("portal.production.financeHint")}</span>
                </section>
              )}
              <BoardColumn
                className="plan-col"
                data-finance={finance || undefined}
                name={col.name}
                sub={
                  section === "plan" && col.list && !production && !finance ? listDays(i18n.language, col.week) : null
                }
                count={dnd.count(col.id)}
                countKey={col.id}
                over={dnd.over === col.id}
                data-list={col.list ? col.id : undefined}
                data-lifted={listDrag.lifted === col.id || undefined}
                data-list-drop={listDrag.drop?.id === col.id ? listDrag.drop.where : undefined}
                headProps={movable ? { ...listDrag.head(col.id), "data-grab": "" } : undefined}
                title={
                  renaming === col.id ? (
                    <NameField
                      label={t("portal.plan.listName")}
                      start={col.name}
                      onDone={(name) => {
                        setRenaming(null);
                        if (name && name !== col.name)
                          lists.rename.mutate({ listId: col.id, name }, { onError: failed });
                      }}
                    />
                  ) : changes && col.list ? (
                    <h2>
                      <button
                        type="button"
                        className="plan-col__name"
                        title={t("portal.plan.rename")}
                        onClick={() => setRenaming(col.id)}
                      >
                        {col.name}
                      </button>
                    </h2>
                  ) : undefined
                }
                headEnd={
                  movable && (
                    <Menu
                      align="end"
                      trigger={
                        <Button
                          size="sm"
                          variant="ghost"
                          iconOnly
                          icon="more"
                          aria-label={t("portal.plan.listActions", { name: col.name })}
                        />
                      }
                    >
                      <MenuItem icon="edit" onSelect={() => setRenaming(col.id)}>
                        {t("portal.plan.rename")}
                      </MenuItem>
                      {section === "plan" && !production && !finance && (
                        <MenuItem icon="calendar" onSelect={() => setWeekOf(col)}>
                          {t("portal.plan.week")}
                        </MenuItem>
                      )}
                      <MenuItem icon="chevronLeft" disabled={i === 0} onSelect={() => reorder(col.id, i - 1)}>
                        {t("portal.plan.moveLeft")}
                      </MenuItem>
                      <MenuItem
                        icon="chevronRight"
                        disabled={i === plan.lists.length - 1}
                        onSelect={() => reorder(col.id, i + 1)}
                      >
                        {t("portal.plan.moveRight")}
                      </MenuItem>
                      <MenuSeparator />
                      {!finance && (
                        <MenuItem
                          icon={otherKind === "materials" ? "archive" : "calendar"}
                          onSelect={() => sendList(col)}
                        >
                          {t(otherKind === "materials" ? "portal.materials.toMaterials" : "portal.materials.toPlan")}
                        </MenuItem>
                      )}
                      {admin && section === "plan" && (
                        <MenuItem icon={finance ? "layers" : "lock"} onSelect={() => sendFinance(col, !finance)}>
                          {t(finance ? "portal.production.toProduction" : "portal.production.toFinance")}
                        </MenuItem>
                      )}
                      <MenuSeparator />
                      <MenuItem icon="trash" danger onSelect={() => setDeleting(col)}>
                        {t("portal.plan.deleteList")}
                      </MenuItem>
                    </Menu>
                  )
                }
              >
                <CardSlots
                  group={col.id}
                  dnd={dnd}
                  empty={t("portal.empty.column")}
                  render={(card, picked) => (
                    <PlanCardFace
                      work={work.get(card.id)}
                      card={card}
                      labels={plan.labels}
                      soon={card.id === soonest}
                      outside={section === "plan" && !production && outsideWeek(card, col.week)}
                      stageless={production || finance}
                      picked={picked}
                      drag={changes ? { ...dnd.card(card, col.id), help: helpId } : undefined}
                      clientLinks={links}
                      onOpen={() => onOpen(card.id)}
                      onSend={changes && onSend ? () => onSend(card) : undefined}
                      onDelete={changes ? () => setDeletingCard(card) : undefined}
                      moves={
                        changes
                          ? () => {
                              const option = (c: { id: string; name: string; cards: PlanCard[] }, away: boolean) => ({
                                id: c.id,
                                name: c.name,
                                group: away ? there : here,
                                away,
                                go: () => moveTo(card, c.id, c.cards.length),
                              });
                              return [
                                ...columns.filter((c) => c.id !== col.id).map((c) => option(c, false)),
                                ...elsewhere.map((c) => option(c, true)),
                              ];
                            }
                          : undefined
                      }
                    />
                  )}
                />
                {changes && col.list && (
                  <BoardAdd
                    action={t("portal.plan.addCard")}
                    label={t("portal.plan.cardTitle")}
                    maxLength={120}
                    className="plan-col__add"
                    block={false}
                    onAdd={(title) =>
                      void save
                        .mutateAsync({
                          client: plan.client,
                          title,
                          list: col.id,
                          order: portalOrderAt(col.cards, col.cards.length),
                        })
                        .catch(failed)
                    }
                  />
                )}
              </BoardColumn>
            </Fragment>
          );
        })}
        {changes && (
          <section className="plan-add" aria-label={t("portal.plan.addList")}>
            <BoardAdd
              action={t("portal.plan.addList")}
              label={t("portal.plan.listName")}
              maxLength={80}
              onAdd={(name) => lists.create.mutate({ name, kind: section }, { onError: failed })}
            />
          </section>
        )}
      </BoardFrame>
      <Dialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={t("portal.plan.deleteListTitle")}
        description={deleting ? t("portal.plan.deleteListText", { name: deleting.name }) : undefined}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button onClick={() => setDeleting(null)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            onClick={() => {
              if (deleting) lists.remove.mutate(deleting.id, { onError: failed });
              setDeleting(null);
            }}
          >
            {t("portal.plan.deleteList")}
          </Button>
        </DialogFooter>
      </Dialog>
      <DeleteCardDialog card={deletingCard} onClose={() => setDeletingCard(null)} />
      {weekOf && (
        <ListWeekDialog
          list={weekOf}
          onClose={() => setWeekOf(null)}
          onSave={(week) =>
            lists.week.mutate({ listId: weekOf.id, week }, { onError: failed, onSuccess: () => setWeekOf(null) })
          }
          saving={lists.week.isPending}
        />
      )}
    </div>
  );
}

/**
 * A card of the schedule, in the board's own card: its title, then its type, its stage (the board's chip, with the
 * stage's colour the legend explains) and the team's labels as chips; then what it holds as a line of facts (the day
 * its post goes out, the day it is made, comments, the checklist's progress, files, a description) with who is on it
 * at the line's end; and, once it was sent, the way to its post at the portal. A press opens it; its menu (the "…" and
 * a right click) copies its link, moves it to another list (`moves`, the way that needs neither a drag nor the
 * arrows, to the schedule's lists and the client's materials alike) and deletes it. A material has no stage.
 *
 * A card the team has in Review says so on its stage chip ("In the team's review", "Approved by the team"), and one
 * the team approved that hasn't gone up carries "Send for approval" (`onSend`, plated: green stays with the page's one
 * main action), so what is ready to go to the client is found on the schedule itself (ADR 9001, addendum 2026-11-18).
 */
function PlanCardFace({
  work,
  card,
  labels,
  soon = false,
  outside = false,
  stageless = false,
  picked = false,
  drag,
  moves = () => [],
  clientLinks,
  onOpen,
  onSend,
  onDelete,
}: {
  work: PortalAgentWork | undefined;
  card: PlanCard;
  labels: PortalLabel[];
  /** The card whose post goes out first: its day in lime. */
  soon?: boolean;
  /** Already with the client, its date outside its list's week (`outsideWeek`): "fora da semana". */
  outside?: boolean;
  /** On a production board or in the finance the list says where the card is: no stage of its own. */
  stageless?: boolean;
  picked?: boolean;
  drag?: CardDrag;
  moves?: () => CardMoveTo[];
  clientLinks?: Record<string, string>;
  onOpen: () => void;
  /** Who may change the board sends a card the team approved, from its face. */
  onSend?: () => void;
  /** Who may change the board deletes it, at hand and from its menu. */
  onDelete?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const copyLink = useCopyCardLink();
  const mine = card.labels.flatMap((id) => labels.find((l) => l.id === id) ?? []);
  const checks = portalChecks(card);
  const readiness = portalCardApprovalReadiness(card);
  const inApproval = portalCardInApproval(card);
  const post = shortDay(i18n.language, card.postOn);
  const produce = shortDay(i18n.language, card.produceOn);
  const link = resolvePortalLink(card.link, { orgId: org.id, client: card.client, links: clientLinks });
  const rightClick = contextMenuHandler(() => {
    const entries: MenuEntry[] = [
      { kind: "item", id: "link", label: t("portal.card.copyLink"), icon: "link", run: () => copyLink(card) },
    ];
    let group: string | null = null;
    for (const m of moves()) {
      if (m.group !== group) {
        group = m.group;
        entries.push({ kind: "separator" }, { kind: "header", label: m.group });
      }
      entries.push({ kind: "item", id: `move-${m.id}`, label: m.name, icon: "move", run: m.go });
    }
    if (onDelete) {
      entries.push(
        { kind: "separator" },
        { kind: "item", id: "delete", label: t("portal.delete"), icon: "trash", danger: true, run: onDelete },
      );
    }
    return entries;
  });
  const facts: LineFact[] = [];
  if (post)
    facts.push({
      key: "post",
      icon: "clock",
      text: post,
      title: t("portal.plan.postOn", { when: portalWhen(i18n.language, card.postOn) }),
    });
  if (outside) facts.push({ key: "outside", icon: "calendar", text: t("portal.plan.outsideWeek"), tone: "attention" });
  if (produce)
    facts.push({
      key: "produce",
      icon: "calendar",
      text: produce,
      title: t("portal.plan.produceOn", { when: portalWhen(i18n.language, card.produceOn) }),
    });
  if (card.comments.length)
    facts.push({
      key: "comments",
      icon: "message",
      text: card.comments.length,
      title: t("portal.plan.comments", { count: card.comments.length }),
    });
  if (checks)
    facts.push({
      key: "checks",
      icon: "checks",
      text: `${checks.done}/${checks.total}`,
      title: t("portal.plan.checks", checks),
      ...(checks.done === checks.total ? { tone: "ok" as const } : {}),
    });
  if (card.files.length)
    facts.push({
      key: "files",
      icon: "attach",
      text: card.files.length,
      title: t("portal.files", { count: card.files.length }),
    });
  if (card.description) facts.push({ key: "desc", icon: "document", text: "", title: t("portal.plan.hasDescription") });
  return (
    <CardFace
      id={card.id}
      title={card.title}
      label={`${card.title}, ${stageWords(t, card.stage, card.review)}`}
      className="plan-card"
      data-stage={card.stage}
      data-soon={soon ? "" : undefined}
      picked={picked}
      drag={drag}
      onOpen={onOpen}
      onContextMenu={rightClick}
      headEnd={
        <>
          {onDelete && (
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
            label={t("portal.actionsOf", { title: card.title })}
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
            {link && (
              <MenuItem icon="external" onSelect={() => window.open(link, "_blank", "noopener,noreferrer")}>
                {t("portal.openAtPortal")}
              </MenuItem>
            )}
            <MoveItems moves={moves} icon={(m) => (m.away ? (card.material ? "calendar" : "archive") : "move")}>
              {(m) => t("portal.moveTo", { column: m.away ? `${m.name} · ${m.group}` : m.name })}
            </MoveItems>
            {onDelete && (
              <>
                <MenuSeparator />
                <MenuItem icon="trash" danger onSelect={onDelete}>
                  {t("portal.delete")}
                </MenuItem>
              </>
            )}
          </Menu>
        </>
      }
      // The redesign's Trello card (docs/adr/doug-0055-redesign-vidro.md): its labels on top (the kind first), the
      // title, the stage as a dot and its word, then the badges with its people at the end; "Abrir no portal" is in
      // its menu.
      chips={
        <>
          <Chip className="plan-card__kind" data-type={card.type}>
            {t(`portal.types.${card.type}`)}
          </Chip>
          {mine.map((label) => (
            <LabelChip key={label.id} label={label} />
          ))}
          <AgentWorkChip work={work} />
        </>
      }
      facts={facts}
      people={<MemberFaces ids={card.members} className="portal-card__who" />}
    >
      {!card.material && !stageless && (
        <span className="plan-card__stage" data-stage={card.stage}>
          {stageWords(t, card.stage, card.review)}
        </span>
      )}
      {onSend && readiness.ready ? (
        <Button size="sm" variant="primary" icon="send" block onClick={onSend} data-ready="true">
          {t("portal.sendToClient")}
        </Button>
      ) : inApproval ? (
        <InPortalApproval />
      ) : (
        onSend &&
        portalReadyToSend(card) &&
        !card.item && (
          <Button size="sm" icon="send" block onClick={onSend}>
            {t("portal.send")}
          </Button>
        )
      )}
    </CardFace>
  );
}

/**
 * A schedule list's own week (docs/adr/doug-0057-redesign-vidro-celular.md, addendum 2026-11-22): its first and last
 * day, seven days at most. Its head says it, and a card carried into it goes out on the same weekday within it.
 */
function ListWeekDialog({
  list,
  onClose,
  onSave,
  saving,
}: {
  list: { name: string; week?: PortalWeek | null };
  onClose: () => void;
  onSave: (week: PortalWeek | null) => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const [from, setFrom] = useState(list.week?.from ?? "");
  const [to, setTo] = useState(list.week?.to ?? "");
  const span = from && to ? (Date.parse(to) - Date.parse(from)) / 86_400_000 : 0;
  const invalid = Boolean(from && to && (span < 0 || span > 6));
  const ready = Boolean(from && to && !invalid);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("portal.plan.week")}
      closeLabel={t("common.close")}
      width={420}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onSave({ from, to });
        }}
      >
        <DialogBody>
          <p className="vd-muted">{t("portal.plan.weekHint")}</p>
          <Field label={t("portal.plan.weekFrom")}>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label={t("portal.plan.weekTo")} error={invalid ? t("portal.plan.weekInvalid") : undefined}>
            <Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!ready}>
            {t("common.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
