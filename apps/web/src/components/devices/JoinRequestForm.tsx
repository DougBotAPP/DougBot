import type { DeviceAudience, DeviceJoinRequest } from "@dougbot/client";
import { defaultLinkAudience, joinFacts, lendsInternet } from "@dougbot/client/lib/devices";
import { errorText } from "@dougbot/client/lib/errors";
import { computerKind } from "@dougbot/client/lib/machines";
import { Button, ComputerPortrait, DialogBody, DialogFooter, Field, Icon, Input, Locked } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { useApproveRequest, useDenyRequest, useDevices } from "./queries";
import { WhoPicker, WhoSelect } from "./WhoCanUse";

export interface JoinRequestFormProps {
  request: DeviceJoinRequest;
  /** What the link was made for: a server is everyone's by default, a person's computer theirs. */
  kind: "server" | "computer";
  onJoined: (machineId: string, name: string) => void;
  onDenied: () => void;
  footer?: boolean;
}

/**
 * A computer that ran a connect link, asking to join: its name, system, address and rough place, then a name and who
 * can use it, and Let it join or Deny. In the dialog that made the link and from the Devices list.
 */
export function JoinRequestForm({ request, kind, onJoined, onDenied, footer = true }: JoinRequestFormProps) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const approve = useApproveRequest(org.id);
  const deny = useDenyRequest(org.id);
  // Where computers lend their internet, this one will too (ADR 0237).
  const lends = lendsInternet(useDevices(org.id).data);
  const [name, setName] = useState(request.name);
  const [audience, setAudience] = useState<DeviceAudience>(() => defaultLinkAudience(kind));
  const busy = approve.isPending || deny.isPending;
  const clean = name.trim();
  const join = () =>
    approve.mutate(
      { id: request.id, name: clean || request.name, audience },
      {
        onSuccess: ({ machineId }) => onJoined(machineId, clean || request.name),
        onError: (err) => toast.show(errorText(t, err), "error"),
      },
    );
  const refuse = () =>
    deny.mutate(request.id, {
      onSuccess: () => {
        toast.show(t("devices.request.denied", { name: request.name }));
        onDenied();
      },
      onError: (err) => toast.show(errorText(t, err), "error"),
    });
  return (
    <>
      <Locked when={busy}>
        <DialogBody>
          <div className="ac-faceline dv-join">
            <ComputerPortrait kind={computerKind(request.os)} state="online" />
            <span className="dv-connected__text">
              <span className="dv-connected__name ac-captop">{request.name}</span>
              <span className="dv-connected__facts">{joinFacts(t, request)}</span>
            </span>
          </div>
          <Field label={t("devices.name")} id={`join-${request.id}-name`} example={t("devices.nameHelp")}>
            <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field
            label={t("devices.who.title")}
            id={`join-${request.id}-who`}
            example={t(kind === "server" ? "devices.who.serverHelp" : "devices.who.computerHelp")}
          >
            <WhoSelect value={audience} onChange={setAudience} />
          </Field>
          <WhoPicker value={audience} onChange={setAudience} ownerUserId={me.user.id} idPrefix={`join-${request.id}`} />
          {lends && (
            <p className="setup-line ac-iconline small muted">
              <Icon name="globe" size={14} />
              <span>{t("devices.shareInternetJoin")}</span>
            </p>
          )}
        </DialogBody>
      </Locked>
      {footer && (
        <DialogFooter>
          <Button onClick={refuse} loading={deny.isPending} disabled={busy}>
            {t("devices.request.deny")}
          </Button>
          <Button variant="primary" onClick={join} loading={approve.isPending} disabled={busy}>
            {t("devices.request.letJoin")}
          </Button>
        </DialogFooter>
      )}
    </>
  );
}
