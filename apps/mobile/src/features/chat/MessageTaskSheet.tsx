import { type Actor, type Issue, useMessageTaskDetails, useTaskFromMessage } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { dueLabel } from "@dougbot/client/lib/format";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Filters, GroupedList, GroupedRow, Locked, OPTION_ROW, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { DUE_CHOICES, type DueChoice, dueDateOf } from "../issues/logic";
import { Face } from "../shared/Face";
import { useDirectory, useOrgId } from "../shared/hooks";
import { PickList } from "../shared/PickList";
import { SheetTitle } from "../shared/PromptForm";
import { useSheet } from "../shared/SheetHost";

/** The system menu can unmount as soon as the person taps. Keep the receipt on the screen's sheet host. */
export function useMakeMessageTask(messageId: string) {
  const { t } = useTranslation();
  const toast = useToast();
  const sheet = useSheet();
  const create = useTaskFromMessage(useOrgId());
  return async () => {
    if (create.isPending) return;
    try {
      const task = await create.mutateAsync(messageId);
      if (task.created) {
        sheet.open(<MessageTaskSheet key={task.id} task={task} />);
      } else {
        sheet.close();
        toast({
          title: t("mobile.task.held", { number: task.number }),
          icon: "issue",
          action: { label: t("mobile.task.open"), onPress: () => router.push(`/issues/${task.number}`) },
        });
      }
    } catch (error) {
      sheet.close();
      toast({ title: errorText(t, error), icon: "x" });
    }
  };
}

const keyOf = (who: Actor | null) => (who ? `${who.type}:${who.id}` : "none");

function MessageTaskSheet({ task }: { task: Issue }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const sheet = useSheet();
  const dir = useDirectory();
  const edit = useMessageTaskDetails(useOrgId(), task);
  const [choosing, setChoosing] = useState(false);
  const [due, setDue] = useState<DueChoice>("none");
  if (choosing) {
    const people: (Actor | null)[] = [
      null,
      ...dir.agents.filter((a) => a.canTalk !== false).map((a) => ({ type: "agent" as const, id: a.id })),
      ...[...dir.memberById.keys()].filter(edit.canAssign).map((id) => ({ type: "person" as const, id })),
    ];
    return (
      <>
        <Button variant="ghost" label={t("common.back")} onPress={() => setChoosing(false)} />
        <PickList
          options={people.map((who) => ({
            value: keyOf(who),
            label: who ? dir.nameOf(who) : t("issues.noAssignee"),
            keywords: who?.type === "agent" ? (dir.agentById.get(who.id)?.role ?? "") : "",
            who,
            leading: who && <Face who={who} size={OPTION_ROW.face} live={false} />,
            icon: "person" as const,
          }))}
          value={keyOf(edit.who)}
          onPick={({ who }) => {
            edit.setWho(who);
            setChoosing(false);
          }}
          searchLabel={t("issues.form.assignee")}
          placeholder={t("mobile.new.chatSearch")}
          noResults={t("share.noResults")}
        />
      </>
    );
  }
  const save = () =>
    edit.save((undo) => {
      sheet.close();
      toast({
        title: t("contextMenu.taskUpdated", { number: task.number }),
        subtitle: [edit.who && dir.nameOf(edit.who), edit.due && dueLabel(t, i18n.language, edit.due)]
          .filter(Boolean)
          .join(" · "),
        action: { label: t("agenda.undo"), onPress: undo },
      });
    });
  return (
    <>
      <SheetTitle title={t("mobile.task.made", { number: task.number })} subtitle={task.title} />
      <Text variant="small" tone="muted">
        {t("mobile.task.madeSub")}
      </Text>
      <Locked when={edit.saving}>
        <GroupedList>
          <GroupedRow
            label={t("issues.form.assignee")}
            value={edit.who ? dir.nameOf(edit.who) : t("issues.noAssignee")}
            {...(edit.who
              ? { leading: <Face who={edit.who} size={OPTION_ROW.face} live={false} /> }
              : { icon: "person" as const })}
            chevron
            onPress={() => setChoosing(true)}
          />
        </GroupedList>
      </Locked>
      <Text variant="small" tone="muted">
        {t("issues.due")}
      </Text>
      <Locked when={edit.saving}>
        <Filters
          items={DUE_CHOICES.map((d) => ({ key: d, label: t(`mobile.issues.form.dueChoice.${d}`) }))}
          value={due}
          onChange={(key) => {
            setDue(key as DueChoice);
            edit.setDue(dueDateOf(key as DueChoice));
          }}
        />
      </Locked>
      {edit.error ? (
        <Text variant="body" tone="danger">
          {errorText(t, edit.error)}
        </Text>
      ) : null}
      <Button
        variant="primary"
        wide
        label={t("common.save")}
        disabled={!edit.changed}
        loading={edit.saving}
        onPress={save}
      />
      <Button
        variant="ghost"
        wide
        label={t(edit.changed ? "common.cancel" : "contextMenu.openTask")}
        disabled={edit.saving}
        onPress={() => sheet.close(edit.changed ? undefined : () => router.push(`/issues/${task.number}`))}
      />
    </>
  );
}
