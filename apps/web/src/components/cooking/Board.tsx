import { type CookingBoard, type CookingCard, useCookingBoard, useSaveCookingBoard } from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter, Field, Icon, Input, Select, Textarea } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useWords } from "./words";

const stages = ["ideas", "planned", "doing", "done"] as const;
const icons = { bug: "alert", feature: "bulb", milestone: "flag", note: "document" } as const;
const kinds = ["bug", "feature", "milestone", "note"] as const;
type Draft = { card: CookingCard; revision: number; original?: CookingCard };
export function Board({ id, notes, onDraft }: { id: string; notes: boolean; onDraft: (text: string) => boolean }) {
  const { org } = useOrg(),
    w = useWords(),
    { t } = useTranslation();
  const board = useCookingBoard(org.id, id),
    write = useSaveCookingBoard(org.id);
  const [editing, set] = useState<Draft | null>(null),
    [deleting, remove] = useState(false);
  const data = board.data;
  if (!data)
    return board.isError ? (
      <ErrorState error={board.error} onRetry={() => void board.refetch()} />
    ) : (
      <LoadingList count={3} />
    );
  const cards = data.cards.filter((c) => c.id !== id),
    memo = data.cards.find((c) => c.id === id);
  const open = (stage: CookingCard["stage"], card?: CookingCard) => {
    write.reset();
    remove(false);
    set({
      revision: data.revision,
      original: card,
      card: card ?? {
        id: notes ? id : crypto.randomUUID(),
        title: notes ? "Notas" : "",
        notes: "",
        kind: notes ? "note" : "feature",
        stage,
      },
    });
  };
  const update = (patch: Partial<CookingCard>) => {
    if (editing) set({ ...editing, card: { ...editing.card, ...patch } });
  };
  const save = (base: CookingBoard, card: CookingCard, drop = false) => {
    if (write.isPending || base.revision !== data.revision) return;
    const exists = base.cards.some((c) => c.id === card.id);
    const next = drop
      ? base.cards.filter((c) => c.id !== card.id)
      : exists
        ? base.cards.map((c) => (c.id === card.id ? card : c))
        : [...base.cards, card];
    if (next.length > 250) return;
    write.mutate({ ...base, cards: next }, { onSuccess: () => set(null) });
  };
  const copy = (card: CookingCard) =>
    onDraft((card.id === id ? card.notes : [card.title, card.notes].filter(Boolean).join("\n\n")).trim());
  const stale = editing && editing.revision !== data.revision;
  const full = data.cards.length >= 250;
  const options = stages.map((stage) => ({ value: stage, label: w(stage) }));
  const close = () => {
    if (write.isPending) return;
    const dirty =
      editing &&
      (editing.original
        ? JSON.stringify(editing.card) !== JSON.stringify(editing.original)
        : editing.card.notes || (!notes && editing.card.title));
    if (!dirty || window.confirm(w("discard"))) set(null);
  };
  return (
    <>
      {full && <div role="status">{w("limitBoard")}</div>}
      {write.isError && !editing && <ErrorState error={write.error} onRetry={() => void board.refetch()} />}
      {notes ? (
        <section className="cook-body">
          <div className="cook-row">
            <strong>{w("projectNotes")}</strong>
            <Button size="sm" disabled={full && !memo} icon="edit" onClick={() => open("ideas", memo)}>
              {w("notes")}
            </Button>
          </div>
          {memo && (
            <>
              <div className="cook-message">{memo.notes}</div>
              <div>
                <Button disabled={!memo.notes.trim()} onClick={() => copy(memo)}>
                  {w("use")}
                </Button>
              </div>
            </>
          )}
        </section>
      ) : (
        <div className="cook-board">
          {stages.map((stage) => {
            const rows = cards.filter((card) => card.stage === stage);
            return (
              <section key={stage} className="cook-column" aria-label={w(stage)}>
                <div className="cook-row">
                  <strong>
                    {w(stage)} · {rows.length}
                  </strong>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon="plus"
                    aria-label={`${w("createCard")} · ${w(stage)}`}
                    disabled={full || write.isPending}
                    onClick={() => open(stage)}
                  />
                </div>
                {rows.map((card) => (
                  <div className="cook-card" key={card.id}>
                    <button
                      type="button"
                      disabled={write.isPending}
                      className="cook-card-open"
                      onClick={() => open(stage, card)}
                    >
                      <span className="cook-note">
                        <Icon name={icons[card.kind]} size={16} /> {w(card.kind)}
                      </span>
                      <strong>{card.title}</strong>
                      {card.notes && <span className="cook-preview">{card.notes}</span>}
                    </button>
                    <Select
                      value=""
                      placeholder={w("move")}
                      aria-label={`${w("move")} ${card.title}`}
                      disabled={write.isPending}
                      options={options.filter((o) => o.value !== stage)}
                      onValueChange={(s) => save(data, { ...card, stage: s as CookingCard["stage"] })}
                    />
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      )}
      {editing && (
        <Dialog
          open
          title={notes ? w("projectNotes") : editing.original ? w("edit") : w("createCard")}
          closeLabel={t("common.close")}
          onOpenChange={(isOpen) => {
            if (!isOpen) close();
          }}
        >
          <DialogBody>
            {!notes && (
              <>
                <Field label={w("title")}>
                  <Input
                    maxLength={160}
                    disabled={write.isPending}
                    value={editing.card.title}
                    onChange={(e) => update({ title: e.target.value })}
                  />
                </Field>
                <Field label={w("kind")}>
                  <Select
                    disabled={write.isPending}
                    value={editing.card.kind}
                    onValueChange={(v) => update({ kind: v as CookingCard["kind"] })}
                    options={kinds.map((v) => ({ value: v, label: w(v) }))}
                  />
                </Field>
                <Field label={w("stage")}>
                  <Select
                    disabled={write.isPending}
                    value={editing.card.stage}
                    onValueChange={(v) => update({ stage: v as CookingCard["stage"] })}
                    options={options}
                  />
                </Field>
              </>
            )}
            <Field label={w("notes")}>
              <Textarea
                rows={notes ? 10 : 5}
                maxLength={8000}
                value={editing.card.notes}
                disabled={write.isPending}
                onChange={(e) => update({ notes: e.target.value })}
              />
            </Field>
            {stale ? <span role="alert">{w("changed")}</span> : write.isError && <ErrorState error={write.error} />}
            {editing.original && (
              <div className="cook-row">
                <Button
                  size="sm"
                  disabled={write.isPending || !!stale}
                  onClick={() => (deleting ? save(data, editing.card, true) : remove(true))}
                >
                  {w(deleting ? "confirm" : "remove")}
                </Button>
                <Button
                  size="sm"
                  disabled={write.isPending || !editing.card.title.trim() || !!stale}
                  onClick={() => {
                    if (copy(editing.card)) set(null);
                  }}
                >
                  {w("use")}
                </Button>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button disabled={write.isPending} onClick={close}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!!stale || write.isPending || !editing.card.title.trim()}
              loading={write.isPending}
              onClick={() => save(data, { ...editing.card, title: editing.card.title.trim() })}
            >
              {t("common.save")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
