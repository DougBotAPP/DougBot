import type { AccountMachine, MachineLink } from "@dougbot/client";
import { useAccountMachines, useLinkMachine, useMachineLinks } from "@dougbot/client";
import { otherComputers } from "@dougbot/client/lib/devices";
import { errorText } from "@dougbot/client/lib/errors";
import { computerKind } from "@dougbot/client/lib/machines";
import { can } from "@dougbot/client/lib/permissions";
import { Button, ComputerPortrait, GroupHeading, List } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/**
 * Settings › Devices: the person's own computers in their other workspaces, each brought here or taken out in one
 * press. Hidden when they have none. Kept in its own module so conversation chunks don't pull Settings-only device UI.
 */
export function AccountComputersCardBody({ onUse }: { onUse: (machine: AccountMachine) => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const mine = useAccountMachines(org.id);
  const links = useMachineLinks(org.id);
  const others = otherComputers(mine.data ?? [], org.id);
  const otherIds = new Set(others.map((m) => m.id));
  // Someone else's computer brought here: shown, taken out only by them or an administrator.
  const theirs = (links.data ?? []).filter((l) => !otherIds.has(l.machineId));
  if (others.length === 0 && theirs.length === 0) return null;
  return (
    <section className="account-computers" aria-labelledby="account-computers-title">
      <GroupHeading level={3} id="account-computers-title" title={t("crossMachine.linksTitle")} />
      <p className="account-computers__hint">{t("crossMachine.linksHint")}</p>
      <List className="dv-list" role="list" aria-labelledby="account-computers-title">
        {others.map((m) => (
          <AccountComputerRow key={m.id} machine={m} onUse={onUse} />
        ))}
        {theirs.map((l) => (
          <LinkedComputerRow key={l.id} link={l} />
        ))}
      </List>
    </section>
  );
}

function AccountComputerRow({
  machine: m,
  onUse,
}: {
  machine: AccountMachine;
  onUse: (machine: AccountMachine) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const change = useLinkMachine(org.id);
  const linked = m.state === "linked";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a grid row of the kit's list (a div), named for screen readers
    <div className="ac-list__row dv-row dv-row--ask" role="listitem">
      <span className="dv-pic">
        <ComputerPortrait kind={computerKind(m.os)} state={m.online ? "online" : "offline"} />
      </span>
      <span className="dv-row__main">
        <b className="dv-row__name ac-captop">{m.name}</b>
        <span className="dv-row__kind">
          {t("crossMachine.linksFrom", { workspace: m.orgName })} ·{" "}
          {t(m.online ? "crossMachine.online" : "crossMachine.offline")}
        </span>
      </span>
      <span className="dv-row__acts ac-acts">
        <Button
          size="sm"
          variant="ghost"
          loading={change.isPending}
          disabled={change.isPending}
          onClick={() =>
            change.mutate(
              { machineId: m.id, link: !linked },
              { onError: (err) => toast.show(errorText(t, err) || t("crossMachine.linksFailed"), "error") },
            )
          }
        >
          {t(linked ? "crossMachine.linksRemove" : "crossMachine.linksBring")}
        </Button>
        {can(org, "pair_computers") && (
          <Button size="sm" onClick={() => onUse(m)}>
            {t("crossMachine.use")}
          </Button>
        )}
      </span>
    </div>
  );
}

function LinkedComputerRow({ link: l }: { link: MachineLink }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const change = useLinkMachine(org.id);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a grid row of the kit's list (a div), named for screen readers
    <div className="ac-list__row dv-row dv-row--ask" role="listitem">
      <span className="dv-pic">
        <ComputerPortrait kind={computerKind(l.os)} state={l.online ? "online" : "offline"} />
      </span>
      <span className="dv-row__main">
        <b className="dv-row__name ac-captop">{l.name}</b>
        <span className="dv-row__kind">
          {t("crossMachine.linksFrom", { workspace: l.sourceOrgName })} ·{" "}
          {t(l.online ? "crossMachine.online" : "crossMachine.offline")}
        </span>
      </span>
      <span className="dv-row__acts ac-acts">
        {l.canRemove && (
          <Button
            size="sm"
            loading={change.isPending}
            disabled={change.isPending}
            onClick={() =>
              change.mutate(
                { machineId: l.machineId, link: false },
                { onError: (err) => toast.show(errorText(t, err) || t("crossMachine.linksFailed"), "error") },
              )
            }
          >
            {t("crossMachine.linksRemove")}
          </Button>
        )}
      </span>
    </div>
  );
}
