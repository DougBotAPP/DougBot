import type { PortalApprovalChannel, PortalCard } from "@dougbot/client";
import { useMovePortalCardStage } from "@dougbot/client";
import { PORTAL_APPROVAL_CHANNELS, portalErrorText } from "@dougbot/client/lib/portal";
import { Button, Dialog, DialogBody, DialogFooter, Field, Locked, Select, Textarea } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

const NOTE_MAX = 500;

/**
 * Records an external client approval received outside the approval portal (WhatsApp, email, in person, phone, other),
 * moving the card to Approved and saving the channel and optional note in its history.
 */
export function ExternalApprovalDialog({
  card,
  onClose,
  onSaved,
}: {
  card: Pick<PortalCard, "id" | "client" | "title"> | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  if (!card) return null;
  return <ExternalApprovalDialogShell card={card} onClose={onClose} onSaved={onSaved} />;
}

function ExternalApprovalDialogShell({
  card,
  onClose,
  onSaved,
}: {
  card: Pick<PortalCard, "id" | "client" | "title">;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("portal.externalApproval.title")}
      description={t("portal.externalApproval.text")}
      closeLabel={t("common.close")}
      width={440}
    >
      <ExternalApprovalForm key={card.id} card={card} onClose={onClose} onSaved={onSaved} />
    </Dialog>
  );
}

function ExternalApprovalForm({
  card,
  onClose,
  onSaved,
}: {
  card: Pick<PortalCard, "id" | "client" | "title">;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const move = useMovePortalCardStage(org.id, card.client);
  const [channel, setChannel] = useState<PortalApprovalChannel>("whatsapp");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    setError(null);
    move.mutate(
      {
        cardId: card.id,
        stage: "approved",
        approvalChannel: channel,
        note: note.trim() || null,
      },
      {
        onSuccess: () => {
          toast.show(t("portal.externalApproval.done", { title: card.title }));
          onSaved?.();
          onClose();
        },
        onError: (failure) => setError(portalErrorText(t, failure, i18n.language)),
      },
    );
  };

  return (
    <form
      className="portal-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Locked when={move.isPending}>
        <DialogBody>
          <Field label={t("portal.externalApproval.channel")}>
            <Select<PortalApprovalChannel>
              value={channel}
              onValueChange={setChannel}
              options={PORTAL_APPROVAL_CHANNELS.map((value) => ({
                value,
                label: t(`portal.externalApproval.channels.${value}`),
              }))}
            />
          </Field>
          <Field label={t("portal.externalApproval.note")}>
            <Textarea
              value={note}
              rows={3}
              maxLength={NOTE_MAX}
              placeholder={t("portal.externalApproval.notePlaceholder")}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
          {error && (
            <p className="ac-field__error" role="alert">
              {error}
            </p>
          )}
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button type="submit" variant="primary" icon="check" loading={move.isPending}>
          {t("portal.externalApproval.confirm")}
        </Button>
      </DialogFooter>
    </form>
  );
}
