import { useApi } from "@dougbot/client";
import type { MeetingCard } from "@dougbot/client/lib/action-cards";
import { Button, Chip, Icon } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useOrg } from "@/components/org-context";

/**
 * Live meeting card inside a conversation (`meta.meeting`, docs/adr/doug-0126-meeting-bot.md).
 * Polls while active, displays transparency gate confirmation, late-joiner 60 s window note,
 * observed participants, recent segments, a direct Leave button, and the Drive transcript link.
 */

const TERMINAL = new Set(["ended", "interrupted", "failed"]);

const STATUS_LABEL: Record<string, string> = {
  requested: "Preparando entrada…",
  joining: "Entrando na reunião…",
  in_lobby: "Aguardando admissão no lobby…",
  gating: "Confirmando aviso de transparência no chat…",
  live: "Ouvindo e transcrevendo",
  paused: "Pausado (chat indisponível — áudio descartado)",
  leaving: "Saindo da reunião…",
  ended: "Reunião encerrada",
  interrupted: "Encerrada parcialmente",
  failed: "Não foi possível continuar",
};

const FAILURE_LABEL: Record<string, string> = {
  captcha: "A plataforma exibiu CAPTCHA (o bot nunca contorna CAPTCHA).",
  bot_blocked: "Política da reunião bloqueou bots externos.",
  signin_required: "A reunião exige login para entrar.",
  lobby_timeout: "Tempo limite na sala de espera (10 min).",
  denied: "Entrada recusada pelo anfitrião.",
  chat_closed: "O chat da reunião está fechado; por privacidade, o bot saiu sem gravar.",
  notice_unconfirmed: "Não foi possível confirmar o aviso no chat; o bot saiu sem gravar.",
  chat_lost: "O chat ficou indisponível por mais de 30 s; captura encerrada.",
  platform_changed: "A interface da plataforma mudou ou redirecionou para fora.",
  egress_lost: "A conexão de saída configurada caiu.",
  worker_lost: "O worker da reunião reiniciou; ata parcial gerada.",
  limit: "Limite de duração ou política do workspace atingido.",
};

function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function MeetingLiveCard({ card }: { card: MeetingCard }) {
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);

  const queryKey = ["meeting", org.id, card.meeting.sessionId];
  const { data: session } = useQuery({
    queryKey,
    enabled: Boolean(api.meetings),
    queryFn: () => api.meetings!.get(org.id, card.meeting.sessionId, 40),
    refetchInterval: (q) => {
      const st = q.state.data?.status;
      return st && TERMINAL.has(st) ? false : 4_000;
    },
  });

  const leave = useMutation({
    mutationFn: () => api.meetings!.leave(org.id, card.meeting.sessionId),
    onSuccess: (updated) => {
      qc.setQueryData(queryKey, updated);
    },
  });

  const status = session?.status ?? "joining";
  const active = !TERMINAL.has(status);
  const platformLabel = card.meeting.platform === "microsoft_teams" ? "Microsoft Teams" : "Google Meet";
  const minutes = session && session.durationSeconds > 0 ? Math.max(1, Math.round(session.durationSeconds / 60)) : null;
  const segments = session?.recentSegments ?? [];
  const participants = session?.participants ?? [];

  return (
    <div className="vd-callcard vd-card" data-status={active ? "calling" : status === "failed" ? "failed" : "ended"}>
      <div className="vd-callcard__head">
        <span className="vd-callcard__icon">
          <Icon name="sound" size={18} />
        </span>
        <div className="vd-callcard__text">
          <b>{card.meeting.title || `${card.meeting.displayName} · ${platformLabel}`}</b>
          <small>
            {STATUS_LABEL[status] ?? status}
            {minutes ? ` · ${minutes} min` : ""}
            {` · ${card.meeting.urlLabel}`}
          </small>
        </div>
        {active && (
          <Button size="sm" variant="danger" loading={leave.isPending} onClick={() => leave.mutate()}>
            Sair da reunião
          </Button>
        )}
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
        <Chip tone={session?.transparencyPostedAt ? "done" : "neutral"}>
          {session?.transparencyPostedAt ? "Aviso confirmado no chat" : "Aguardando aviso no chat"}
        </Chip>
        {participants.length > 0 && <Chip tone="neutral">{participants.length} participantes</Chip>}
        {session?.egressMode === "fixed_ip" && <Chip tone="neutral">IP fixo estrito</Chip>}
        {session?.speechMode === "local_only" && <Chip tone="neutral">STT local</Chip>}
      </div>

      {active && session?.transparencyPostedAt && (
        <small style={{ display: "block", marginTop: 6, opacity: 0.72 }}>
          Quem entra depois recebe o aviso em até 60 s. Qualquer participante pode enviar <code>notes stop</code> no
          chat da reunião para encerrar imediatamente.
        </small>
      )}

      {session?.failureReason && (
        <small style={{ display: "block", marginTop: 6 }}>
          {FAILURE_LABEL[session.failureReason] ?? `Motivo: ${session.failureReason}`}
        </small>
      )}

      {session?.transcriptArtifactId && (
        <div style={{ marginTop: 8 }}>
          <Link to="/org/$orgId/drive/$fileId" params={{ orgId: org.id, fileId: session.transcriptArtifactId }}>
            Abrir transcrição completa no Drive →
          </Link>
        </div>
      )}

      {segments.length > 0 && (
        <>
          <button type="button" className="vd-callcard__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Ocultar transcrição ao vivo" : `Ver transcrição (${segments.length} trechos)`}
          </button>
          {open && (
            <ol className="vd-callcard__lines">
              {segments.map((seg) => (
                <li key={seg.id}>
                  <b>
                    [{fmtTime(seg.startMs)}] {seg.kind === "gap" ? "Lacuna" : seg.speakerName || "Participante"}
                  </b>{" "}
                  {seg.text}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}
