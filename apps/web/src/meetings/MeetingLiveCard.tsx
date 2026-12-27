import { useApi } from "@dougbot/client";
import type { MeetingCard } from "@dougbot/client/lib/action-cards";
import { formatDuration } from "@dougbot/client/lib/work";
import { Button, Chip, Icon } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { platformName } from "./hub-format";
import { MeetingCaptureDialog } from "./MeetingCaptureDialog";
import { LiveMeetingProgress } from "./MeetingProgress";
import { meetingAssistantStateText, meetingFailureText, meetingStatusText } from "./words";

/**
 * Live meeting card inside a conversation (`meta.meeting`, docs/adr/doug-0126-meeting-bot.md).
 * Polls while active, displays transparency gate confirmation, late-joiner 60 s window note,
 * observed participants, recent segments, a direct Leave button, and the Drive transcript link.
 */

const TERMINAL = new Set(["ended", "interrupted", "failed"]);

function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function MeetingLiveCard({ card }: { card: MeetingCard }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [recording, setRecording] = useState(false);

  const queryKey = ["meeting", org.id, card.meeting.sessionId];
  const { data: session } = useQuery({
    queryKey,
    enabled: Boolean(api.meetings),
    queryFn: () => api.meetings!.get(org.id, card.meeting.sessionId, 40),
    refetchInterval: (q) => {
      if (q.state.status === "error") return false;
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

  const silence = useMutation({
    mutationFn: () => api.meetings!.silence!(org.id, card.meeting.sessionId),
    onSuccess: (updated) => {
      qc.setQueryData(queryKey, (prev: typeof updated | undefined) =>
        prev?.recentSegments ? { ...updated, recentSegments: prev.recentSegments } : updated,
      );
    },
  });

  const stopShare = useMutation({
    mutationFn: () => api.meetings!.stopShare!(org.id, card.meeting.sessionId),
    onSuccess: ({ session: updated }) => {
      qc.setQueryData(queryKey, (prev: typeof updated | undefined) =>
        prev?.recentSegments ? { ...updated, recentSegments: prev.recentSegments } : updated,
      );
    },
  });

  const status = session?.status ?? "joining";
  const active = !TERMINAL.has(status);
  const recorded = card.meeting.platform === "computer";
  const platformLabel = platformName(t, card.meeting.platform);
  const took = session && session.durationSeconds > 0 ? formatDuration(t, session.durationSeconds * 1000) : null;
  const segments = session?.recentSegments ?? [];
  const participants = session?.participants ?? [];

  return (
    <div className="vd-callcard vd-card" data-status={active ? "calling" : status === "failed" ? "failed" : "ended"}>
      <div className="ac-mediarow">
        <span className="ac-mediarow__face">
          <span className="vd-callcard__icon">
            <Icon name="sound" size={18} />
          </span>
        </span>
        <span className="ac-mediarow__head">
          <b>{card.meeting.title || `${card.meeting.displayName} · ${platformLabel}`}</b>
          <span className="ac-mediarow__meta">
            {recorded && status === "leaving" ? t("meetings.capture.saving") : meetingStatusText(t, status)}
            {took ? ` · ${took}` : ""}
          </span>
        </span>
        <div className="ac-mediarow__body">
          <p className="vd-callcard__from" style={{ marginTop: 0 }}>
            {recorded ? platformLabel : card.meeting.urlLabel}
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {!recorded && (
              <Chip tone={session?.transparencyPostedAt ? "done" : "neutral"}>
                {session?.transparencyPostedAt ? t("meetings.card.noticeConfirmed") : t("meetings.card.noticeWaiting")}
              </Chip>
            )}
            {!recorded && session?.interactive && (
              <Chip
                tone={
                  session.assistantState === "speaking" || session.assistantState === "sharing" ? "done" : "neutral"
                }
              >
                {meetingAssistantStateText(t, session.assistantState ?? "listening")}
              </Chip>
            )}
            {!recorded && session?.screenShare && (
              <Chip tone="done">{t("meetings.card.sharingScreen", { label: session.screenShare.label })}</Chip>
            )}
            {!recorded && participants.length > 0 && (
              <Chip tone="neutral">{t("meetings.card.participants", { n: participants.length })}</Chip>
            )}
            {session?.egressMode === "fixed_ip" && <Chip tone="neutral">{t("meetings.card.fixedIp")}</Chip>}
            {session?.speechMode === "local_only" && <Chip tone="neutral">{t("meetings.card.localSpeech")}</Chip>}
          </div>
        </div>
      </div>

      {active && session && <LiveMeetingProgress sessionId={session.id} />}
      {active && (
        <div className="vd-callcard__foot">
          {!recorded && session?.interactive && api.meetings?.silence && (
            <Button size="sm" variant="ghost" loading={silence.isPending} onClick={() => silence.mutate()}>
              {t("meetings.card.silence")}
            </Button>
          )}
          {!recorded && session?.screenShare && api.meetings?.stopShare && (
            <Button size="sm" variant="ghost" loading={stopShare.isPending} onClick={() => stopShare.mutate()}>
              {t("meetings.card.stopShare")}
            </Button>
          )}
          <Button size="sm" variant="danger" loading={leave.isPending} onClick={() => leave.mutate()}>
            {t(recorded ? "meetings.capture.stop" : "meetings.card.leave")}
          </Button>
        </div>
      )}

      {status === "in_lobby" && card.meeting.platform === "google_meet" && (
        <small style={{ display: "block", marginTop: 6 }}>{t("meetings.card.admitHint")}</small>
      )}
      {active && session?.transparencyPostedAt && (
        <small style={{ display: "block", marginTop: 6, opacity: 0.72 }}>
          <Trans t={t} i18nKey="meetings.card.lateJoiners" components={{ code: <code className="ac-inlinecode" /> }} />
        </small>
      )}

      {session?.failureReason && (
        <small style={{ display: "block", marginTop: 6 }}>{meetingFailureText(t, session.failureReason)}</small>
      )}
      {/* The bot can't get in: the person's own browser always can. */}
      {!recorded && status === "failed" && (
        <div style={{ marginTop: 8 }}>
          <Button size="sm" icon="mic" onClick={() => setRecording(true)}>
            {t("meetings.capture.action")}
          </Button>
        </div>
      )}
      {recording && <MeetingCaptureDialog channelId={session?.channelId} onClose={() => setRecording(false)} />}

      {session?.transcriptArtifactId && (
        <div style={{ marginTop: 8 }}>
          <Link to="/org/$orgId/drive/$fileId" params={{ orgId: org.id, fileId: session.transcriptArtifactId }}>
            {t("meetings.card.transcript")}
          </Link>
        </div>
      )}

      {segments.length > 0 && (
        <>
          <button type="button" className="vd-callcard__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t("meetings.card.hideTranscript") : t("meetings.card.showTranscript", { n: segments.length })}
          </button>
          {open && (
            <ol className="vd-callcard__lines">
              {segments.map((seg) => (
                <li key={seg.id}>
                  <b>
                    [{fmtTime(seg.startMs)}]{" "}
                    {seg.kind === "gap"
                      ? t("meetings.card.gap")
                      : seg.kind === "assistant"
                        ? seg.speakerName || card.meeting.displayName
                        : seg.speakerName || t("meetings.card.participant")}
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
