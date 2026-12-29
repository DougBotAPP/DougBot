import { computerName } from "@dougbot/client/lib/computer";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import * as Device from "expo-device";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { useMeId } from "../shared/hooks";
import { phoneHosts, thisPhoneOn } from "./logic";
import { useDevices } from "./queries";

/** Both phone guides follow an explicit choice, then a computer seeing this phone, then a sole eligible host. */
export function usePhoneSetup(machineId: string | undefined, platform: "ios" | "android") {
  const { t } = useTranslation();
  const { org } = useOrg();
  const me = useMeId();
  const list = useDevices(4000);
  const [picked, setPicked] = useState(machineId ?? null);
  const devices = list.data?.devices;
  const { hosts, host, phone } = useMemo(() => {
    const model = Device.modelName;
    const hosts = phoneHosts(devices ?? [], me, platform);
    const host =
      devices?.find((d) => d.id === picked) ??
      devices?.find((d) => thisPhoneOn(d.phones, platform, model)) ??
      (hosts.length === 1 ? hosts[0] : undefined);
    return { hosts, host, phone: host ? thisPhoneOn(host.phones, platform, model) : null };
  }, [devices, me, picked, platform]);
  const hostName = host
    ? computerName(t, org?.name ?? "", { kind: host.machineKind, name: host.name }, isPersonal(org))
    : "";
  return { list, hosts, host, phone, hostName, setPicked };
}
