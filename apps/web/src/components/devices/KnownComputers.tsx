import { type AccountMachine, useAccountMachines } from "@dougbot/client";
import { otherComputers } from "@dougbot/client/lib/devices";
import { computerKind } from "@dougbot/client/lib/machines";
import { can } from "@dougbot/client/lib/permissions";
import { ComputerPortrait, GroupHeading, Icon } from "@dougbot/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

export function KnownComputers({
  onPick,
  first = false,
}: {
  onPick: (machine: AccountMachine) => void;
  first?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const allowed = can(org, "pair_computers");
  const { data } = useAccountMachines(org.id, allowed);
  const [all, setAll] = useState(false);
  const heading = useId();
  if (!allowed || !data) return null;
  if (first && data.some((machine) => machine.state === "native")) return null;
  const other = otherComputers(data, org.id);
  if (!other.length) return null;
  const shown = first && !all ? other.slice(0, 1) : other;
  return (
    <section className="dv-known" aria-labelledby={heading}>
      <GroupHeading level={3} id={heading} title={t("crossMachine.suggest")} />
      <div className="dv-options">
        {shown.map((machine) => (
          <button key={machine.id} type="button" className="dv-option" onClick={() => onPick(machine)}>
            <ComputerPortrait kind={computerKind(machine.os)} state={machine.online ? "online" : "offline"} />
            <span className="dv-option__text">
              <span className="dv-option__title">{machine.name}</span>
              <span className="dv-option__line">
                {t("crossMachine.linksFrom", { workspace: machine.orgName })} ·{" "}
                {t(machine.online ? "crossMachine.online" : "crossMachine.offline")}
              </span>
            </span>
            <Icon name="chevronRight" size={16} className="dv-option__arrow" />
          </button>
        ))}
      </div>
      {first && other.length > 1 && (
        <button type="button" className="ac-link" aria-expanded={all} onClick={() => setAll(!all)}>
          {t(all ? "crossMachine.less" : "crossMachine.more", { count: other.length })}
        </button>
      )}
    </section>
  );
}
