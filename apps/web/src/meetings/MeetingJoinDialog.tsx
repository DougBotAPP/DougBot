import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Segmented } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

/**
 * Dialog opened from a conversation's menu or Settings › Voice to send `DougBot Notes`
 * directly into a Google Meet or Microsoft Teams call (docs/adr/doug-0126-meeting-bot.md).
 */
export function MeetingJoinDialog({ channelId, onClose }: { channelId?: string; onClose: () => void }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [interactive, setInteractive] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Whose bot goes: where it is DougBot's own, the audio crosses its site, and whoever sends it is told before.
  const statusQuery = useQuery({
    queryKey: ["meetings", org.id, "status"],
    enabled: Boolean(api.meetings),
    queryFn: () => api.meetings!.status(org.id),
  });
  const settings = statusQuery.data;
  const interactiveOn = interactive ?? Boolean(settings?.interactive && settings?.interactiveAvailable);

  useEffect(() => {
    if (interactive === null && settings) {
      setInteractive(Boolean(settings.interactive && settings.interactiveAvailable));
    }
  }, [interactive, settings]);

  const join = useMutation({
    mutationFn: () =>
      api.meetings!.join(org.id, {
        meetingUrl: url.trim(),
        title: title.trim() || undefined,
        channelId,
        ...(settings?.interactiveAvailable ? { interactive: interactiveOn } : {}),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["meetings", org.id] });
      onClose();
    },
    onError: (e) => setError(errorText(t, e)),
  });
  const isGoogleMeet = /^https:\/\/meet\.google\.com\//i.test(url.trim());
  const viaDougBot = Boolean(interactiveOn ? settings?.relay?.interactiveNext : settings?.relay?.next) && isGoogleMeet;
  const interactiveGuest = interactiveOn && !viaDougBot && settings?.hasBotAccount === false && isGoogleMeet;

  const ready =
    !statusQuery.isPending &&
    /^https:\/\/(meet\.google\.com|teams\.live\.com|teams\.microsoft\.com)\//i.test(url.trim());

  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
      title={t("meetings.join.title")}
      description={
        <Trans
          t={t}
          i18nKey={interactiveOn ? "meetings.join.descriptionInteractive" : "meetings.join.description"}
          components={{ code: <code className="ac-inlinecode" /> }}
        />
      }
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody>
        <Field
          label={t("meetings.join.url")}
          error={error ?? undefined}
          example={
            viaDougBot
              ? t("meetings.join.viaDougBot")
              : interactiveGuest
                ? t("meetings.join.interactiveGuestHint")
                : undefined
          }
        >
          <Input
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setError(null);
            }}
            placeholder="https://meet.google.com/abc-defg-hij"
            autoFocus
          />
        </Field>
        <Field label={t("meetings.join.name")}>
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("meetings.join.namePlaceholder")}
          />
        </Field>
        {settings?.interactiveAvailable && (
          <Field label={t("meetings.join.interactive")} example={t("meetings.join.interactiveHint")}>
            <Segmented
              label={t("meetings.join.interactive")}
              value={interactiveOn ? "on" : "off"}
              options={[
                { value: "on", label: t("meetings.settings.on") },
                { value: "off", label: t("meetings.settings.off") },
              ]}
              onValueChange={(v) => setInteractive(v === "on")}
            />
          </Field>
        )}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!ready} loading={join.isPending} onClick={() => join.mutate()}>
          {t("meetings.join.submit")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
