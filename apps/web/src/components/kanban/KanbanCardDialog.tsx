import {
  cardOf,
  checklistCount,
  type KanbanAuthor,
  type KanbanBoard,
  type KanbanCard,
  type KanbanCardPatch,
  useDeleteKanbanCard,
  useKanbanComment,
  useRemoveKanbanComment,
  useUpdateKanbanCard,
} from "@dougbot/client";
import { formatFullDate, relativeTime } from "@dougbot/client/lib/format";
import {
  Button,
  Checkbox,
  DatePicker,
  Dialog,
  DialogBody,
  Field,
  Input,
  Meter,
  Popover,
  Select,
  Textarea,
} from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useNow } from "@/hooks/useNow";
import {
  DeleteCardDialog,
  KanbanFace,
  KanbanLabelChip,
  sameWho,
  useCopyKanbanLink,
  useKanbanFailed,
  useKanbanPeople,
} from "./parts";

/**
 * A card opened (docs/adr/doug-0050-boards.md), in the look of the schedule's own card: the mark that it is done and
 * its title as the head, then its list and place (the keyboard's way to move it), its due day, labels and members,
 * the description (kept when its field is left), the checklist, and on the side what was said about it, newest first.
 * Every change is kept as it is made. Its link and "Excluir cartão" are in the head.
 */
