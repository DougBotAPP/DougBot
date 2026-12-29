import type { AppNotification } from "@dougbot/client";
import { type DeviceNotice, deviceNoticeOf } from "@dougbot/client/lib/devices";
import { firstName } from "@dougbot/client/lib/format";
import { toolWords } from "@dougbot/client/lib/machines";
import { cx, ProviderLogo } from "@dougbot/ui";
import { Trans, useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import type { Dir } from "@/components/NotificationParts";
import { useOrg } from "@/components/org-context";
import { TYPED_VALUES } from "@/i18n";
import { osMark } from "./device-meta";

/** The agent and the person it works for, as a notice names them: "Lia (for Rui)", or the agent alone. */
function whoFor(dir: Dir, d: DeviceNotice, t: (key: string, o?: Record<string, unknown>) => string) {
  const agent = d.agentId ? (dir.anyAgent(d.agentId)?.name ?? t("channel.unknownAgent")) : "";
  const person = (d.userId ? dir.memberById.get(d.userId)?.name : undefined) ?? d.forName;
  return person && agent ? t("devices.notice.agentFor", { agent, person: firstName(person) }) : agent;
}

/** A device notice's line: who wants what of which device. */
export function DeviceHeadline({ n, dir }: { n: AppNotification; dir: Dir }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const d = deviceNoticeOf(n);
  if (!d) return null;
  const tt = t as unknown as (key: string, o?: Record<string, unknown>) => string;
  const values =
    d.kind === "device.join_request"
      ? { name: d.join?.name ?? d.device, org: org.name }
      : d.kind === "device.folder_request"
        ? { who: whoFor(dir, d, tt), path: d.path ?? "", deviceName: d.device }
        : d.kind === "device.tool_request" || d.kind === "device.cli_request"
          ? {
              who: (d.askerId ? dir.memberById.get(d.askerId)?.name : undefined) ?? t("channel.unknownPerson"),
              tool: d.tool ? toolWords(t, d.tool) : "",
              deviceName: d.device,
            }
          : { who: whoFor(dir, d, tt), deviceName: d.device };
  const key = {
    "device.join_request": "devices.notice.join",
    "device.in_use": "devices.notice.inUse",
    "device.access_request": "devices.notice.access",
    "device.waiting": "devices.notice.waiting",
    "device.tool_request": "devices.notice.toolRequest",
    "device.cli_request": "devices.notice.cliRequest",
    "device.folder_request": "devices.notice.folderRequest",
    "device.internet_shared": "devices.notice.internetShared",
  }[d.kind];
  return <Trans t={t} i18nKey={key as never} values={values} components={{ b: <b /> }} {...TYPED_VALUES} />;
}

/** The face of a device notice: the agent that uses or asks for the device, else the joining computer's system. */
export function DeviceFace({ n, className }: { n: AppNotification; className?: string }) {
  const d = deviceNoticeOf(n);
  if (!d) return null;
  if (d.agentId) return <AgentAvatar agentId={d.agentId} name="" size="md" className={className} />;
  return (
    <span className={cx("nt-sys", className)} aria-hidden="true">
      <ProviderLogo id={osMark(d.join?.os ?? "")} size="xs" />
    </span>
  );
}
