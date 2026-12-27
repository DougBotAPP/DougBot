import type { DeviceJoinRequest } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Locked } from "@dougbot/ui";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import type { JoinRequestFormProps } from "./JoinRequestForm";

const LazyJoinRequestForm = lazy(() => import("./JoinRequestForm").then((m) => ({ default: m.JoinRequestForm })));

interface RenameDeviceDialogProps {
  name: string;
  open: boolean;
  onClose: () => void;
  onSave: (name: string) => Promise<unknown>;
  saving: boolean;
}

/** Rename a computer or a phone: one field, saved on Save. */
export function RenameDeviceDialog(props: RenameDeviceDialogProps) {
  if (!props.open) return null;
  return <RenameDeviceDialogOpen {...props} />;
}

function RenameDeviceDialogOpen({ name, open, onClose, onSave, saving }: RenameDeviceDialogProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setValue(name);
    setError(null);
  }, [name]);
  const clean = value.trim();
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("devices.renameTitle")}
      closeLabel={t("common.close")}
      width={440}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!clean) return;
          onSave(clean).then(onClose, (err) => setError(errorText(t, err)));
        }}
      >
        <Locked when={saving}>
          <DialogBody>
            <Field label={t("devices.name")} id="device-rename" error={error ?? undefined}>
              <Input value={value} maxLength={80} onChange={(e) => setValue(e.target.value)} />
            </Field>
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!clean || saving} loading={saving}>
            {t("common.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

interface RemoveDeviceDialogProps {
  name: string;
  phone: boolean;
  /** An iPhone used over Wi-Fi: it stops being used over Wi-Fi, and comes back only if picked again. */
  wifi?: boolean;
  /** This server's own computer: it stops being used in this workspace, and can be used again. */
  host?: boolean;
  open: boolean;
  onClose: () => void;
  onRemove: () => void;
  removing: boolean;
}

/** Remove a computer, or forget a phone, after one confirmation. */
export function RemoveDeviceDialog(props: RemoveDeviceDialogProps) {
  if (!props.open) return null;
  return <RemoveDeviceDialogOpen {...props} />;
}

function RemoveDeviceDialogOpen({
  name,
  phone,
  wifi = false,
  host = false,
  open,
  onClose,
  onRemove,
  removing,
}: RemoveDeviceDialogProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={
        host
          ? t("machines.host.stopTitle")
          : wifi
            ? t("devices.iphone.wifi.stopTitle", { name })
            : t(phone ? "devices.forgetTitle" : "devices.removeTitle", { name })
      }
      description={
        host
          ? t("machines.host.stopText")
          : wifi
            ? t("devices.iphone.wifi.stopText")
            : t(phone ? "devices.forgetText" : "devices.removeText")
      }
      closeLabel={t("common.close")}
      width={460}
    >
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="danger" loading={removing} disabled={removing} onClick={onRemove}>
          {host
            ? t("machines.host.stop")
            : wifi
              ? t("devices.iphone.wifi.stop")
              : t(phone ? "devices.forget" : "devices.remove")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * A computer that ran a connect link, asking to join: lazy facade over `JoinRequestForm.tsx` so `WhoCanUse` stays off
 * `chat` and `notifications` until a join request is actually opened.
 */
export function JoinRequestForm(props: JoinRequestFormProps) {
  return (
    <Suspense fallback={null}>
      <LazyJoinRequestForm {...props} />
    </Suspense>
  );
}

/** Let it join, from the Devices list or a notification: the request's form in its own dialog. */
export function JoinRequestDialog({ request, onClose }: { request: DeviceJoinRequest | null; onClose: () => void }) {
  if (!request) return null;
  return <JoinRequestDialogOpen request={request} onClose={onClose} />;
}

function JoinRequestDialogOpen({ request, onClose }: { request: DeviceJoinRequest; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("devices.request.title", { name: request.name, org: org.name })}
      closeLabel={t("common.close")}
      width={520}
    >
      <Suspense fallback={null}>
        <LazyJoinRequestForm
          request={request}
          kind="computer"
          onJoined={(_id, name) => {
            toast.show(t("devices.request.joined", { name }));
            onClose();
          }}
          onDenied={onClose}
        />
      </Suspense>
    </Dialog>
  );
}
