import { type ConversationSession, newClientId, sessionTitle, useApi, useMe } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { formatBytes } from "@dougbot/client/lib/files";
import {
  Alert,
  Button,
  Composer,
  ComposerFile,
  type ComposerVoice,
  EmptyState,
  Icon,
  Logo,
  type VoiceNotice,
  type VoiceTake,
} from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CenteredLayout } from "@/components/AuthLayout";
import { LoadingLine } from "@/components/Loading";
import { RealtimeProvider } from "@/realtime/context";
import { type Conversation, ReportTimeline } from "./report-bug/ReportTimeline";
import "./report-bug.css";

interface Picked {
  key: string;
  file: File;
  /** An object URL for a picture's thumbnail; null for a video. */
  preview: string | null;
}

/** What the browser records the screen in, the first it can: WebM everywhere but Safari, which writes MP4. */
function recordingType(): { mime: string; ext: string } {
  const choices = [
    { mime: "video/webm;codecs=vp9", ext: "webm" },
    { mime: "video/webm", ext: "webm" },
    { mime: "video/mp4", ext: "mp4" },
  ];
  return choices.find((c) => MediaRecorder.isTypeSupported(c.mime)) ?? { mime: "", ext: "webm" };
}

const canRecord = () =>
  typeof navigator !== "undefined" &&
  typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
  typeof MediaRecorder !== "undefined";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/**
 * Records the screen until the person stops it here or in the browser's own bar, then hands the video over as a file.
 */
function useScreenRecorder(onDone: (file: File) => void) {
  const [seconds, setSeconds] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const done = useRef(onDone);
  done.current = onDone;

  const recording = seconds !== null;
  useEffect(() => {
    if (!recording) return;
    const tick = window.setInterval(() => setSeconds((s) => (s === null ? s : s + 1)), 1000);
    return () => window.clearInterval(tick);
  }, [recording]);

  // Leaving the page stops a recording in progress, and the browser's sharing with it.
  useEffect(() => () => recorder.current?.stop(), []);

  const start = async () => {
    setFailed(false);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } catch (error) {
      // Cancelled in the browser's picker: nothing to say.
      if (!(error instanceof DOMException && error.name === "NotAllowedError")) setFailed(true);
      return;
    }
    const type = recordingType();
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, type.mime ? { mimeType: type.mime } : undefined);
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = () => {
      for (const track of stream.getTracks()) track.stop();
      recorder.current = null;
      setSeconds(null);
      const blob = new Blob(chunks, { type: rec.mimeType || "video/webm" });
      if (blob.size > 0) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
        done.current(new File([blob], `screen-${stamp}.${type.ext}`, { type: blob.type }));
      }
    };
    // The browser's own "Stop sharing" ends it too.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (rec.state !== "inactive") rec.stop();
    });
    recorder.current = rec;
    rec.start(1000);
    setSeconds(0);
  };

  const stop = () => {
    if (recorder.current && recorder.current.state !== "inactive") recorder.current.stop();
  };

  return { recording, seconds: seconds ?? 0, failed, start, stop };
}

/** Files a person drags in from anywhere on the page: pictures and videos, as the report takes them. */
const taken = (files: File[]) => files.filter((f) => f.type.startsWith("image/") || f.type.startsWith("video/"));

/**
 * A file dragged over the page, wherever it is, shows the drop's outline and lands in the report when let go. What a
 * field already took (the box's own drop) isn't added twice.
 */
function useDropAnywhere(onFiles: (files: File[]) => void, off: boolean) {
  const [over, setOver] = useState(false);
  const latest = useRef(onFiles);
  latest.current = onFiles;
  useEffect(() => {
    if (off) return;
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onOver = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      setOver(true);
    };
    // Leaving the window: nothing under the pointer any more.
    const onLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setOver(false);
    };
    const onDrop = (e: DragEvent) => {
      setOver(false);
      if (!carriesFiles(e) || e.defaultPrevented) return;
      e.preventDefault();
      latest.current([...(e.dataTransfer?.files ?? [])]);
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [off]);
  return over && !off;
}

/**
 * The conversation's sessions, the current one first, as a coding harness's list: each problem is a session of its
 * own ("Nova sessão", docs/adr/doug-0056-conversation-sessions.md), and the agent starts each one fresh. Empty while
 * the conversation never had a second one, or where the server keeps no sessions.
 */
