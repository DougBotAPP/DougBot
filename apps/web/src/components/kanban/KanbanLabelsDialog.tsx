import {
  KANBAN_COLORS,
  type KanbanBoard,
  type KanbanColor,
  type KanbanLabelInput,
  useUpdateKanbanBoard,
} from "@dougbot/client";
import { Button, Dialog, DialogBody, EmptyState, Input, Select } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useKanbanFailed } from "./parts";

/** A label's colour as the server keeps it, or gray for one it doesn't name. */
const colorOf = (color: string): KanbanColor =>
  (KANBAN_COLORS as readonly string[]).includes(color) ? (color as KanbanColor) : "gray";

/**
 * "Etiquetas" (docs/adr/doug-0050-boards.md): the board's labels, each with its name (kept on Enter or on leaving the
 * field), its colour and a way out, then a new one. The board keeps its whole list, so each change sends it all; a
 * label taken out leaves the cards that had it.
 */
export function KanbanLabelsDialog({
  open,
  board,
  onClose,
}: {
  open: boolean;
  board: KanbanBoard;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const failed = useKanbanFailed();
  const update = useUpdateKanbanBoard(org.id, board.id);
  const [name, setName] = useState("");
  const [color, setColor] = useState<KanbanColor>("green");
  const current = (): KanbanLabelInput[] =>
    // A label shown before the server answered has no id of its own yet: the server gives it one.
    board.labels.map((l) => ({
      ...(!l.id.startsWith("new-") && { id: l.id }),
      name: l.name,
      color: colorOf(l.color),
    }));
  const save = (labels: KanbanLabelInput[]) => update.mutate({ labels }, { onError: failed });
  const colors = KANBAN_COLORS.map((value) => ({
    value,
    label: t(`kanban.labels.colors.${value}`),
    leading: <span className="kb-swatch" data-kb-color={value} aria-hidden="true" />,
  }));
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("kanban.labels.title")}
      closeLabel={t("common.close")}
      width={520}
    >
      <DialogBody className="plan-labels">
        {board.labels.length === 0 && <EmptyState size="inline">{t("kanban.labels.none")}</EmptyState>}
        <ul className="plan-labels__list">
          {board.labels.map((label) => (
            <li key={label.id} className="plan-labels__row">
              <span className="kb-swatch" data-kb-color={label.color} aria-hidden="true" />
              <Input
                key={label.name}
                aria-label={`${t("kanban.labels.name")}: ${label.name}`}
                defaultValue={label.name}
                maxLength={40}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                onBlur={(e) => {
                  const next = e.currentTarget.value.trim();
                  if (next && next !== label.name)
                    save(current().map((l) => (l.id === label.id ? { ...l, name: next } : l)));
                }}
              />
              <Select
                aria-label={`${t("kanban.labels.color")}: ${label.name}`}
                value={colorOf(label.color)}
                onValueChange={(next) => save(current().map((l) => (l.id === label.id ? { ...l, color: next } : l)))}
                options={colors}
              />
              <Button
                variant="ghost"
                iconOnly
                icon="trash"
                aria-label={t("kanban.labels.delete", { name: label.name })}
                onClick={() => save(current().filter((l) => l.id !== label.id))}
              />
            </li>
          ))}
        </ul>
        <form
          className="plan-labels__row plan-labels__new"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            save([...current(), { name: name.trim(), color }]);
            setName("");
          }}
        >
          <span className="kb-swatch" data-kb-color={color} aria-hidden="true" />
          <Input
            aria-label={t("kanban.labels.name")}
            placeholder={t("kanban.labels.name")}
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
          />
          <Select aria-label={t("kanban.labels.color")} value={color} onValueChange={setColor} options={colors} />
          <Button type="submit" variant="primary" disabled={!name.trim()} loading={update.isPending}>
            {t("kanban.labels.add")}
          </Button>
        </form>
      </DialogBody>
    </Dialog>
  );
}
