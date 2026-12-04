import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Card, CardFooter, CardHeader, Chip, Field, Input, List, Segmented } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { MeetingJoinDialog } from "./MeetingJoinDialog";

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
    refetchInterval: 8_000,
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
        title="Reuniões externas (Google Meet & Teams)"
        action={
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Chip tone={settings.workersOnline > 0 ? "done" : "neutral"}>
              {settings.workersOnline > 0
                ? `${settings.workersOnline - settings.workersBusy}/${settings.workersOnline} livre`
                : "Worker offline"}
            </Chip>
            <Button size="sm" variant="primary" onClick={() => setJoinOpen(true)}>
              Entrar em reunião
            </Button>
          </div>
        }
      />
      <List>
        <div
          className="ac-list__row"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>Nome exibido na reunião</b>
            <small style={{ display: "block", opacity: 0.72 }}>Sem parênteses (compatível com Teams).</small>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Input
              value={nameDraft}
              disabled={!settings.canConfigure}
              onChange={(e) => setNameDraft(e.target.value)}
              style={{ width: 180 }}
            />
            {settings.canConfigure && nameDraft.trim() !== settings.displayName && (
              <Button size="sm" loading={update.isPending} onClick={() => update.mutate({ displayName: nameDraft })}>
                Salvar
              </Button>
            )}
          </div>
        </div>

        <div
          className="ac-list__row"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>Logo oficial do DougBot na câmera (1 FPS)</b>
            <small style={{ display: "block", opacity: 0.72 }}>
              Exibe o ícone oficial do DougBot no tile da chamada mesmo entrando como convidado.
            </small>
          </div>
          <Segmented
            label="Logo oficial do DougBot na câmera"
            value={settings.useLogoCamera ? "on" : "off"}
            disabled={!settings.canConfigure || update.isPending}
            options={[
              { value: "on", label: "Ligada" },
              { value: "off", label: "Desligada" },
            ]}
            onValueChange={(v) => update.mutate({ useLogoCamera: v === "on" })}
          />
        </div>

        <div
          className="ac-list__row"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>Transcrição (STT)</b>
            <small style={{ display: "block", opacity: 0.72 }}>
              Em "Somente local", o áudio nunca sai para provedores externos pagos se o servidor local falhar.
            </small>
          </div>
          <Segmented
            label="Modo de transcrição"
            value={settings.speechMode}
            disabled={!settings.canConfigure || update.isPending}
            options={[
              { value: "local_only", label: "Somente local" },
              { value: "chain", label: "Cadeia STT" },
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
              <b>Rota de rede da reunião</b>
              <small style={{ display: "block", opacity: 0.72 }}>
                Fixada do começo ao fim da chamada (sem fallback silencioso).
              </small>
            </div>
            <Segmented
              label="Rota de rede da reunião"
              value={settings.egressMode}
              disabled={!settings.canConfigure || update.isPending}
              options={[
                { value: "direct", label: "Direto" },
                { value: "fixed_ip", label: "IP fixo estrito" },
              ]}
              onValueChange={(v) => update.mutate({ egressMode: v as "direct" | "fixed_ip" })}
            />
          </div>
        )}

        <div
          className="ac-list__row"
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
        >
          <div>
            <b>Plataformas habilitadas (beta)</b>
            <small style={{ display: "block", opacity: 0.72 }}>
              Chaves individuais para ligar ou desligar cada plataforma.
            </small>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              size="sm"
              variant={settings.platforms.google_meet ? "primary" : "ghost"}
              disabled={!settings.canConfigure || update.isPending}
              onClick={() => update.mutate({ platforms: { google_meet: !settings.platforms.google_meet } })}
            >
              Google Meet: {settings.platforms.google_meet ? "On" : "Off"}
            </Button>
            <Button
              size="sm"
              variant={settings.platforms.microsoft_teams ? "primary" : "ghost"}
              disabled={!settings.canConfigure || update.isPending}
              onClick={() => update.mutate({ platforms: { microsoft_teams: !settings.platforms.microsoft_teams } })}
            >
              Teams: {settings.platforms.microsoft_teams ? "On" : "Off"}
            </Button>
          </div>
        </div>

        {activeSessions.length > 0 && (
          <div className="ac-list__row">
            <Field label={`Reuniões ativas (${activeSessions.length})`}>
              <div style={{ display: "grid", gap: 8 }}>
                {activeSessions.map((s) => (
                  <div
                    key={s.id}
                    style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
                  >
                    <span>
                      <b>{s.title || s.urlLabel}</b> · {s.status} ({Math.round(s.durationSeconds / 60)} min)
                    </span>
                    <Button size="sm" variant="danger" loading={leave.isPending} onClick={() => leave.mutate(s.id)}>
                      Sair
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
                {s.platform === "microsoft_teams" ? "Teams" : "Meet"} · {s.status}
                {s.failureReason ? ` (${s.failureReason})` : ""} · {Math.max(0, Math.round(s.durationSeconds / 60))} min
              </small>
            </div>
            {s.transcriptArtifactId && (
              <Link to="/org/$orgId/drive/$fileId" params={{ orgId: org.id, fileId: s.transcriptArtifactId }}>
                Transcrição →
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
