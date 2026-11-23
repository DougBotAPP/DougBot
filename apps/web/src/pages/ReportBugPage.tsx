import { meQuery, newClientId, useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { formatBytes } from "@dougbot/client/lib/files";
import {
  Alert,
  Button,
  Composer,
  ComposerFile,
  type ComposerVoice,
  EmptyState,
  type VoiceNotice,
  type VoiceTake,
} from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CenteredLayout } from "@/components/AuthLayout";
import { LoadingLine } from "@/components/Loading";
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
 * `/reportabug` (docs/adr/doug-0064-report-a-bug.md): the person writes what broke, or says it in a voice message
 * recorded and sent as in a chat, and adds pictures, a video or a recording of their screen, dropped anywhere on the page. Sent, they
 * join the bug reports' workspace, the files go to their DM with its agent, the report is posted there (as a voice
 * message when they spoke, its words made out by the server, ADR 0100) and the page opens that conversation, where
 * the agent is already at work.
 */
export function ReportBugPage() {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const desk = useQuery({ queryKey: ["bug-report-desk"], queryFn: () => api.system.bugReportDesk() });
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Picked[]>([]);
  const [notice, setNotice] = useState<VoiceNotice | null>(null);
  const [sent, setSent] = useState(0);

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
    onSuccess: async (opened) => {
      // The workspace just joined is in my list before its route asks for it.
      await queryClient.fetchQuery({ ...meQuery(api), staleTime: 0 });
      void navigate({
        to: "/org/$orgId/dm/agent/$agentId",
        params: { orgId: opened.orgId, agentId: opened.agentId },
      });
    },
  });
  const busy = send.isPending || send.isSuccess;
  const dropping = useDropAnywhere(add, busy || !desk.data);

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

  const { agent, workspace } = desk.data;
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
    files.length > 0 ? (
      <>
        {files.map((f) => (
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
        ))}
      </>
    ) : undefined;

  return (
    <CenteredLayout>
      <div className="reportbug" data-dragging={dropping || undefined}>
        <header className="reportbug__head">
          <h1 className="page-title">{t("bugReport.title")}</h1>
          <p className="reportbug__lead">{t("bugReport.lead", { name: agent.name, workspace: workspace.name })}</p>
        </header>
        <Composer
          value={text}
          onChange={setText}
          onSend={submit}
          label={t("bugReport.title")}
          placeholder={t("bugReport.ask")}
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
        <div className="ac-acts reportbug__tools">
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
          <span className="reportbug__hint" aria-live="polite">
            {busy && files.length > 0 && sent < files.length
              ? t("bugReport.sending", { done: sent, total: files.length })
              : t("bugReport.dropAnywhere")}
          </span>
        </div>
        {screen.failed && <Alert>{t("bugReport.recordFailed")}</Alert>}
        {notice && <Alert>{t(notice === "blocked" ? "voice.blockedWeb" : `voice.${notice}`)}</Alert>}
        {send.isError && <Alert>{errorText(t, send.error, i18n.language)}</Alert>}
      </div>
      {dropping && (
        <div className="reportbug__drop" aria-hidden="true">
          <span>{t("bugReport.dropHere")}</span>
        </div>
      )}
    </CenteredLayout>
  );
}