function useReportSessions(conversation: Conversation | null) {
  const api = useApi();
  return useQuery({
    queryKey: ["bug-report-sessions", conversation?.channelId ?? ""],
    queryFn: async () =>
      conversation && api.sessions
        ? (await api.sessions.list(conversation.orgId, conversation.channelId)).sessions
        : [],
    enabled: Boolean(conversation),
    refetchInterval: 30_000,
  });
}

/** The sessions down the side: the current one first, then the earlier ones, each opened with a click. */
function ReportSessionList({
  sessions,
  viewing,
  onView,
}: {
  sessions: ConversationSession[];
  viewing: string | null;
  onView: (session: ConversationSession) => void;
}) {
  const { t, i18n } = useTranslation();
  const day = new Intl.DateTimeFormat(i18n.language, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    <nav className="harness__sessions" aria-label={t("bugReport.sessions")}>
      <h2 className="harness__label">{t("bugReport.sessions")}</h2>
      <ul>
        {sessions.map((s) => {
          const key = s.id ?? "first";
          const open = viewing === null ? s.current : viewing === key;
          return (
            <li key={key}>
              <button
                type="button"
                className="harness__session"
                aria-current={open || undefined}
                onClick={() => onView(s)}
              >
                <span className="harness__session-name">{sessionTitle(s) ?? t("bugReport.untitled")}</span>
                <span className="harness__session-when">
                  {s.current ? t("bugReport.current") : day.format(new Date(s.startedAt))}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * `/reportabug` (docs/adr/doug-0064-report-a-bug.md): the person writes what broke, or says it in a voice message
 * recorded and sent as in a chat, and adds pictures, a video or a recording of their screen, dropped anywhere on the page. Sent, they
 * join the bug reports' workspace, the files go to their DM with its agent and the report is posted there (as a
 * voice message when they spoke, its words made out by the server, ADR 0100). The conversation then shows on this
 * page, the agent already at work in it: the person never sees the workspace, and coming back finds it here.
 */
export function ReportBugPage() {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const queryClient = useQueryClient();
  const desk = useQuery({ queryKey: ["bug-report-desk"], queryFn: () => api.system.bugReportDesk() });
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Picked[]>([]);
  const [notice, setNotice] = useState<VoiceNotice | null>(null);
  const [sent, setSent] = useState(0);
  const [opened, setOpened] = useState<Conversation | null>(null);
  /** The earlier session being read (its id, `first` for the first); null: the current one. */
  const [viewing, setViewing] = useState<string | null>(null);
  /** The pull requests the shown session's agent linked, for the header. */
  const [pulls, setPulls] = useState<{ n: number; url: string }[]>([]);
  /** On a phone, the sessions open over the page. */
  const [side, setSide] = useState(false);
  const me = useMe().data?.user;

  const add = (more: File[]) => {
    setFiles((now) => [
      ...now,
      ...taken(more).map((file) => ({
        key: newClientId(),
        file,
        preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
      })),
    ]);
  };
  const remove = (picked: Picked) => {
    if (picked.preview) URL.revokeObjectURL(picked.preview);
    setFiles((now) => now.filter((f) => f.key !== picked.key));
  };
  const screen = useScreenRecorder((file) => add([file]));

  const send = useMutation({
    /** `take`: a voice recording sent as it is in a chat, the moment its Send is pressed; null: the words alone. */
    mutationFn: async (take: VoiceTake | null) => {
      const opened = await api.system.openBugReport();
      const attachments: string[] = [];
      setSent(0);
      for (const picked of files) {
        const uploaded = await api.artifacts.upload(opened.orgId, picked.file, { channelId: opened.channelId });
        attachments.push(uploaded.id);
        setSent((n) => n + 1);
      }
      const body = text.trim();
      if (take) {
        // One message carries the voice, the words typed beside it and the files; the agent reads what was said.
        await api.voice.send(opened.orgId, opened.channelId, {
          blob: take.blob,
          durationMs: take.durationMs,
          peaks: take.peaks,
          clientId: newClientId(),
          language: i18n.language,
          text: body || null,
          attachments,
        });
      } else {
        await api.chat.post(opened.orgId, opened.channelId, { body, clientId: newClientId(), attachments });
      }
      return opened;
    },
    // The report stays on this page: the box empties, and the conversation under the title shows it at once.
    onSuccess: (done) => {
      for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
      setFiles([]);
      setText("");
      setOpened({ orgId: done.orgId, channelId: done.channelId });
      void queryClient.invalidateQueries({ queryKey: ["bug-report-messages", done.channelId] });
      void queryClient.invalidateQueries({ queryKey: ["bug-report-sessions", done.channelId] });
    },
  });
  const conversation: Conversation | null =
    opened ?? (desk.data?.channelId ? { orgId: desk.data.workspace.id, channelId: desk.data.channelId } : null);
  const sessions = useReportSessions(conversation);
  const list = sessions.data ?? [];
  const current = list.find((s) => s.current) ?? null;
  const shownSession = viewing === null ? current : (list.find((s) => (s.id ?? "first") === viewing) ?? current);
  const earlier = shownSession !== null && !shownSession.current;
  const afterSession = async () => {
    setViewing(null);
    setSide(false);
    if (!conversation) return;
    await queryClient.invalidateQueries({ queryKey: ["bug-report-sessions", conversation.channelId] });
    await queryClient.invalidateQueries({ queryKey: ["bug-report-messages", conversation.channelId] });
  };
  // "Nova sessão": the next report starts on an empty page, and the agent starts fresh on it.
  const fresh = useMutation({
    mutationFn: async () => {
      if (conversation && api.sessions) await api.sessions.start(conversation.orgId, conversation.channelId);
    },
    onSuccess: afterSession,
  });
  // An earlier session, continued: it becomes the current one again, its messages back in the agent's reading.
  const reopen = useMutation({
    mutationFn: async (session: ConversationSession) => {
      if (conversation && api.sessions)
        await api.sessions.reopen(conversation.orgId, conversation.channelId, session.id ?? "first");
    },
    onSuccess: afterSession,
  });
  const busy = send.isPending;
  const dropping = useDropAnywhere(add, busy || !desk.data || earlier);

  if (desk.isPending) {
    return (
      <CenteredLayout narrow>
        <LoadingLine />
      </CenteredLayout>
    );
  }
  if (!desk.data) {
    return (
      <CenteredLayout narrow>
        <EmptyState icon="alert" title={t("bugReport.closedTitle")}>
          {t("bugReport.closedText")}
        </EmptyState>
      </CenteredLayout>
    );
  }

  const { agent } = desk.data;
  // A new session is worth starting once the current one has something in it (or the conversation never had one).
  const canStartFresh = Boolean(conversation && api.sessions) && (current === null || current.messages > 0 || earlier);
  const something = text.trim().length > 0 || files.length > 0;
  const submit = () => {
    if (something && !busy && !screen.recording) send.mutate(null);
  };
  const voice: ComposerVoice | undefined = desk.data.voice
    ? {
        scope: "reportabug",
        // As in a chat: the recording goes the moment it is sent, with whatever is typed and attached.
        onTake: (recorded) => {
          setNotice(null);
          if (!busy && !screen.recording) send.mutate(recorded);
        },
        onNotice: (said) => setNotice(said === "deleted" ? null : said),
        labels: {
          record: t("voice.record"),
          recording: t("voice.recording"),
          pause: t("voice.pause"),
          resume: t("voice.resume"),
          discard: t("voice.discard"),
          send: t("voice.send"),
          listen: t("voice.listen"),
          stopListening: t("voice.stopListening"),
          keys: t("voice.keys"),
          keysHold: t("voice.keysHold"),
          keysPaused: t("voice.keysPaused"),
          left: (seconds) => t("voice.left", { seconds }),
          askDiscard: t("voice.askDiscard"),
          askDelete: t("voice.askDelete"),
          askKeep: t("voice.askKeep"),
        },
      }
    : undefined;
  const chips =
    files.length > 0
      ? files.map((f) => (
          <ComposerFile
            key={f.key}
            name={f.file.name}
            icon="video"
            preview={f.preview ?? undefined}
            detail={formatBytes(i18n.language, f.file.size)}
            status={busy ? "uploading" : "done"}
            removeLabel={t("bugReport.remove", { name: f.file.name })}
            onRemove={() => remove(f)}
          />
        ))
      : undefined;
  // What the session is about: its summary's title or its first words; a fresh one is a new session.
  const fresh0 = current !== null && current.messages === 0 && !earlier;
  const title =
    (shownSession && sessionTitle(shownSession)) ||
    (fresh0 || !conversation ? t("bugReport.newSession") : t("bugReport.title"));
  const showTimeline = conversation !== null && !fresh0;

  return (
    <div className="harness" data-side={side || undefined}>
      <aside className="harness__side">
        <div className="harness__brand">
          <Logo size={20} />
          <span>{t("bugReport.title")}</span>
        </div>
        <Button
          type="button"
          variant="primary"
          icon="pen"
          disabled={!canStartFresh || busy || fresh.isPending}
          onClick={() => (earlier ? setViewing(null) : fresh.mutate())}
        >
          {t("bugReport.newSession")}
        </Button>
        {list.length > 0 && (
          <ReportSessionList
            sessions={list}
            viewing={viewing}
            onView={(picked) => {
              setViewing(picked.current ? null : (picked.id ?? "first"));
              setSide(false);
            }}
          />
        )}
        {me && (
          <div className="harness__me">
            <span className="harness__me-name">{me.name}</span>
            <span className="harness__muted">{me.email}</span>
          </div>
        )}
      </aside>
      {side && (
        <button
          type="button"
          className="harness__scrim"
          aria-label={t("common.close")}
          onClick={() => setSide(false)}
        />
      )}
      <main className="harness__main" data-dragging={dropping || undefined}>
        <header className="harness__head">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            icon="sidebar"
            className="harness__menu"
            aria-label={t("bugReport.sessions")}
            onClick={() => setSide(true)}
          />
          <h1 className="harness__title">{title}</h1>
          <span className="harness__repo">
            <Icon name="repo" size={14} />
            DougBotAPP/dougbot
          </span>
          {pulls.map((pr) => (
            <a key={pr.n} className="harness__pull" href={pr.url} target="_blank" rel="noreferrer">
              <Icon name="pullRequest" size={14} />
              {t("bugReport.pullRequest", { n: pr.n })}
            </a>
          ))}
        </header>
        <div className="harness__scroll">
          {showTimeline && conversation ? (
            <RealtimeProvider orgId={conversation.orgId}>
              <ReportTimeline
                key={shownSession ? (shownSession.id ?? "first") : "all"}
                conversation={conversation}
                session={shownSession}
                agentName={agent.name}
                onPulls={setPulls}
              />
            </RealtimeProvider>
          ) : (
            <div className="harness__hero">
              <h2>{t("bugReport.emptyTitle")}</h2>
              <p className="harness__muted">{t("bugReport.emptyText", { name: agent.name })}</p>
            </div>
          )}
        </div>
        <footer className="harness__foot">
          {earlier && shownSession ? (
            <div className="harness__earlier">
              <p className="harness__muted">{t("bugReport.earlier")}</p>
              <div className="ac-acts">
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={reopen.isPending}
                  onClick={() => reopen.mutate(shownSession)}
                >
                  {t("bugReport.reopen")}
                </Button>
                <Button type="button" size="sm" onClick={() => setViewing(null)}>
                  {t("bugReport.backToCurrent")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <Composer
                value={text}
                onChange={setText}
                onSend={submit}
                label={t("bugReport.title")}
                placeholder={t(showTimeline ? "bugReport.askMore" : "bugReport.ask")}
                sendLabel={t("bugReport.send")}
                attachLabel={t("bugReport.attach")}
                plusLabel={t("bugReport.attach")}
                onFiles={add}
                attachments={chips}
                canSendEmpty={files.length > 0}
                sendBlocked={busy || screen.recording}
                disabled={busy}
                voice={voice}
              />
              <div className="ac-acts harness__tools">
                {canRecord() &&
                  (screen.recording ? (
                    <Button type="button" size="sm" variant="danger" icon="stop" onClick={screen.stop}>
                      {t("bugReport.stop", { time: clock(screen.seconds) })}
                    </Button>
                  ) : (
                    <Button type="button" size="sm" icon="video" disabled={busy} onClick={() => void screen.start()}>
                      {t("bugReport.record")}
                    </Button>
                  ))}
                <span className="harness__muted" aria-live="polite">
                  {busy && files.length > 0 && sent < files.length
                    ? t("bugReport.sending", { done: sent, total: files.length })
                    : t("bugReport.dropAnywhere")}
                </span>
              </div>
              {screen.failed && <Alert>{t("bugReport.recordFailed")}</Alert>}
              {notice && <Alert>{t(notice === "blocked" ? "voice.blockedWeb" : `voice.${notice}`)}</Alert>}
              {send.isError && <Alert>{errorText(t, send.error, i18n.language)}</Alert>}
            </>
          )}
          {(fresh.isError || reopen.isError) && (
            <Alert>{errorText(t, fresh.error ?? reopen.error, i18n.language)}</Alert>
          )}
        </footer>
        {dropping && (
          <div className="harness__drop" aria-hidden="true">
            <span>{t("bugReport.dropHere")}</span>
          </div>
        )}
      </main>
    </div>
  );
}
