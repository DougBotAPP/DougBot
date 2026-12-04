import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogFooter, Field, Input } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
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
  const [error, setError] = useState<string | null>(null);

  const join = useMutation({
    mutationFn: () =>
      api.meetings!.join(org.id, {
        meetingUrl: url.trim(),
        title: title.trim() || undefined,
        channelId,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["meetings", org.id] });
      onClose();
    },
    onError: (e) => setError(errorText(t, e)),
  });

  const ready = /^https:\/\/(meet\.google\.com|teams\.live\.com|teams\.microsoft\.com)\//i.test(url.trim());

  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
      title="Entrar em reunião externa"
      description="O DougBot Notes entra visível (somente escuta), anuncia no chat da chamada com `notes stop` antes de transcrever e entrega a ata + transcrição completa no Drive ao final."
      closeLabel={t("common.close")}
      width={480}
    >
      <div style={{ display: "grid", gap: 12 }}>
        <Field label="Link da reunião (Google Meet ou Microsoft Teams)">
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
        <Field label="Título da reunião (opcional)">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Ex.: Sync de Produto" />
        </Field>
        {error && <small style={{ color: "var(--db-perigo, #e5534b)" }}>{error}</small>}
      </div>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!ready} loading={join.isPending} onClick={() => join.mutate()}>
          Entrar na reunião
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
