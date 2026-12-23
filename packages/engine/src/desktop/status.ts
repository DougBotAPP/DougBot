import { APPS_WAYLAND_OPT_IN, DESKTOP_USE_PROTOCOL, MAC_DESKTOP_PROTOCOL } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import { getAgentCached } from "../agents";
import type { MachineCaller, MachineStatus } from "../machine-hub";
import { REMOVED_COMPUTER_MESSAGE } from "../machines";
import { ownSignInServes } from "../plan-access";
import { toolMachineId } from "../right-hand-seats";

/** Why the agent can't use its desktop, as a code (for the app) and a sentence (for the agent). */
export type DesktopUseUnavailable =
  | "no_machine"
  | "machine_removed"
  | "outdated"
  | "switched_off"
  | "commands_off"
  | "not_ready"
  | "not_reported";

export type AgentDesktopUseStatus =
  | {
      available: true;
      machineId: string;
      machineName: string;
      online: boolean;
      kind: MachineStatus["kind"];
      os: MachineStatus["os"];
      protocol: number;
    }
  | {
      available: false;
      code: DesktopUseUnavailable;
      machineId: string | null;
      machineName: string | null;
      /** The runner's own reason ("Install what desktop use needs: …"). */
      detail: string | null;
      /** The computer's OS when known (`windows`, `darwin`, `linux`). */
      os?: string | null;
      /** The runner's reason code (`desktop_use_linux`, `desktop_use_install`…), when reported. */
      reasonCode?: string | null;
      /** Whether the runner reports native local apps (`hello.apps.available`). */
      appsAvailable?: boolean | null;
      /** Why native local apps aren't available on the runner, when reported. */
      appsReason?: string | null;
    };

export const appsOptedIn = (status: MachineStatus) =>
  status.executors.apps?.available === true &&
  (status.executors.apps.code === "apps_opted_in" ||
    (status.os === "linux" && status.executors.apps.code === APPS_WAYLAND_OPT_IN));

export const isPersonalMac = (machine: { os: string; kind?: string }) =>
  machine.os === "darwin" && (machine.kind === "connected" || machine.kind === "host");

/**
 * Whether `machineId` can serve desktop use right now:
 * - Linux (ADR 0062 §3): protocol >= 21, `desktop` and `commands` switches on, `desktopUse.available`.
 * - Connected macOS (docs/adr/doug-0100-vps-to-mac-direct-bridge.md, ADR 0031 §7): protocol >= 76,
 *   `desktop` switch on, `desktopUse.available` (native Accessibility/CGEvent, no Xvnc/XFCE or `commands` switch).
 * - Windows: visual desktop control (`desktopUse`) is not supported; platform unavailability is reported before
 *   checking switches so callers never see a misleading "desktop is turned off" message.
 */
export async function machineDesktopUseStatus(
  hub: Pick<MachineCaller, "status"> | undefined,
  orgId: string,
  machineId: string | null,
  ownerUserId?: string,
): Promise<AgentDesktopUseStatus> {
  const none = (
    code: DesktopUseUnavailable,
    id: string | null = null,
    name: string | null = null,
    extra: Partial<Extract<AgentDesktopUseStatus, { available: false }>> = {},
  ) => ({
    available: false as const,
    code,
    machineId: id,
    machineName: name,
    detail: null,
    ...extra,
  });
  if (!machineId || !hub) return none("no_machine");
  const status = await hub.status(machineId);
  if (!status || status.id !== machineId || status.orgId !== orgId) return none("machine_removed", machineId);
  if (
    ownerUserId &&
    status.pairedByUserId !== undefined &&
    !ownSignInServes({ pairedByUserId: status.pairedByUserId }, ownerUserId)
  )
    return none("not_ready", machineId);
  const mac = status.os === "darwin";
  if (
    mac &&
    (!isPersonalMac(status) ||
      status.mode === "system" ||
      status.executors.mode === "system" ||
      status.pairedByUserId === null ||
      status.paused ||
      !status.online ||
      (status.kind === "host" && status.executors.desktopUse?.code !== "personal_desktop_opted_in"))
  )
    return none("not_ready", machineId, status.name);
  const info = status.executors.desktopUse;
  const apps = status.executors.apps;
  const extra = {
    os: status.os,
    reasonCode: info?.code ?? null,
    appsAvailable: apps ? apps.available : null,
    appsReason: apps?.reason ?? null,
  };
  const isConnectedMac = mac;
  const minProtocol = isConnectedMac ? MAC_DESKTOP_PROTOCOL : DESKTOP_USE_PROTOCOL;
  if (status.protocol < minProtocol) return none("outdated", machineId, status.name, extra);
  // Platform-unsupported desktop use (e.g. Windows reporting `desktopUse.available=false` / `desktop_use_linux`)
  // must be reported directly instead of telling people a switch is turned off.
  if (
    (info && !info.available && (status.os === "windows" || info.code === "desktop_use_linux")) ||
    (status.os === "windows" && !info)
  ) {
    return none("not_ready", machineId, status.name, {
      ...extra,
      detail: info?.reason?.slice(0, 500) ?? "Visual desktop screen control is not available on Windows computers",
    });
  }
  if (!status.access?.tools.desktop) return none("switched_off", machineId, status.name, extra);
  if (!isConnectedMac && !status.access.tools.commands) return none("commands_off", machineId, status.name, extra);
  if (!info) return none("not_reported", machineId, status.name, extra);
  if (!info.available) {
    return none("not_ready", machineId, status.name, {
      ...extra,
      detail: info.reason?.slice(0, 500) ?? null,
    });
  }
  return {
    available: true,
    machineId,
    machineName: status.name,
    online: status.online,
    kind: status.kind,
    os: status.os,
    protocol: status.protocol,
  };
}

