import { type AppNotification, useNotificationAction, useNotificationBulkPending } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { clockAt } from "@dougbot/client/lib/format";
import { snoozeTimes } from "@dougbot/client/lib/notifications";
import { customSnooze, snoozeFields, validSnooze } from "@dougbot/client/lib/snooze";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui";
import { DateSheet } from "../portal/CardEdit";
import { useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";

export function NoticeSnooze({ item }: { item: AppNotification }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const sheet = useSheet();
  const toast = useToast();
  const action = useNotificationAction(orgId);
  const busy = useNotificationBulkPending(orgId);
  const save = async (at: Date | null) => {
    if (!at || !validSnooze(at)) return toast({ title: t("proactivity.future"), icon: "x" });
    try {
      const until = at.toISOString();
      await action.mutateAsync({ type: "snooze", item, until });
      toast({
        title: t("notifications.snoozeMenu.scheduled", { when: clockAt(i18n.language, until) }),
        action: {
          label: t("mobile.activity.undo"),
          onPress: () => action.mutate({ type: "snooze", item, until: null }),
        },
      });
    } catch (err) {
      toast({ title: errorText(t, err, i18n.language), icon: "x" });
    }
  };
  const custom = () =>
    sheet.open(
      <DateSheet
        title={t("proactivity.custom")}
        {...snoozeFields(snoozeTimes().hour)}
        required={{
          label: t("notifications.snoozeMenu.schedule"),
          error: (at) => (validSnooze(at) ? null : t("proactivity.future")),
        }}
        onSave={(day, time) => {
          if (day) void save(customSnooze(day, time));
        }}
      />,
    );
  const presets = ["hour", "tomorrow", "nextWeek"] as const;
  const times = snoozeTimes();
  return (
    <>
      <SheetTitle title={t("notifications.snoozeMenu.heading")} />
      <ActionList
        items={[
          ...presets.map((key) => ({
            key,
            label: t(`notifications.snoozeMenu.${key}`),
            hint: clockAt(i18n.language, times[key].toISOString()),
            disabled: busy,
            onPress: () => {
              sheet.close();
              void save(snoozeTimes()[key]);
            },
          })),
          { key: "custom", label: t("proactivity.custom"), disabled: busy, onPress: custom },
        ]}
      />
    </>
  );
}
