import type { Message } from "@dougbot/client";
import {
  type Initiative,
  type InitiativeAction,
  useInitiativeAction,
  useProactivity,
} from "@dougbot/client/lib/proactivity";
import {
  canResume,
  currentInitiative,
  initiativeStatus,
  tomorrowMorning,
  validSnooze,
} from "@dougbot/client/lib/proactivity-view";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Menu, MenuItem } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { localInputValue } from "@/meetings/hub-format";
import "./initiative-actions.css";

export function MessageInitiativeView({ orgId, message }: { orgId: string; message: Message }) {
  const { data } = useProactivity(orgId);
  const item = data && currentInitiative(data.items, message);
  return item ? <InitiativeActionsView orgId={orgId} item={item} inChat /> : null;
}

export function InitiativeActionsView({
  orgId,
  item,
  inChat = false,
}: {
  orgId: string;
  item: Initiative;
  inChat?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const mutation = useInitiativeAction(orgId);
  const [when, setWhen] = useState<string | null>(null);
  const send = (action: InitiativeAction["action"], at?: Date) => {
    if (mutation.isPending || (at && !validSnooze(at))) return;
    mutation.mutate(
      { id: item.id, action, ...(at ? { until: at.toISOString() } : {}) },
      {
        onSuccess: () => {
          setWhen(null);
          toast.show(t("common.saved"));
        },
      },
    );
  };
  const resume = canResume(item);
  const ready = when && validSnooze(new Date(when));
  return (
    <>
      {inChat && resume && <div className="muted">{initiativeStatus(t, i18n.language, item)}</div>}
      <div className="ac-acts initiative-actions">
        <Button size="sm" disabled={mutation.isPending} onClick={() => send("resolve")}>
          {t("proactivity.resolve")}
        </Button>
        <Menu
          trigger={
            <Button size="sm" disabled={mutation.isPending}>
              {t("proactivity.snooze")}
            </Button>
          }
        >
          <MenuItem onSelect={() => send("snooze", tomorrowMorning())}>{t("proactivity.tomorrow")}</MenuItem>
          <MenuItem onSelect={() => setWhen(localInputValue(tomorrowMorning()))}>{t("proactivity.custom")}</MenuItem>
        </Menu>
        <Button size="sm" variant="ghost" disabled={mutation.isPending} onClick={() => send("dismiss")}>
          {t("blocks.app.dismiss")}
        </Button>
        <Menu
          trigger={
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="more"
              aria-label={t("issues.moreOptions")}
              disabled={mutation.isPending}
            />
          }
        >
          <MenuItem onSelect={() => send(resume ? "resume" : "pause")}>
            {t(resume ? "routines.resume" : "routines.pause")}
          </MenuItem>
          <MenuItem onSelect={() => send("accept")}>{t("proactivity.accept")}</MenuItem>
        </Menu>
      </div>
      {when !== null && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setWhen(null);
          }}
          title={t("proactivity.snooze")}
          closeLabel={t("common.close")}
        >
          <DialogBody>
            <Field label={t("proactivity.custom")} error={when && !ready ? t("proactivity.future") : undefined}>
              <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setWhen(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!ready || mutation.isPending}
              onClick={() => send("snooze", new Date(when))}
            >
              {t("proactivity.snooze")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
