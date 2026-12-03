import { type PortalMadeAs, useAuthConfig, useMakePortalClient } from "@dougbot/client";
import { portalErrorText } from "@dougbot/client/lib/portal";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input } from "@dougbot/ui";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/**
 * "New client" and "New project" (docs/adr/doug-0111-project-management-name.md): a name, and its board opens. Where
 * the portal is an outside one, the client's own access is made there, and the dialog says so.
 */
export function NewBoardDialog({
  as,
  onClose,
  onMade,
}: {
  as: PortalMadeAs;
  onClose: () => void;
  onMade: (client: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const make = useMakePortalClient(org.id);
  const embedded = useAuthConfig().data?.approvalPortalEmbedded === true;
  const field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const close = () => {
    if (!make.isPending) onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      title={t(`portal.newBoard.${as}`)}
      description={t(
        as === "project"
          ? "portal.newBoard.projectText"
          : embedded
            ? "portal.newBoard.clientText"
            : "portal.newBoard.clientTextOutside",
      )}
      closeLabel={t("common.close")}
      width={440}
      initialFocus={field}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          make.mutate(
            { name: name.trim(), as },
            {
              onSuccess: (made) => onMade(made.client),
              onError: (error) => toast.show(portalErrorText(t, error, i18n.language), "error"),
            },
          );
        }}
      >
        <DialogBody>
          <Field label={t("portal.clientEdit.name")}>
            <Input ref={field} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </Field>
        </DialogBody>
        <DialogFooter>
          <Button disabled={make.isPending} onClick={close}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={make.isPending} disabled={!name.trim()}>
            {t("portal.newBoard.make")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
