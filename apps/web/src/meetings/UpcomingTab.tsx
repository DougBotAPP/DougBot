import type {
  MeetingAutoJoinMode,
  MeetingAutoJoinOverride,
  MeetingHubRules,
  UpcomingMeetingItem,
  UpcomingMeetingsList,
} from "@dougbot/client";
import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Chip, EmptyState, Icon, Menu, MenuItem, Select, SettingRow, Skeleton, Switch } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import {
  AUTO_JOIN_MODES,
  autoJoinModeName,
  autoJoinReason,
  byDay,
  dayLabel,
  platformName,
  providerName,
  sessionStatusName,
  timeRange,
} from "./hub-format";

const LazyBriefingPanel = lazy(() => import("./BriefingPanel").then((m) => ({ default: m.BriefingPanel })));
const LazyScheduleMeetingDialog = lazy(() =>
  import("./ScheduleMeetingDialog").then((m) => ({ default: m.ScheduleMeetingDialog })),
);

const upcomingKey = (orgId: string) => ["meetings", orgId, "upcoming"] as const;

/**
 * Próximas (docs/adr/doug-0127-meetings-hub.md): the calendars this person has, the auto-join rule, and each upcoming
 * meeting with "Doug entra", "Entrar agora", Remarcar and Cancelar.
 */
