import type { MeetingFollowUpDraft } from "@dougbot/client";
import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogFooter, Field, Input, Segmented, Textarea } from "@dougbot/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

type Channel = "email" | "whatsapp";

/**
 * "Gerar follow-up" (docs/adr/doug-0127-meetings-hub.md, phase 2): a draft from the minutes, for an email or a WhatsApp
 * message, edited here and copied. Nothing is sent from this dialog.
 */
export function FollowUpDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const toast = useToast();
  const [channel, setChannel] = useState<Channel>("email");
  const [recipient, setRecipient] = useState("");
  const [draft, setDraft] = useState<MeetingFollowUpDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  const make = useMutation({
    mutationFn: () =>
      api.meetings!.followUp!(org.id, sessionId, { channel, recipientHint: recipient.trim() || undefined }),
    onSuccess: (next) => {
      setError(null);
      setDraft(next);
    },
    onError: (e) => setError(errorText(t, e)),
  });

  const copy = async () => {
    if (!draft) return;
    const text = draft.subject ? `${draft.subject}\n\n${draft.body}` : draft.body;
    try {
      await navigator.clipboard.writeText(text);
      toast.show(channel === "email" ? "E-mail copiado" : "Mensagem copiada");
    } catch {
      toast.show("Não deu para copiar", "error");
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Gerar follow-up"
      description="Um rascunho a partir do resumo, para revisar e copiar."
      closeLabel={t("common.close")}
      width={560}
    >
      <div className="mh-form">
        <div className="mh-form__row">
          <Field label="Canal" group>
            <Segmented
              label="Canal"
              value={channel}
              onValueChange={(v) => {
                setChannel(v);
                setDraft(null);
              }}
              options={[
                { value: "email", label: "E-mail" },
                { value: "whatsapp", label: "WhatsApp" },
              ]}
            />
          </Field>
          <Field label="Para (opcional)">
            <Input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="Ex.: Ana" />
          </Field>
        </div>
        {draft && (
          <>
            {draft.subject !== null && (
              <Field label="Assunto">
                <Input value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} />
              </Field>
            )}
            <Field label="Mensagem">
              <Textarea value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} rows={12} />
            </Field>
          </>
        )}
        {error && (
          <p className="mh-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.close")}</Button>
        {draft ? (
          <>
            <Button icon="refresh" loading={make.isPending} onClick={() => make.mutate()}>
              Gerar de novo
            </Button>
            <Button variant="primary" icon="copy" onClick={copy}>
              Copiar
            </Button>
          </>
        ) : (
          <Button variant="primary" loading={make.isPending} onClick={() => make.mutate()}>
            Gerar rascunho
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
