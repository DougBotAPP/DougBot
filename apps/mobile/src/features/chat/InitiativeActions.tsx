import type { Message } from "@dougbot/client";
import {
  type Initiative,
  type InitiativeAction,
  useInitiativeAction,
  useProactivity,
} from "@dougbot/client/lib/proactivity";
import {
  canResume,
  currentInitiative,
  initiativeStatus,
  tomorrowMorning,
  validSnooze,
} from "@dougbot/client/lib/proactivity-view";
import { shownName } from "@dougbot/client/lib/shown-name";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, IconButton, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { chatHref } from "../links/logic";
import { DateSheet } from "../portal/CardEdit";
import { ymdOf } from "../portal/model";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList } from "../shared/parts";
import { SheetHostProvider, useSheet, useSheetIfAny } from "../shared/SheetHost";

export function useFollowUp(orgId: string) {
  const { t } = useTranslation();
  const toast = useToast();
  const sheet = useSheet();
  const mutation = useInitiativeAction(orgId);
  const send = (item: Initiative, action: InitiativeAction["action"], at?: Date) => {
    if (mutation.isPending) return;
    if (at && !validSnooze(at)) return toast({ title: t("proactivity.future"), icon: "x" });
    mutation.mutate(
      { id: item.id, action, ...(at ? { until: at.toISOString() } : {}) },
      {
        onSuccess: () => toast({ title: t("common.saved"), icon: "check" }),
        onError: () => toast({ title: t("ronda.failed"), icon: "x" }),
      },
    );
  };
  const custom = (item: Initiative) =>
    sheet.open(
      <DateSheet
        title={t("proactivity.custom")}
        day={ymdOf(tomorrowMorning())}
        time="09:00"
        required={{
          label: t("proactivity.snooze"),
          error: (at) => (validSnooze(at) ? null : t("proactivity.future")),
        }}
        onSave={(day, time) => {
          if (day) send(item, "snooze", new Date(`${day}T${time}`));
        }}
      />,
    );
  const open = (item: Initiative, compact = false) => {
    const act = (action: InitiativeAction["action"], at?: Date) => {
      sheet.close();
      send(item, action, at);
    };
    const resume = canResume(item);
    const channelId = item.channelId;
    sheet.open(
      <>
        <SheetTitle title={shownName(item.agentName)} subtitle={t(`proactivity.topics.${item.topic}`)} />
        <ActionList
          items={[
            ...(!compact && channelId
              ? [
                  {
                    key: "open",
                    label: t("issues.openConversation"),
                    onPress: () => sheet.close(() => router.push(chatHref(channelId, null, item.messageId))),
                  },
                ]
              : []),
            { key: "tomorrow", label: t("proactivity.tomorrow"), onPress: () => act("snooze", tomorrowMorning()) },
            { key: "custom", label: t("proactivity.custom"), onPress: () => custom(item) },
            {
              key: "pause",
              label: t(resume ? "routines.resume" : "routines.pause"),
              onPress: () => act(resume ? "resume" : "pause"),
            },
            { key: "accept", label: t("proactivity.accept"), onPress: () => act("accept") },
            ...(!compact
              ? [
                  { key: "resolve", label: t("proactivity.resolve"), onPress: () => act("resolve") },
                  { key: "dismiss", label: t("blocks.app.dismiss"), onPress: () => act("dismiss") },
                ]
              : []),
          ]}
        />
      </>,
    );
  };
  return { open, custom, send, pending: mutation.isPending };
}

export function MessageInitiative({ orgId, message }: { orgId: string; message: Message }) {
  const { data } = useProactivity(orgId);
  const item = data && currentInitiative(data.items, message);
  return item ? <InitiativeActions orgId={orgId} item={item} /> : null;
}

type Props = { orgId: string; item: Initiative };
function InitiativeActions(props: Props) {
  const host = useSheetIfAny();
  return host ? (
    <Buttons {...props} />
  ) : (
    <SheetHostProvider>
      <Buttons {...props} />
    </SheetHostProvider>
  );
}

function Buttons({ orgId, item }: Props) {
  const { t, i18n } = useTranslation();
  const { open, custom, send, pending } = useFollowUp(orgId);
  return (
    <>
      {canResume(item) ? (
        <Text variant="small" tone="muted">
          {initiativeStatus(t, i18n.language, item)}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Button
          variant="secondary"
          size="sm"
          label={t("proactivity.resolve")}
          disabled={pending}
          onPress={() => send(item, "resolve")}
        />
        <Button
          variant="secondary"
          size="sm"
          label={t("proactivity.snooze")}
          disabled={pending}
          onPress={() => custom(item)}
        />
        <Button
          variant="ghost"
          size="sm"
          label={t("blocks.app.dismiss")}
          disabled={pending}
          onPress={() => send(item, "dismiss")}
        />
        <IconButton
          small
          icon="more"
          label={t("issues.moreOptions")}
          disabled={pending}
          onPress={() => open(item, true)}
        />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 12, paddingVertical: 8 },
});