/**
 * Whether the agent may use its desktop on its own computer (ADR 0062 §3).
 */
export async function agentDesktopUseStatus(
  db: Database,
  hub: Pick<MachineCaller, "status"> | undefined,
  orgId: string,
  agentId: string,
): Promise<AgentDesktopUseStatus> {
  const agent = await getAgentCached(db, orgId, agentId);
  const machineId = await toolMachineId(db, agent);
  return machineDesktopUseStatus(hub, orgId, machineId);
}

/** One sentence (or actionable breakdown) for the agent (tool errors) about a desktop it can't use. */
export function desktopUseUnavailableText(
  s: Extract<AgentDesktopUseStatus, { available: false }>,
  options: { personAppsEnabled?: boolean } = {},
) {
  const on = s.machineName ? `the computer ${s.machineName}` : "your computer";
  switch (s.code) {
    case "no_machine":
      return "Your desktop only runs on a connected computer, and you don't use one. Ask your owner or an admin to choose one for you.";
    case "machine_removed":
      return REMOVED_COMPUTER_MESSAGE;
    case "outdated":
      return `The runner on ${on} is too old for using your desktop. Tell the person: its owner should update it.`;
    case "switched_off":
      return `The desktop is turned off on ${on}. Whoever connected it can turn it on from DougBot; tell the people.`;
    case "commands_off":
      return `Commands are turned off on ${on}, and using your desktop runs them. Whoever connected it can turn them on from DougBot; tell the people.`;
    case "not_ready": {
      if (s.os === "windows" || s.reasonCode === "desktop_use_linux") {
        const system = s.os === "windows" ? "Windows" : s.os === "darwin" ? "macOS" : "this computer";
        const parts = [
          `Visual desktop control (desktop_read / desktop_do) is not available on ${on} (${system} does not serve agent visual desktops — this is a platform limitation, not a disabled toggle).`,
        ];
        if (s.appsAvailable === true) {
          if (options.personAppsEnabled === true) {
            parts.push(
              `For native local apps on ${on}, use apps_list / apps_read / apps_act${s.machineName ? ` with computer: "${s.machineName}"` : ""}.`,
            );
          } else if (options.personAppsEnabled === false) {
            parts.push(
              `Native local app access (apps_*) is supported by ${on}, but disabled on this server (PERSON_APPS_ENABLED is off). Tell the person: the server administrator needs to set PERSON_APPS_ENABLED=true and restart the server to enable local app control.`,
            );
          } else {
            parts.push(
              `Native local apps on ${on} use apps_list / apps_read / apps_act when PERSON_APPS_ENABLED=true is enabled on the server.`,
            );
          }
        } else if (s.appsAvailable === false) {
          parts.push(
            `Native local app access is also unavailable on ${on}${s.appsReason ? ` (${s.appsReason})` : ""}.`,
          );
        }
        parts.push(
          "For the person's personal browser tab, use person_browser_* (which requires the DougBot Chrome extension side panel open beside their tab, not desktop_read or the agent's separate browser).",
        );
        return parts.join(" ");
      }
      return `Your desktop can't be used on ${on}${s.detail ? `: ${s.detail}` : ""}. Tell the person.`;
    }
    default:
      return `${on.charAt(0).toUpperCase()}${on.slice(1)} hasn't said whether it can serve your desktop yet; try again after it reconnects.`;
  }
}
