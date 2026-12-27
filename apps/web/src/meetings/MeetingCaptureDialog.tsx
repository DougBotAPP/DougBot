import { ApiError, useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { formatDateTime } from "@/lib/intl";
import { useToast } from "@/lib/toast";
import { CaptureRefusal, canCapture, startCapture } from "./capture";
import "@/pages/meetings.css";

/**
 * "Gravar reunião" (docs/adr/doug-0126-meeting-bot.md, "Recording from the person's browser"): the meeting the person
 * is in, heard by this browser with nobody joining the room. The notice for the others is copied with the click that
 * starts it, so it is on the clipboard when the browser shows the meeting's tab.
 */
export function MeetingCaptureDialog({ channelId, onClose }: { channelId?: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState("");
  const can = canCapture() && Boolean(api.meetings?.capture);

  const start = useMutation({
    // Said in the dialog, and a closed picker isn't said at all.
    meta: { silent: true },
    mutationFn: async () => {
      const when = formatDateTime(i18n.language, new Date(), { dateStyle: "short", timeStyle: "short" });
      // Not waited for: the browser's picker needs this very click.
      const copied = navigator.clipboard.writeText(t("meetings.capture.notice")).then(
        () => true,
        () => false,
      );
      await startCapture(api.meetings!, {
        orgId: org.id,
        title: title.trim() || t("meetings.capture.defaultTitle", { when }),
        channelId,
      });
      return copied;
    },
    onSuccess: (copied) => {
      qc.invalidateQueries({ queryKey: ["meetings", org.id] });
      if (copied) toast.show(t("meetings.capture.paste"), "info");
      onClose();
    },
  });

  const why = start.error;
  const error = !can
    ? t("meetings.capture.unsupported")
    : !why || (why instanceof CaptureRefusal && why.why === "canceled")
      ? undefined
      : why instanceof CaptureRefusal
        ? t("meetings.capture.noAudio")
        : why instanceof ApiError && why.code === "meeting.no_speech"
          ? t("meetings.capture.noSpeech")
          : errorText(t, why);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("meetings.capture.action")}
      description={t("meetings.capture.text")}
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody>
        <Field label={t("meetings.join.name")}>
          <Input
            value={title}
            maxLength={120}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("meetings.join.namePlaceholder")}
          />
        </Field>
        <div className="mh-capnotice">
          <span className="mh-capnotice__label">{t("meetings.capture.noticeLabel")}</span>
          <p>{t("meetings.capture.notice")}</p>
        </div>
        {error ? (
          <p className="mh-error" role="alert">
            {error}
          </p>
        ) : (
          <p className="mh-capstep">{t("meetings.capture.pick")}</p>
        )}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!can} loading={start.isPending} onClick={() => start.mutate()}>
          {t("meetings.capture.submit")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
