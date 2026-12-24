import { type Issue, useMessageTaskDetails, useTaskFromMessage } from "@dougbot/client";
import { addDays } from "@dougbot/client/lib/calendar";
import { errorText } from "@dougbot/client/lib/errors";
import { dueLabel, toYmd } from "@dougbot/client/lib/format";
import { Button, DatePicker, Dialog, DialogBody, DialogFooter, Field, FormStack, Select } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { actorFromKey, actorKey, useActors } from "./actors";
import { useOrg } from "./org-context";

type Choice = { task: Issue; first: "who" | "due" };

/** A message and the thread header share one receipt. A conversation that already has a task only offers to open it. */
export function useMessageTask(messageId: string) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const navigate = useNavigate();
  const create = useTaskFromMessage(org.id);
  const [choice, setChoice] = useState<Choice | null>(null);
  const make = () => {
    if (create.isPending) return;
    create.mutate(messageId, {
      onSuccess: (task) => {
        const open = {
          label: t(task.created ? "contextMenu.open" : "contextMenu.openTask"),
          run: () =>
            void navigate({
              to: "/org/$orgId/issues",
              params: { orgId: org.id },
              search: { open: String(task.number) } as never,
            }),
        };
        toast.show(
          t(task.created ? "contextMenu.taskMade" : "contextMenu.taskHeld", { number: task.number }),
          "success",
          task.created
            ? [
                { label: t("contextMenu.assignTask"), run: () => setChoice({ task, first: "who" }) },
                { label: t("issues.due"), run: () => setChoice({ task, first: "due" }) },
                open,
              ]
            : open,
        );
      },
      onError: (error) => toast.show(errorText(t, error), "error"),
    });
  };
  return {
    make,
    dialog: choice && <MessageTaskDialog {...choice} onClose={() => setChoice(null)} />,
  };
}

function MessageTaskDialog({ task, first, onClose }: Choice & { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actors = useActors();
  const edit = useMessageTaskDetails(org.id, task);
  const number = task.number;
  const who = (
    <Field label={t("issues.form.assignee")}>
      <Select
        value={actorKey(edit.who)}
        options={actors.options(true).filter(({ value }) => {
          const actor = actorFromKey(value);
          return actor?.type !== "person" || edit.canAssign(actor.id);
        })}
        onValueChange={(key) => edit.setWho(actorFromKey(key))}
        disabled={edit.saving}
      />
    </Field>
  );
  const due = (
    <Field label={t("issues.due")}>
      <DatePicker
        value={edit.due}
        onChange={edit.setDue}
        onClear={() => edit.setDue(null)}
        disabled={edit.saving}
        placeholder={t("issues.noDue")}
        locale={i18n.language}
        labels={{
          previousMonth: t("common.previousMonth"),
          nextMonth: t("common.nextMonth"),
          choose: t("common.chooseDate"),
          clear: t("issues.removeDue"),
        }}
      />
      <div className="ac-acts">
        <Button size="sm" disabled={edit.saving} onClick={() => edit.setDue(toYmd(new Date()))}>
          {t("agenda.task.today")}
        </Button>
        <Button size="sm" disabled={edit.saving} onClick={() => edit.setDue(toYmd(addDays(new Date(), 1)))}>
          {t("agenda.task.tomorrow")}
        </Button>
      </div>
    </Field>
  );
  const save = () =>
    edit.save((undo) => {
      const detail = [edit.who && actors.name(edit.who), edit.due && dueLabel(t, i18n.language, edit.due)]
        .filter(Boolean)
        .join(" · ");
      toast.show(t("contextMenu.taskUpdated", { number }), "success", { label: t("agenda.undo"), run: undo }, detail);
      onClose();
    });
  return (
    <Dialog
      open
      title={t("threads.task.button", { number })}
      description={task.title}
      width={440}
      closeLabel={t("common.close")}
      onOpenChange={(open) => !open && onClose()}
      unsaved={edit.changed}
    >
      <DialogBody>
        <FormStack>
          {first === "who" ? who : due}
          {first === "who" ? due : who}
          {edit.error && <span role="alert">{errorText(t, edit.error)}</span>}
        </FormStack>
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" loading={edit.saving} disabled={!edit.changed} onClick={save}>
          {t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
