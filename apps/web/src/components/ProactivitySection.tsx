import { type RondaSchedule, useRonda, useSetRonda } from "@dougbot/client";
import {
  type Initiative,
  type ProactivityPatch,
  useProactivity,
  useUpdateProactivity,
} from "@dougbot/client/lib/proactivity";
import {
  type Choice,
  initiativeStatus,
  proactivityChoices,
  proactivityStats,
  schedules,
} from "@dougbot/client/lib/proactivity-view";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, Card, CardHeader, Dialog, DialogFooter, FoldRow, List, Select, SettingRow, Switch } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { InitiativeActions } from "./InitiativeActions";
import { ErrorState, LoadingLine } from "./Loading";
import { useOrg } from "./org-context";

export function ProactivitySection() {
  const {
    org: { id: orgId },
  } = useOrg();
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const query = useProactivity(orgId);
  const update = useUpdateProactivity(orgId);
  const doug = rightHandOf(useDirectory(orgId).agents);
  const ronda = useRonda(orgId, doug?.id ?? "");
  const frequency = useSetRonda(orgId, doug?.id ?? "");
  const [reset, setReset] = useState(false);
  if (!query.data)
    return query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <LoadingLine />;
  const { items, stats } = query.data;
  const prefs = update.isPending ? { ...query.data.prefs, ...update.variables } : query.data.prefs;
  const { topics, timing, sources } = proactivityChoices(t, prefs);
  const save = (patch: ProactivityPatch) =>
    update.mutate(patch, {
      onSuccess: () => {
        if (patch.resetLearning) {
          setReset(false);
          toast.show(t("common.saved"));
        }
      },
    });
  const toggle = (field: "enabled" | "allowUrgent" | "quietMeetings" | "learning") => {
    const label = t(`proactivity.${field}`);
    return (
      <SettingRow title={label} htmlFor={`proactivity-${field}`}>
        <Switch
          id={`proactivity-${field}`}
          checked={prefs[field]}
          disabled={update.isPending}
          onCheckedChange={(on) => save({ [field]: on })}
          aria-label={label}
        />
      </SettingRow>
    );
  };
  const select = ({ label, value, patch, options }: Choice) => (
    <SettingRow key={label} title={label}>
      <Select
        size="sm"
        aria-label={label}
        value={value}
        options={options}
        disabled={update.isPending}
        onValueChange={(v) => save(patch(v))}
      />
    </SettingRow>
  );
  return (
    <>
      <Card>
        {toggle("enabled")}
        {doug && (
          <SettingRow title={t("proactivity.frequency", { name: shownName(doug.name) })}>
            {ronda.data ? (
              <Select
                size="sm"
                aria-label={t("ronda.schedule")}
                options={schedules.map((value) => ({ value, label: t(`ronda.${value}`) }))}
                value={frequency.isPending ? frequency.variables.schedule : ronda.data.schedule}
                disabled={frequency.isPending}
                onValueChange={(v) => frequency.mutate({ schedule: v as RondaSchedule })}
              />
            ) : ronda.isError ? (
              <Button size="sm" onClick={() => void ronda.refetch()}>
                {t("common.retry")}
              </Button>
            ) : (
              <LoadingLine />
            )}
          </SettingRow>
        )}
      </Card>
      <Card aria-labelledby="proactivity-items">
        <CardHeader id="proactivity-items" title={t("proactivity.follow")} icon="eye" />
        {items.length === 0 ? (
          <p className="muted">{t("proactivity.empty")}</p>
        ) : (
          <List>
            {items.map((item) => (
              <FollowUp key={item.id} orgId={orgId} item={item} />
            ))}
          </List>
        )}
      </Card>
      <Card aria-labelledby="proactivity-topics">
        <CardHeader id="proactivity-topics" title={t("proactivity.subjects")} icon="message" />
        {topics.map(select)}
      </Card>
      <Card aria-labelledby="proactivity-alerts">
        <CardHeader id="proactivity-alerts" title={t("proactivity.alerts")} icon="bell" />
        {timing.map(select)}
        {toggle("allowUrgent")}
        {toggle("quietMeetings")}
      </Card>
      <Card aria-labelledby="proactivity-sources">
        <CardHeader id="proactivity-sources" title={t("proactivity.sources")} icon="plug" />
        {sources.map(({ source, label, on, patch }) => (
          <SettingRow key={source} title={label} htmlFor={`proactivity-${source}`}>
            <Switch
              id={`proactivity-${source}`}
              aria-label={label}
              checked={on}
              disabled={update.isPending}
              onCheckedChange={() => save(patch)}
            />
          </SettingRow>
        ))}
      </Card>
      <Card aria-labelledby="proactivity-feedback">
        <CardHeader id="proactivity-feedback" title={t("peopleUsage.period.last30")} icon="clock" />
        {proactivityStats(t, i18n.language, stats).map(({ label, value }) => (
          <SettingRow key={label} title={label}>
            {value}
          </SettingRow>
        ))}
        {toggle("learning")}
        <div className="ac-acts">
          <Button size="sm" disabled={update.isPending} onClick={() => setReset(true)}>
            {t("proactivity.reset")}
          </Button>
        </div>
      </Card>
      {reset && (
        <Dialog
          open
          onOpenChange={setReset}
          title={t("proactivity.reset")}
          description={t("proactivity.resetHelp")}
          closeLabel={t("common.close")}
        >
          <DialogFooter>
            <Button variant="ghost" onClick={() => setReset(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" disabled={update.isPending} onClick={() => save({ resetLearning: true })}>
              {t("proactivity.reset")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}

function FollowUp({ orgId, item }: { orgId: string; item: Initiative }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <FoldRow
      className="initiative-followup"
      open={open}
      onOpenChange={setOpen}
      title={shownName(item.agentName)}
      body={item.text}
      end={initiativeStatus(t, i18n.language, item)}
    >
      {open && <InitiativeActions orgId={orgId} item={item} />}
      {open && item.channelId && (
        <Link
          className="ac-link"
          to="/org/$orgId/dm/agent/$agentId"
          params={{ orgId, agentId: item.agentId }}
          search={item.messageId ? { m: item.messageId } : {}}
        >
          {t("issues.openConversation")}
        </Link>
      )}
    </FoldRow>
  );
}
