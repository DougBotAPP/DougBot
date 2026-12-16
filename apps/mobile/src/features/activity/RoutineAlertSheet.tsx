import { useApi, useSettleAlert } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { alertDue } from "@dougbot/client/lib/routine-alerts";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Button, GroupedList, GroupedRow, SheetScreen, Text, useToast } from "@/ui";

import { routineHref } from "../links/logic";
import { closeSheetsAndOpen } from "../new/parts";
import { useOpenDm } from "../new/useOpenDm";
import { Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId, useWhen } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";

/**
 * What a routine found, when it posted no message about it (docs/adr/doug-0165-routine-alerts.md, addendum
 * 2026-12-16): its words whole, by when, who found it, Feito, Amanhã às 9h and the agent to talk to. The web's
 * `RoutineAlertDialog`. The routine is one quiet row, never what opens.
 */
export function RoutineAlertSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const orgId = useOrgId();
  const dir = useDirectory();
  const when = useWhen();
  const c = useColors();
  const toast = useToast();
  const openDm = useOpenDm();
  const settle = useSettleAlert(orgId);
  // Opening a notice reads it, as everywhere; the answer is the whole notice.
  const query = useQuery({ queryKey: ["alert", orgId, id], queryFn: () => api.notifications.read(orgId, id, true) });
  const n = query.data;
  if (!n)
    return (
      <SheetScreen fit>
        {query.isError ? (
          <Text variant="small" tone="muted">
            {t("common.loadFailed")}
          </Text>
        ) : (
          <ActivityIndicator color={c.muted} />
        )}
      </SheetScreen>
    );

  const actor = n.actors[0];
  const agentId = n.source.agentId ?? (actor?.type === "agent" ? actor.id : undefined);
  const agent = agentId ? dir.agentById.get(agentId) : undefined;
  const title = n.latest.title ?? n.source.label ?? "";
  const due = alertDue(t, i18n.language, n.latest.dueAt);
  const onError = (e: unknown) => toast({ title: errorText(t, e, i18n.language), icon: "x" });
  const doing = settle.isPending ? settle.variables?.how : null;
  const done = () =>
    settle.mutate(
      { id: n.id, how: "done" },
      {
        onSuccess: () => {
          toast({
            title: t("mobile.activity.doneToast"),
            subtitle: title,
            action: { label: t("mobile.activity.undo"), onPress: () => settle.mutate({ id: n.id, how: "undo" }) },
          });
          onClose();
        },
        onError,
      },
    );
  const later = () =>
    settle.mutate(
      { id: n.id, how: "tomorrow" },
      {
        onSuccess: () => {
          toast({ title: t("notifications.snoozeMenu.toastTomorrow"), icon: "bell" });
          onClose();
        },
        onError,
      },
    );
  return (
    <SheetScreen fit>
      <SheetTitle
        leading={agent ? <Face who={{ type: "agent", id: agent.id }} size={32} live={false} /> : undefined}
        title={title}
        subtitle={[agent?.name, when.short(n.updatedAt)].filter(Boolean).join(" · ")}
      />
      {due ? (
        <Text variant="label" tone={due.late ? "danger" : "ink"}>
          {due.text}
        </Text>
      ) : null}
      {n.latest.text ? <Text variant="body">{n.latest.text}</Text> : null}
      <View style={styles.acts}>
        <Button variant="primary" wide label={t("notifications.done")} loading={doing === "done"} onPress={done} />
        <Button
          variant="secondary"
          wide
          label={t("notifications.snoozeMenu.tomorrow")}
          loading={doing === "tomorrow"}
          onPress={later}
        />
      </View>
      <GroupedList>
        {agent?.canTalk ? (
          <GroupedRow
            key="talk"
            icon="chat"
            label={t("team.sectors.ask", { name: agent.name })}
            chevron
            onPress={() => void openDm({ agentId: agent.id }, { compose: true, text: `> ${title}\n\n` })}
          />
        ) : null}
        {n.source.routineId ? (
          <GroupedRow
            key="routine"
            icon="routines"
            label={n.source.label ?? t("notifications.source.routine")}
            chevron
            onPress={() => closeSheetsAndOpen(routineHref(n.source.routineId))}
          />
        ) : null}
      </GroupedList>
    </SheetScreen>
  );
}

const styles = StyleSheet.create({ acts: { gap: 8 } });