export function KanbanCardDialog({
  board,
  cardId,
  onClose,
}: {
  board: KanbanBoard;
  /** The card open; null: none. */
  cardId: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const failed = useKanbanFailed();
  const copyLink = useCopyKanbanLink();
  const remove = useDeleteKanbanCard(org.id, board.id);
  const [deleting, setDeleting] = useState(false);
  const card = cardId ? (cardOf(board, cardId) ?? null) : null;
  return (
    <Dialog
      open={card !== null}
      onOpenChange={(o) => !o && onClose()}
      title={card?.title ?? ""}
      closeLabel={t("common.close")}
      width={880}
      className="portal-detail kb-detail"
      // The head is the card's name itself, to press and rewrite, after the mark that says it is done. The dialog's
      // own title stays for whoever hears the page.
      leading={card ? <TitleHead key={card.id} board={board} card={card} /> : undefined}
      actions={
        card && (
          <>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="link"
              aria-label={t("kanban.card.copyLink")}
              title={t("kanban.card.copyLink")}
              onClick={() => copyLink(card)}
            />
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="trash"
              aria-label={t("kanban.card.delete")}
              title={t("kanban.card.delete")}
              onClick={() => setDeleting(true)}
            />
          </>
        )
      }
    >
      <DeleteCardDialog
        card={deleting ? card : null}
        onClose={() => setDeleting(false)}
        onDelete={(gone) => {
          onClose();
          remove.mutate(gone.id, { onError: failed });
        }}
      />
      {card && <Detail key={card.id} board={board} card={card} />}
    </Dialog>
  );
}

function usePatch(board: KanbanBoard, card: KanbanCard) {
  const { org } = useOrg();
  const failed = useKanbanFailed();
  const update = useUpdateKanbanCard(org.id, board.id);
  return (patch: KanbanCardPatch) => update.mutate({ cardId: card.id, ...patch }, { onError: failed });
}

/** The head: the mark that the card is done (pressed to say so, or to take it back) and its title, kept when left. */
function TitleHead({ board, card }: { board: KanbanBoard; card: KanbanCard }) {
  const { t } = useTranslation();
  const patch = usePatch(board, card);
  const [title, setTitle] = useState(card.title);
  return (
    <span className="portal-detail__head">
      <Button
        size="sm"
        variant="ghost"
        iconOnly
        icon={card.done ? "stageDone" : "stageTodo"}
        className="portal-detail__done"
        aria-pressed={card.done}
        aria-label={t("kanban.card.done")}
        title={card.done ? t("kanban.card.markOpen") : t("kanban.card.markDone")}
        onClick={() => patch({ done: !card.done })}
      />
      <Input
        className="portal-detail__title"
        aria-label={t("kanban.card.title")}
        value={title}
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={() => {
          const next = title.trim();
          if (next && next !== card.title) patch({ title: next });
          else setTitle(card.title);
        }}
      />
    </span>
  );
}

const newItemId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().slice(0, 12)
    : Math.random().toString(36).slice(2, 14);

function Detail({ board, card }: { board: KanbanBoard; card: KanbanCard }) {
  const { t, i18n } = useTranslation();
  const patch = usePatch(board, card);
  const people = useKanbanPeople();
  const [description, setDescription] = useState(card.description);
  const [check, setCheck] = useState("");
  const lists = [...board.lists].sort((a, b) => a.position - b.position);
  const list = lists.find((l) => l.id === card.listId);
  const siblings = list ? [...list.cards].sort((a, b) => a.position - b.position) : [];
  const place = Math.max(
    0,
    siblings.findIndex((c) => c.id === card.id),
  );
  const checks = checklistCount(card);
  const toggle = <T,>(items: readonly T[], item: T, on: boolean, same: (a: T, b: T) => boolean) =>
    on ? [...items.filter((x) => !same(x, item)), item] : items.filter((x) => !same(x, item));
  const dateLabels = {
    previousMonth: t("common.previousMonth"),
    nextMonth: t("common.nextMonth"),
    choose: t("common.chooseDate"),
    clear: t("kanban.detail.noDue"),
  };
  const checklist = card.checklist.map((c) => ({ id: c.id, text: c.text, done: c.done }));
  return (
    <DialogBody className="portal-detail__body kb-detail__body">
      <div className="portal-detail__top">
        <div className="kb-detail__props">
          <Field label={t("kanban.detail.list")}>
            <Select
              size="sm"
              value={card.listId}
              onValueChange={(listId) => listId !== card.listId && patch({ listId })}
              options={lists.map((l) => ({ value: l.id, label: l.name }))}
            />
          </Field>
          <Field label={t("kanban.detail.position")}>
            <Select
              size="sm"
              value={String(place)}
              onValueChange={(v) => Number(v) !== place && patch({ listId: card.listId, position: Number(v) })}
              options={siblings.map((_, i) => ({
                value: String(i),
                label: t("kanban.detail.positionOf", { position: i + 1 }),
              }))}
            />
          </Field>
          <Field label={t("kanban.detail.due")}>
            <DatePicker
              size="sm"
              value={card.due}
              short
              onChange={(due) => patch({ due })}
              onClear={() => patch({ due: null })}
              locale={i18n.language}
              placeholder={t("kanban.detail.noDue")}
              labels={dateLabels}
            />
          </Field>
        </div>
      </div>
      <div className="portal-detail__desc">
        <Field label={t("kanban.detail.description")}>
          <Textarea
            value={description}
            rows={4}
            maxLength={10000}
            placeholder={t("kanban.detail.descriptionPlaceholder")}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() => description !== card.description && patch({ description })}
          />
        </Field>
      </div>
      <div className="portal-detail__main">
        <div className="portal-detail__stack">
          <div className="portal-detail__pair">
            <Group label={t("kanban.detail.labels")}>
              <span className="portal-detail__chips">
                {card.labels.flatMap((id) => {
                  const label = board.labels.find((l) => l.id === id);
                  return label ? <KanbanLabelChip key={id} label={label} /> : [];
                })}
                {board.labels.length === 0 ? (
                  <span className="small muted">{t("kanban.detail.noLabels")}</span>
                ) : (
                  <Popover
                    side="bottom"
                    label={t("kanban.detail.labels")}
                    className="portal-detail__pick"
                    trigger={
                      <Button
                        size="sm"
                        iconOnly
                        icon="plus"
                        aria-label={t("kanban.detail.labels")}
                        title={t("kanban.detail.labels")}
                      />
                    }
                  >
                    <ul className="portal-detail__options">
                      {board.labels.map((label) => {
                        const boxId = `kb-label-${card.id}-${label.id}`;
                        return (
                          <li key={label.id}>
                            <Checkbox
                              id={boxId}
                              checked={card.labels.includes(label.id)}
                              onCheckedChange={(on) =>
                                patch({ labels: toggle(card.labels, label.id, on === true, (a, b) => a === b) })
                              }
                            />
                            <label htmlFor={boxId}>
                              <KanbanLabelChip label={label} />
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  </Popover>
                )}
              </span>
            </Group>
            <Group label={t("kanban.detail.members")}>
              <span className="portal-detail__chips">
                {people.known(card.members).map((w) => (
                  <span key={`${w.type}:${w.id}`} className="portal-detail__person">
                    <KanbanFace who={w} size="xs" />
                    {w.name}
                  </span>
                ))}
                <Popover
                  side="bottom"
                  label={t("kanban.detail.chooseMembers")}
                  className="portal-detail__pick"
                  trigger={
                    <Button
                      size="sm"
                      iconOnly
                      icon="personAdd"
                      aria-label={t("kanban.detail.chooseMembers")}
                      title={t("kanban.detail.chooseMembers")}
                    />
                  }
                >
                  <ul className="portal-detail__options">
                    {people.choices(card.members).map((w) => {
                      const boxId = `kb-member-${card.id}-${w.type}-${w.id}`;
                      const who: KanbanAuthor = { type: w.type, id: w.id };
                      return (
                        <li key={`${w.type}:${w.id}`}>
                          <Checkbox
                            id={boxId}
                            checked={card.members.some((m) => sameWho(m, who))}
                            onCheckedChange={(on) =>
                              patch({ members: toggle(card.members, who, on === true, sameWho) })
                            }
                          />
                          <label htmlFor={boxId} className="portal-detail__person">
                            <KanbanFace who={w} size="xs" />
                            {w.name}
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </Popover>
              </span>
            </Group>
          </div>
          <Group label={t("kanban.detail.checklist")} aside={checks ? `${checks.done}/${checks.total}` : undefined}>
            {checks && <Meter value={checks.done} max={checks.total} label={t("kanban.card.checks", checks)} />}
            <ul className="portal-detail__checks kb-checks">
              {card.checklist.map((c) => {
                const boxId = `kb-check-${card.id}-${c.id}`;
                return (
                  <li key={c.id} data-done={c.done || undefined}>
                    <Checkbox
                      id={boxId}
                      checked={c.done}
                      aria-label={c.text}
                      onCheckedChange={(done) =>
                        patch({ checklist: checklist.map((x) => (x.id === c.id ? { ...x, done: done === true } : x)) })
                      }
                    />
                    <Input
                      key={c.text}
                      className="kb-checks__text"
                      aria-label={t("kanban.detail.checkText")}
                      defaultValue={c.text}
                      maxLength={300}
                      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                      onBlur={(e) => {
                        const next = e.currentTarget.value.trim();
                        if (!next) e.currentTarget.value = c.text;
                        else if (next !== c.text)
                          patch({ checklist: checklist.map((x) => (x.id === c.id ? { ...x, text: next } : x)) });
                      }}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon="close"
                      aria-label={t("kanban.detail.removeCheck", { text: c.text })}
                      onClick={() => patch({ checklist: checklist.filter((x) => x.id !== c.id) })}
                    />
                  </li>
                );
              })}
            </ul>
            <Input
              aria-label={t("kanban.detail.addCheck")}
              placeholder={t("kanban.detail.addCheck")}
              value={check}
              maxLength={300}
              onChange={(e) => setCheck(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || !check.trim()) return;
                e.preventDefault();
                patch({ checklist: [...checklist, { id: newItemId(), text: check.trim(), done: false }] });
                setCheck("");
              }}
            />
          </Group>
        </div>
      </div>
      <Comments board={board} card={card} />
    </DialogBody>
  );
}

/** A labelled part of the card that isn't one control (chips, a checklist): the field's label over it. */
function Group({ label, aside, children }: { label: string; aside?: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings the browser's own frame and legend placement
    <div className="portal-detail__group" role="group" aria-label={label}>
      <span className="ac-field__label-row">
        <span className="ac-field__label">{label}</span>
        {aside && <span className="small muted tabular">{aside}</span>}
      </span>
      {children}
    </div>
  );
}

/** What was said about the card, newest first, under a field to say more. One's own comments can be deleted. */
function Comments({ board, card }: { board: KanbanBoard; card: KanbanCard }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const failed = useKanbanFailed();
  const people = useKanbanPeople();
  const add = useKanbanComment(org.id, board.id);
  const remove = useRemoveKanbanComment(org.id, board.id);
  const now = useNow(60_000);
  const [text, setText] = useState("");
  const send = () => {
    if (!text.trim()) return;
    add.mutate({ cardId: card.id, text: text.trim() }, { onSuccess: () => setText(""), onError: failed });
  };
  return (
    <section className="portal-detail__side" aria-label={t("kanban.detail.comments")}>
      <h3 className="ac-field__label">{t("kanban.detail.comments")}</h3>
      <form
        className="portal-detail__say"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <Textarea
          aria-label={t("kanban.detail.writeComment")}
          placeholder={t("kanban.detail.writeComment")}
          value={text}
          rows={2}
          maxLength={5000}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
          }}
        />
        <Button type="submit" size="sm" disabled={!text.trim()} loading={add.isPending}>
          {t("kanban.detail.comment")}
        </Button>
      </form>
      {card.comments.length === 0 && <p className="small muted">{t("kanban.detail.noComments")}</p>}
      <ul className="portal-detail__comments">
        {[...card.comments]
          .sort((a, b) => b.at - a.at)
          .map((c) => {
            const who = { ...c.by, name: people.nameOf(c.by) };
            const iso = new Date(c.at).toISOString();
            return (
              <li key={c.id} className="portal-comment">
                <KanbanFace who={who} size="sm" />
                <div className="portal-comment__body">
                  <span className="portal-comment__head">
                    <b>{who.name}</b>
                    <time className="small muted" dateTime={iso} title={formatFullDate(i18n.language, iso)}>
                      {relativeTime(t, i18n.language, iso, new Date(now))}
                    </time>
                    {c.by.type === "person" && c.by.id === me.user.id && (
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon="trash"
                        aria-label={t("kanban.detail.deleteComment")}
                        title={t("kanban.detail.deleteComment")}
                        onClick={() => remove.mutate({ cardId: card.id, commentId: c.id }, { onError: failed })}
                      />
                    )}
                  </span>
                  <p className="portal-comment__text">{c.text}</p>
                </div>
              </li>
            );
          })}
      </ul>
    </section>
  );
}
