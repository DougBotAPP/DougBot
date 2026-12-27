import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { formatDuration } from "@dougbot/client/lib/work";
import { Button, Card, CardFooter, CardHeader, Chip, Field, Input, List, Segmented, Select } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { platformName } from "./hub-format";
import { MeetingJoinDialog } from "./MeetingJoinDialog";
import { meetingFailureText, meetingStatusText } from "./words";

const GPT_LIVE_VOICE_OPTIONS = [
  { value: "tempo", label: "Tempo (PT-BR)" },
  { value: "bossa", label: "Bossa (PT-BR)" },
  { value: "cedar", label: "Cedar (EN)" },
  { value: "marin", label: "Marin (EN)" },
  { value: "vesper", label: "Vesper" },
  { value: "beacon", label: "Beacon" },
  { value: "willow", label: "Willow" },
] as const;

const ELEVENLABS_VOICE_OPTIONS = [
  { value: "nLSNxtDmAgEDCV5VA6oz", label: "Bruno" },
  { value: "ORgG8rwdAiMYRug8RJwR", label: "Ana Alice" },
  { value: "oKjhFXrxXZ8tn8QugsEI", label: "Andhy" },
  { value: "sXSV9RZ095VZyL64w3ap", label: "Alexa" },
  { value: "xHUwLsLfyqiYOIVTzLRW", label: "Adryan" },
  { value: "4NRXT5DGqWzIcL6iVqtF", label: "Carolina" },
  { value: "mPDAoQyGzxBSkE0OAOKw", label: "Carla" },
] as const;

/**
 * Settings › Voice panel for controlling the external Meeting Bot inside DougBot
 * (docs/adr/doug-0126-meeting-bot.md). Hidden entirely when `MEETING_BRIDGE_URL` is unset.
 */
