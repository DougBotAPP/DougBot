import { type AccountMachine, type OrgSummary, useAccountMachines, useLinkMachine } from "@dougbot/client";
import { otherComputers } from "@dougbot/client/lib/devices";
import { errorText } from "@dougbot/client/lib/errors";
import { can } from "@dougbot/client/lib/permissions";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { chooseAction, Gap } from "../settings/parts";

/**
 * The person's own computers connected in their other workspaces, each brought here (or taken out) in one tap, as the
 * web's Settings › Devices (docs/adr/doug-0160-cross-machine-agent-channels.md §3). Nothing shows while there are
 * none: most people have one workspace.
 */
export function AccountComputers({ org, first = false }: { org: OrgSummary; first?: boolean }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [selected, setSelected] = useState<string>();
  const [all, setAll] = useState(false);
  const pairs = can(org, "pair_computers");
  const list = useAccountMachines(org.id, !first || pairs).data ?? [];
  const link = useLinkMachine(org.id);
  const native = list.find((machine) => machine.state === "native");
  if (first && !pairs) return null;
  if (first && native) return <GroupedFooter>{t("devices.computer.connected", { name: native.name })}</GroupedFooter>;
  const other = otherComputers(list, org.id);
  const shown = first && !all ? other.slice(0, 1) : other;
  const waiting = shown.find((machine) => machine.id === selected);
  if (shown.length === 0) return null;
  const change = (machineId: string, on: boolean) =>
    link.mutate({ machineId, link: on }, { onError: (err) => toast({ title: errorText(t, err), icon: "x" }) });
  const pick = (machine: AccountMachine) => {
    if (first) {
      setSelected(selected === machine.id ? undefined : machine.id);
      return;
    }
    const linked = machine.state === "linked";
    const monitor = {
      label: t(linked ? "crossMachine.linksRemove" : "crossMachine.linksBring"),
      onPress: () => change(machine.id, !linked),
    };
    const connect = {
      label: t("crossMachine.use"),
      onPress: () => router.push({ pathname: "/settings/devices/connect", params: { kind: "app" } }),
    };
    chooseAction(machine.name, pairs ? [connect, monitor] : [monitor], t("common.cancel"));
  };
  return (
    <>
      {!first && <Gap />}
      <GroupedHeader>{t(first ? "crossMachine.suggest" : "crossMachine.linksTitle")}</GroupedHeader>
      <GroupedList>
        {shown.map((machine) => (
          <GroupedRow
            key={machine.id}
            icon="laptop"
            label={machine.name}
            labelLines={2}
            sub={`${t("crossMachine.linksFrom", { workspace: machine.orgName })} · ${t(
              machine.online ? "crossMachine.online" : "crossMachine.offline",
            )}`}
            subLines={2}
            checked={!first && machine.state === "linked"}
            chevron
            disabled={link.isPending}
            onPress={() => pick(machine)}
          />
        ))}
        {first && other.length > 1 && (
          <GroupedRow
            label={t(all ? "crossMachine.less" : "crossMachine.more", { count: other.length })}
            onPress={() => setAll(!all)}
          />
        )}
      </GroupedList>
      {waiting && <AwaitComputer org={org} machine={waiting} />}
      {!first && <GroupedFooter>{t("crossMachine.linksHint")}</GroupedFooter>}
    </>
  );
}

function AwaitComputer({ org, machine }: { org: OrgSummary; machine: AccountMachine }) {
  const { t } = useTranslation();
  useAccountMachines(org.id, true, 5000);
  return (
    <GroupedFooter>
      {t("crossMachine.open", { name: machine.name, org: org.name })} {t("devices.computer.waiting")}
    </GroupedFooter>
  );
}
