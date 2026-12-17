import { Button, useNow } from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { onCaptureEnd, setCaptureMic, stopCapture } from "./capture";
import { useCapture } from "./useCapture";
import "@/pages/meetings.css";

/** "Gravando" on top of every page while this browser records a meeting: for how long, the microphone, the way out. */
export function CaptureBar() {
  const { t } = useTranslation();
  const capture = useCapture();
  const toast = useToast();
  const qc = useQueryClient();
  useEffect(
    () =>
      onCaptureEnd((note) => {
        void qc.invalidateQueries({ queryKey: ["meetings"] });
        toast.show(t(note === "over" ? "meetings.capture.over" : "meetings.capture.done"), "info");
      }),
    [qc, t, toast],
  );
  if (!capture) return null;
  const saving = capture.phase === "saving";
  return (
    <section className="outages" aria-label={t("meetings.capture.recording")}>
      <div className="outage hold-banner mh-capbar" role="status">
        <span className="mh-live__dot" aria-hidden="true" />
        <span className="outage__text">
          <b>
            {t(saving ? "meetings.capture.saving" : "meetings.capture.recording")}{" "}
            {!saving && <Clock since={capture.startedAt} />}
          </b>
          {capture.waiting ? (
            <span>{t("meetings.capture.waiting")}</span>
          ) : (
            capture.mic === null && <span>{t("meetings.capture.noMic")}</span>
          )}
        </span>
        <span className="outage__acts">
          {capture.mic !== null && !saving && (
            <Button size="sm" aria-pressed={capture.mic} onClick={() => setCaptureMic(!capture.mic)}>
              {t(capture.mic ? "meetings.capture.micOn" : "meetings.capture.micOff")}
            </Button>
          )}
          <Button size="sm" variant="danger" loading={saving} onClick={() => void stopCapture()}>
            {t("meetings.capture.stop")}
          </Button>
        </span>
      </div>
    </section>
  );
}

function Clock({ since }: { since: number }) {
  const now = useNow(1000);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  return (
    <span className="mh-capbar__time" aria-hidden="true">
      {h > 0 ? `${h}:` : ""}
      {two(Math.floor((s % 3600) / 60))}:{two(s % 60)}
    </span>
  );
}