export function MeetingSettingsCard() {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const id = useId();
  const [joinOpen, setJoinOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: ["meetings", org.id, "status"],
    enabled: Boolean(api.meetings),
    queryFn: () => api.meetings!.status(org.id),
  });

  const listQuery = useQuery({
    queryKey: ["meetings", org.id, "list"],
    enabled: Boolean(api.meetings && statusQuery.data?.available),
    queryFn: () => api.meetings!.list(org.id, { limit: 10 }),
    refetchInterval: (q) => {
      if (q.state.status === "error") return false;
      const list = q.state.data?.sessions;
      if (!list) return false;
      return list.some((s) => !["ended", "interrupted", "failed"].includes(s.status)) ? 8_000 : false;
    },
  });

  const settings = statusQuery.data;
  useEffect(() => {
    if (settings?.displayName) setNameDraft(settings.displayName);
  }, [settings?.displayName]);

  const update = useMutation({
    mutationFn: (patch: Parameters<NonNullable<typeof api.meetings>["updateSettings"]>[1]) =>
      api.meetings!.updateSettings(org.id, patch),
    onSuccess: (next) => {
      setError(null);
      qc.setQueryData(["meetings", org.id, "status"], next);
    },
    onError: (e) => setError(errorText(t, e)),
  });

  const leave = useMutation({
    mutationFn: (sessionId: string) => api.meetings!.leave(org.id, sessionId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["meetings", org.id] });
    },
  });

  if (!settings || !settings.available) return null;

  const sessions = listQuery.data?.sessions ?? [];
  const activeSessions = sessions.filter((s) => !["ended", "interrupted", "failed"].includes(s.status));

  return (
    <Card aria-labelledby={`${id}-title`}>
      <CardHeader
        id={`${id}-title`}
        icon="sound"
        title={t("meetings.settings.title")}
        action={
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Chip tone={settings.workersOnline > 0 ? "done" : "neutral"}>
              {settings.workersOnline > 0
                ? t("meetings.settings.free", {
                    free: settings.workersOnline - settings.workersBusy,
                    total: settings.workersOnline,
                  })
                : t("meetings.settings.workerOffline")}
            </Chip>
            <Button size="sm" variant="primary" onClick={() => setJoinOpen(true)}>
              {t("meetings.settings.join")}
            </Button>
          </div>
        }
      />
      <List>
        <div className="ac-list__row">
          <div>
            <label htmlFor={`${id}-name`}>
              <b>{t("meetings.settings.displayName")}</b>
            </label>
            <small id={`${id}-name-hint`} style={{ display: "block", opacity: 0.72 }}>
              {t("meetings.settings.displayNameHint")}
            </small>
          </div>
          <div className="row" style={{ flex: "1 1 16rem" }}>
            <Input
              id={`${id}-name`}
              aria-describedby={`${id}-name-hint`}
              value={nameDraft}
              disabled={!settings.canConfigure}
              onChange={(e) => setNameDraft(e.target.value)}
              style={{ flex: "1 1 8rem", minWidth: 0, height: "var(--control-h-sm)" }}
            />
            {settings.canConfigure && nameDraft.trim() !== settings.displayName && (
              <Button size="sm" loading={update.isPending} onClick={() => update.mutate({ displayName: nameDraft })}>
                {t("common.save")}
              </Button>
            )}
          </div>
        </div>

        <div
          className="ac-list__row"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>{t("meetings.settings.logo")}</b>
            <small style={{ display: "block", opacity: 0.72 }}>{t("meetings.settings.logoHint")}</small>
          </div>
          <Segmented
            label={t("meetings.settings.logo")}
            value={settings.useLogoCamera ? "on" : "off"}
            disabled={!settings.canConfigure || update.isPending}
            options={[
              { value: "on", label: t("meetings.settings.on") },
              { value: "off", label: t("meetings.settings.off") },
            ]}
            onValueChange={(v) => update.mutate({ useLogoCamera: v === "on" })}
          />
        </div>

        {(settings.interactiveAvailable || settings.interactive) && (
          <>
            <div
              className="ac-list__row"
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
            >
              <div>
                <b>{t("meetings.settings.interactive")}</b>
                <small style={{ display: "block", opacity: 0.72 }}>{t("meetings.settings.interactiveHint")}</small>
              </div>
              <Segmented
                label={t("meetings.settings.interactive")}
                value={settings.interactive ? "on" : "off"}
                disabled={!settings.canConfigure || update.isPending}
                options={[
                  { value: "on", label: t("meetings.settings.on") },
                  { value: "off", label: t("meetings.settings.off") },
                ]}
                onValueChange={(v) => update.mutate({ interactive: v === "on" })}
              />
            </div>

            {(settings.voiceEngine === "gpt-live" || settings.voiceEngine === "elevenlabs") && (
              <div
                className="ac-list__row"
                style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
              >
                <div>
                  <b>{t("meetings.settings.voice")}</b>
                  <small style={{ display: "block", opacity: 0.72 }}>
                    {settings.voicePaidBy === "wallet"
                      ? t("meetings.settings.voicePaidWallet")
                      : t("meetings.settings.voicePaidOwn")}
                  </small>
                </div>
                <div style={{ minWidth: 180 }}>
                  <Select
                    aria-label={t("meetings.settings.voice")}
                    value={settings.voice ?? ""}
                    disabled={!settings.canConfigure || update.isPending}
                    options={[
                      { value: "", label: t("meetings.settings.voiceAuto") },
                      ...(settings.voiceEngine === "elevenlabs" ? ELEVENLABS_VOICE_OPTIONS : GPT_LIVE_VOICE_OPTIONS),
                    ]}
                    onValueChange={(v) => update.mutate({ voice: v || null })}
                  />
                </div>
              </div>
            )}
          </>
        )}

        {!settings.interactiveAvailable && settings.workersOnline > 0 && (
          <div className="ac-list__row">
            <div>
              <b>{t("meetings.settings.interactive")}</b>
              <small style={{ display: "block", opacity: 0.72 }}>
                {settings.interactiveUnavailableReason === "local_only" || settings.speechMode === "local_only"
                  ? t("meetings.settings.voiceLocalOnly")
                  : settings.interactiveUnavailableReason === "no_v2_worker"
                    ? t("meetings.settings.workerOffline")
                    : t("meetings.settings.voiceMissing")}
              </small>
            </div>
          </div>
        )}

        {settings.relay && (
          <div
            className="ac-list__row"
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
          >
            <div>
              <b>{t("meetings.settings.relay")}</b>
              <small style={{ display: "block", opacity: 0.72 }}>{t("meetings.settings.relayHint")}</small>
            </div>
            <Segmented
              label={t("meetings.settings.relay")}
              value={settings.relay.on ? "on" : "off"}
              disabled={!settings.canConfigure || update.isPending}
              options={[
                { value: "on", label: t("meetings.settings.on") },
                { value: "off", label: t("meetings.settings.off") },
              ]}
              onValueChange={(v) => update.mutate({ relay: v === "on" })}
            />
          </div>
        )}

        <div
          className="ac-list__row"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>{t("meetings.settings.speech")}</b>
            <small style={{ display: "block", opacity: 0.72 }}>{t("meetings.settings.speechHint")}</small>
          </div>
          <Segmented
            label={t("meetings.settings.speechMode")}
            value={settings.speechMode}
            disabled={!settings.canConfigure || update.isPending}
            options={[
              { value: "local_only", label: t("meetings.settings.localOnly") },
              { value: "chain", label: t("meetings.settings.chain") },
            ]}
            onValueChange={(v) => update.mutate({ speechMode: v as "local_only" | "chain" })}
          />
        </div>

        {settings.fixedIpAvailable && (
          <div
            className="ac-list__row"
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
          >
            <div>
              <b>{t("meetings.settings.route")}</b>
              <small style={{ display: "block", opacity: 0.72 }}>{t("meetings.settings.routeHint")}</small>
            </div>
            <Segmented
              label={t("meetings.settings.route")}
              value={settings.egressMode}
              disabled={!settings.canConfigure || update.isPending}
              options={[
                { value: "direct", label: t("meetings.settings.direct") },
                { value: "fixed_ip", label: t("meetings.card.fixedIp") },
              ]}
              onValueChange={(v) => update.mutate({ egressMode: v as "direct" | "fixed_ip" })}
            />
          </div>
        )}

        <div
          className="ac-list__row"
          style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>{t("meetings.settings.platforms")}</b>
            <small style={{ display: "block", opacity: 0.72 }}>{t("meetings.settings.platformsHint")}</small>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Button
              size="sm"
              variant={settings.platforms.google_meet ? "primary" : "ghost"}
              disabled={!settings.canConfigure || update.isPending}
              onClick={() => update.mutate({ platforms: { google_meet: !settings.platforms.google_meet } })}
            >
              {t("meetings.settings.platformState", {
                name: "Google Meet",
                state: t(settings.platforms.google_meet ? "meetings.settings.on" : "meetings.settings.off"),
              })}
            </Button>
            <Button
              size="sm"
              variant={settings.platforms.microsoft_teams ? "primary" : "ghost"}
              disabled={!settings.canConfigure || update.isPending}
              onClick={() => update.mutate({ platforms: { microsoft_teams: !settings.platforms.microsoft_teams } })}
            >
              {t("meetings.settings.platformState", {
                name: "Teams",
                state: t(settings.platforms.microsoft_teams ? "meetings.settings.on" : "meetings.settings.off"),
              })}
            </Button>
          </div>
        </div>

        {activeSessions.length > 0 && (
          <div className="ac-list__row">
            <Field label={t("meetings.settings.active", { n: activeSessions.length })}>
              <div style={{ display: "grid", gap: 8 }}>
                {activeSessions.map((s) => (
                  <div
                    key={s.id}
                    style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
                  >
                    <span>
                      <b>{s.title || s.urlLabel}</b> · {meetingStatusText(t, s.status)} (
                      {formatDuration(t, s.durationSeconds * 1000)})
                    </span>
                    <Button size="sm" variant="danger" loading={leave.isPending} onClick={() => leave.mutate(s.id)}>
                      {t("meetings.settings.leave")}
                    </Button>
                  </div>
                ))}
              </div>
            </Field>
          </div>
        )}

        {sessions.slice(0, 5).map((s) => (
          <div
            key={s.id}
            className="ac-list__row"
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
          >
            <div>
              <b>{s.title || s.urlLabel}</b>
              <small style={{ display: "block", opacity: 0.72 }}>
                {platformName(t, s.platform)} · {meetingStatusText(t, s.status)}
                {s.failureReason ? ` · ${meetingFailureText(t, s.failureReason)}` : ""} ·{" "}
                {formatDuration(t, s.durationSeconds * 1000)}
              </small>
            </div>
            {s.transcriptArtifactId && (
              <Link to="/org/$orgId/drive/$fileId" params={{ orgId: org.id, fileId: s.transcriptArtifactId }}>
                {t("meetings.settings.transcript")}
              </Link>
            )}
          </div>
        ))}
      </List>
      {error && <CardFooter>{error}</CardFooter>}
      {joinOpen && <MeetingJoinDialog onClose={() => setJoinOpen(false)} />}
    </Card>
  );
}