export function UpcomingTab() {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<UpcomingMeetingItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [briefing, setBriefing] = useState<string | null>(null);
  const uid = useId();

  const query = useQuery({
    queryKey: upcomingKey(org.id),
    enabled: Boolean(api.meetings?.upcoming),
    queryFn: () => api.meetings!.upcoming!(org.id),
    refetchInterval: 60_000,
  });
  const put = (next: UpcomingMeetingsList) => qc.setQueryData(upcomingKey(org.id), next);
  const patchMeeting = (m: UpcomingMeetingItem) => {
    const cur = qc.getQueryData<UpcomingMeetingsList>(upcomingKey(org.id));
    if (cur) put({ ...cur, meetings: cur.meetings.map((x) => (x.id === m.id ? m : x)) });
  };
  const fail = (e: unknown) => setError(errorText(t, e));

  const sync = useMutation({
    mutationFn: () => api.meetings!.syncUpcoming!(org.id),
    onSuccess: (next) => {
      setError(null);
      put(next);
    },
    onError: fail,
  });
  const rules = useMutation({
    mutationFn: (patch: Partial<MeetingHubRules>) => api.meetings!.updateHubRules!(org.id, patch),
    onSuccess: (saved) => {
      setError(null);
      qc.setQueryData<UpcomingMeetingsList>(upcomingKey(org.id), (current) => current && { ...current, rules: saved });
      return qc.invalidateQueries({ queryKey: upcomingKey(org.id) });
    },
    onError: fail,
  });
  const autoJoin = useMutation({
    mutationFn: (v: { id: string; override: MeetingAutoJoinOverride }) =>
      api.meetings!.setAutoJoin!(org.id, v.id, v.override),
    onSuccess: patchMeeting,
    onError: fail,
  });
  const join = useMutation({
    mutationFn: (id: string) => api.meetings!.joinUpcoming!(org.id, id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["meetings", org.id] });
    },
    onError: fail,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.meetings!.cancelUpcoming!(org.id, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: upcomingKey(org.id) }),
    onError: fail,
  });

  const data = query.data;
  if (query.isPending) return <Skeleton height={160} />;
  if (!data) {
    return (
      <EmptyState size="page" title={t("meetings.hub.upcoming.loadFailed")}>
        {errorText(t, query.error)}
      </EmptyState>
    );
  }

  const locale = i18n.language;
  const now = Date.now();
  const groups = byDay(data.meetings);

  return (
    <div className="mh-upcoming">
      <div className="mh-bar">
        <ul className="mh-cals" aria-label={t("meetings.hub.upcoming.calendars")}>
          {data.connections.map((c) => (
            <li key={c.provider}>
              {c.connected ? (
                <Chip icon="check" tone={c.syncable ? "done" : "neutral"} title={c.accountLabel ?? undefined}>
                  {c.syncable
                    ? providerName(t, c.provider)
                    : t("meetings.hub.upcoming.connected", { name: providerName(t, c.provider) })}
                </Chip>
              ) : (
                <Link
                  to="/org/$orgId/settings/$section"
                  params={{ orgId: org.id, section: "connectors" }}
                  className="mh-cals__connect"
                >
                  <Icon name="plus" />
                  {t("meetings.hub.upcoming.connect", { name: providerName(t, c.provider) })}
                </Link>
              )}
            </li>
          ))}
        </ul>
        <div className="mh-bar__actions">
          <Button size="sm" icon="refresh" loading={sync.isPending} onClick={() => sync.mutate()}>
            {t("meetings.hub.upcoming.sync")}
          </Button>
          <Button size="sm" variant="primary" icon="plus" onClick={() => setCreating(true)}>
            {t("meetings.hub.upcoming.newMeeting")}
          </Button>
        </div>
      </div>

      <section className="mh-rules" aria-label={t("meetings.hub.upcoming.rules")}>
        <span className="mh-rules__label">
          <Icon name="sparkle" />
          {t("meetings.hub.upcoming.joinsIn")}
        </span>
        <Select
          size="sm"
          value={data.rules.autoJoinMode}
          onValueChange={(v) => rules.mutate({ autoJoinMode: v as MeetingAutoJoinMode })}
          options={AUTO_JOIN_MODES.map((v) => ({ value: v, label: autoJoinModeName(t, v) }))}
          aria-label={t("meetings.hub.upcoming.rules")}
        />
        <span className="mh-rules__toggle">
          <Switch
            id={`${uid}-private`}
            checked={data.rules.skipPrivate}
            onCheckedChange={(v) => rules.mutate({ skipPrivate: v })}
          />
          <label htmlFor={`${uid}-private`}>{t("meetings.hub.upcoming.skipPrivate")}</label>
        </span>
        <span className="mh-rules__toggle">
          <Switch
            id={`${uid}-one`}
            checked={data.rules.skipOneOnOne}
            onCheckedChange={(v) => rules.mutate({ skipOneOnOne: v })}
          />
          <label htmlFor={`${uid}-one`}>{t("meetings.hub.upcoming.skipOneOnOne")}</label>
        </span>
        {!data.bridgeAvailable && <span className="mh-rules__note">{t("meetings.hub.upcoming.noBridge")}</span>}
      </section>

      {api.meetings?.updateHubRules && data.rules.followUpDays != null && (
        <SettingRow
          title={t("meetings.hub.upcoming.tracking")}
          hint={{ name: t("meetings.hub.upcoming.tracking"), text: t("meetings.hub.upcoming.trackingHint") }}
        >
          <Select
            size="sm"
            aria-label={t("meetings.hub.upcoming.tracking")}
            disabled={rules.isPending}
            value={String(
              rules.isPending ? (rules.variables.followUpDays ?? data.rules.followUpDays) : data.rules.followUpDays,
            )}
            onValueChange={(v) => rules.mutate({ followUpDays: Number(v) })}
            options={[
              { value: "0", label: t("meetings.hub.upcoming.trackingOff") },
              { value: "1", label: t("meetings.hub.upcoming.trackingDay") },
              ...[3, 7].map((n) => ({ value: String(n), label: t("meetings.hub.upcoming.trackingDays", { n }) })),
            ]}
          />
        </SettingRow>
      )}

      {(error || data.syncErrors.length > 0) && (
        <p className="mh-error" role="alert">
          {error ??
            data.syncErrors
              .map((failed) => t("meetings.hub.upcoming.syncFailed", { name: providerName(t, failed.provider) }))
              .join(" ")}
        </p>
      )}

      {groups.length === 0 ? (
        <EmptyState
          size="page"
          agent
          title={t("meetings.hub.upcoming.emptyTitle")}
          actions={
            <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
              {t("meetings.hub.upcoming.newMeeting")}
            </Button>
          }
        >
          {t("meetings.hub.upcoming.emptyBody")}
        </EmptyState>
      ) : (
        groups.map((g) => {
          const label = dayLabel(t, g.day, locale);
          return (
            <section key={g.day} className="mh-day" aria-label={label}>
              <h2 className="mh-day__title">{label}</h2>
              <ul className="mh-list">
                {g.items.map((m) => {
                  const started = new Date(m.startAt).getTime() <= now + 10 * 60_000;
                  const doug = m.autoJoin.willAutoJoin;
                  const asks = m.autoJoin.decision === "ask";
                  return (
                    <li key={m.id} className="mh-meeting" data-asks={asks && started ? "" : undefined}>
                      <div className="mh-meeting__time">{timeRange(m.startAt, m.endAt, locale)}</div>
                      <div className="mh-meeting__main">
                        <div className="mh-meeting__title" id={`${uid}-title-${m.id}`}>
                          {m.title}
                          {m.isPrivate && <Chip>{t("meetings.hub.upcoming.private")}</Chip>}
                        </div>
                        <div className="mh-meeting__meta">
                          <span>{providerName(t, m.provider)}</span>
                          {m.platform && <span>{platformName(t, m.platform)}</span>}
                          {m.attendees.length > 0 && (
                            <span title={m.attendees.map((a) => a.email).join(", ")}>
                              {t("meetings.hub.upcoming.people", { count: m.attendees.length })}
                            </span>
                          )}
                          <span>{autoJoinReason(t, m.autoJoin.reason)}</span>
                        </div>
                        {m.linkedSession && (
                          <Chip icon="sound" tone="info">
                            {sessionStatusName(t, m.linkedSession.status)}
                          </Chip>
                        )}
                      </div>
                      <div className="mh-meeting__actions">
                        <span className="mh-meeting__doug">
                          <Switch
                            id={`${uid}-doug-${m.id}`}
                            checked={doug}
                            disabled={!m.hasMeetingUrl}
                            onCheckedChange={(v) => autoJoin.mutate({ id: m.id, override: v ? "always" : "never" })}
                            aria-describedby={`${uid}-title-${m.id}`}
                          />
                          <label htmlFor={`${uid}-doug-${m.id}`}>{t("meetings.hub.upcoming.dougJoins")}</label>
                        </span>
                        {data.bridgeAvailable && m.hasMeetingUrl && !m.linkedSession && (
                          <Button
                            size="sm"
                            variant={asks && started ? "primary" : "default"}
                            loading={join.isPending && join.variables === m.id}
                            onClick={() => join.mutate(m.id)}
                          >
                            {t("meetings.hub.upcoming.joinNow")}
                          </Button>
                        )}
                        {api.meetings?.briefing && (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="chevronDown"
                            aria-expanded={briefing === m.id}
                            aria-controls={`${uid}-brief-${m.id}`}
                            onClick={() => setBriefing(briefing === m.id ? null : m.id)}
                          >
                            {t("meetings.hub.upcoming.briefing")}
                          </Button>
                        )}
                        <Menu
                          align="end"
                          label={t("meetings.hub.upcoming.actions", { title: m.title })}
                          trigger={
                            <Button
                              size="sm"
                              variant="ghost"
                              icon="more"
                              aria-label={t("meetings.hub.upcoming.moreActions", { title: m.title })}
                            />
                          }
                        >
                          {m.autoJoinOverride !== "inherit" && (
                            <MenuItem
                              icon="refresh"
                              onSelect={() => autoJoin.mutate({ id: m.id, override: "inherit" })}
                            >
                              {t("meetings.hub.upcoming.followRule")}
                            </MenuItem>
                          )}
                          {m.canEdit && (
                            <MenuItem icon="edit" onSelect={() => setEditing(m)}>
                              {t("meetings.hub.upcoming.reschedule")}
                            </MenuItem>
                          )}
                          {m.canEdit && (
                            <MenuItem
                              icon="trash"
                              danger
                              onSelect={() => {
                                if (window.confirm(t("meetings.hub.upcoming.cancelConfirm", { title: m.title }))) {
                                  cancel.mutate(m.id);
                                }
                              }}
                            >
                              {t("meetings.hub.upcoming.cancel")}
                            </MenuItem>
                          )}
                        </Menu>
                      </div>
                      {briefing === m.id && (
                        <Suspense fallback={null}>
                          <LazyBriefingPanel eventId={m.id} id={`${uid}-brief-${m.id}`} />
                        </Suspense>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })
      )}

      {(creating || editing) && (
        <Suspense fallback={null}>
          <LazyScheduleMeetingDialog
            connections={data.connections}
            editing={editing}
            onClose={() => {
              setCreating(false);
              setEditing(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
