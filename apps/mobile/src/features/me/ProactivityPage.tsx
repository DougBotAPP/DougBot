import { type RondaSchedule, useRonda, useSetRonda } from "@dougbot/client";
import { type ProactivityPatch, useProactivity, useUpdateProactivity } from "@dougbot/client/lib/proactivity";
import {
  type Choice,
  initiativeStatus,
  proactivityChoices,
  proactivityStats,
  schedules,
} from "@dougbot/client/lib/proactivity-view";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, SkeletonList, useToast } from "@/ui";
import { useFollowUp } from "../chat/InitiativeActions";
import { useDirectory, useOrgId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { SheetHostProvider } from "../shared/SheetHost";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { Page } from "./parts";

export function ProactivityPage() {
  const orgId = useOrgId();
  return (
    <SheetHostProvider key={orgId}>
      <Preferences orgId={orgId} />
    </SheetHostProvider>
  );
}

function Preferences({ orgId }: { orgId: string }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const query = useProactivity(orgId);
  const update = useUpdateProactivity(orgId);
  const doug = rightHandOf(useDirectory().agents);
  const ronda = useRonda(orgId, doug?.id ?? "");
  const frequency = useSetRonda(orgId, doug?.id ?? "");
  const follow = useFollowUp(orgId);
  const title = t("settings.section.proactivity");
  if (!query.data)
    return (
      <Page title={title}>
        {query.isError ? <RetryLine onRetry={() => void query.refetch()} /> : <SkeletonList rows={5} />}
      </Page>
    );
  const { items, stats } = query.data;
  const prefs = update.isPending ? { ...query.data.prefs, ...update.variables } : query.data.prefs;
  const { topics, timing, sources } = proactivityChoices(t, prefs);
  const failed = () => toast({ title: t("ronda.failed"), icon: "x" });
  const save = (patch: ProactivityPatch) =>
    update.mutate(patch, {
      onError: failed,
      onSuccess: () => {
        if (patch.resetLearning) toast({ title: t("common.saved"), icon: "check" });
      },
    });
  const toggle = (field: "enabled" | "allowUrgent" | "quietMeetings" | "learning") => (
    <GroupedRow
      label={t(`proactivity.${field}`)}
      labelLines={0}
      toggle={prefs[field]}
      disabled={update.isPending}
      onPress={() => save({ [field]: !prefs[field] })}
    />
  );
  const select = ({ label, value, patch, options }: Choice) => (
    <GroupedRow
      key={label}
      label={label}
      labelLines={0}
      value={options.find((o) => o.value === value)?.label}
      menu
      disabled={update.isPending}
      onPress={async () => {
        const next = await pickOne({
          title: label,
          value,
          options: options.map((o) => ({ key: o.value, label: o.label })),
        });
        if (next && next !== value) save(patch(next));
      }}
    />
  );
  const schedule = frequency.isPending ? frequency.variables.schedule : ronda.data?.schedule;
  const reset = () =>
    Alert.alert(t("proactivity.reset"), t("proactivity.resetHelp"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("proactivity.reset"), style: "destructive", onPress: () => save({ resetLearning: true }) },
    ]);
  return (
    <Page title={title}>
      <GroupedHeader>{t("settings.sectionText.proactivity")}</GroupedHeader>
      <GroupedList>
        {toggle("enabled")}
        {doug && schedule ? (
          <GroupedRow
            label={t("proactivity.frequency", { name: shownName(doug.name) })}
            labelLines={0}
            sub={t(`ronda.${schedule}`)}
            subLines={0}
            menu
            disabled={frequency.isPending}
            onPress={async () => {
              const next = await pickOne({
                title: t("ronda.schedule"),
                value: schedule,
                options: schedules.map((key) => ({ key, label: t(`ronda.${key}`) })),
              });
              if (next && next !== schedule) frequency.mutate({ schedule: next as RondaSchedule }, { onError: failed });
            }}
          />
        ) : null}
      </GroupedList>
      {doug && ronda.isError ? <RetryLine onRetry={() => void ronda.refetch()} /> : null}

      <GroupedHeader>{t("proactivity.follow")}</GroupedHeader>
      {items.length === 0 ? (
        <GroupedFooter>{t("proactivity.empty")}</GroupedFooter>
      ) : (
        <GroupedList>
          {items.map((item) => (
            <GroupedRow
              key={item.id}
              label={shownName(item.agentName)}
              labelLines={0}
              sub={item.text}
              subLines={0}
              belowText={initiativeStatus(t, i18n.language, item)}
              more
              disabled={follow.pending}
              onPress={() => follow.open(item)}
            />
          ))}
        </GroupedList>
      )}
      <GroupedHeader>{t("proactivity.subjects")}</GroupedHeader>
      <GroupedList>{topics.map(select)}</GroupedList>
      <GroupedHeader>{t("proactivity.alerts")}</GroupedHeader>
      <GroupedList>
        {timing.map(select)}
        {toggle("allowUrgent")}
        {toggle("quietMeetings")}
      </GroupedList>
      <GroupedHeader>{t("proactivity.sources")}</GroupedHeader>
      <GroupedList>
        {sources.map(({ source, label, on, patch }) => (
          <GroupedRow
            key={source}
            label={label}
            labelLines={0}
            toggle={on}
            disabled={update.isPending}
            onPress={() => save(patch)}
          />
        ))}
      </GroupedList>
      <GroupedHeader>{t("peopleUsage.period.last30")}</GroupedHeader>
      <GroupedList>
        {proactivityStats(t, i18n.language, stats).map(({ label, value }) => (
          <GroupedRow key={label} label={label} labelLines={0} value={value} />
        ))}
        {toggle("learning")}
        <GroupedRow label={t("proactivity.reset")} labelLines={0} disabled={update.isPending} onPress={reset} />
      </GroupedList>
    </Page>
  );
}
