import type { Machine, TabLinkStatus } from "../api/types";

const commandInReason = (reason: string | null | undefined): string | null =>
  reason ? (/`([^`]+)`/.exec(reason)?.[1] ?? null) : null;

/**
 * Capability breakdown for a connected computer's controls settings UI:
 * clearly distinguishes (a) native local app access (`apps`), (b) visual desktop screen control (`desktopUse`),
 * and (c) personal browser tab access via the Chrome extension side panel (`person_browser_*`),
 * separating computer permissions from server-side config (`PERSON_APPS_ENABLED`) and OS platform support.
 */

export type LocalAppsCapability =
  | { kind: "ready" }
  | { kind: "server_disabled" }
  | { kind: "unavailable"; code: string | null; reason: string | null }
  | { kind: "unknown" };

export type DesktopUseCapability =
  | { kind: "ready" }
  | { kind: "switched_off"; missing: ("desktop" | "commands")[] }
  | { kind: "platform_unsupported"; os: string }
  | { kind: "missing_requirements"; code: string | null; reason: string | null; command: string | null }
  | { kind: "unknown" };

export type PersonalBrowserCapability =
  | { kind: "connected"; allowed: boolean; mode: "approve" | "auto" | null }
  | { kind: "disconnected" }
  | { kind: "unknown" };

export interface MachineControlCapabilities {
  /** True when this is a paired personal computer targeted on demand while agents run on another main computer. */
  targetedOnDemand: boolean;
  localApps: LocalAppsCapability;
  desktopUse: DesktopUseCapability;
  personalBrowser: PersonalBrowserCapability;
  /** Whether the controls breakdown card should be rendered for this computer. */
  show: boolean;
}

export function localAppsCapability(m: Pick<Machine, "apps">): LocalAppsCapability {
  const apps = m.apps;
  if (!apps) return { kind: "unknown" };
  if (!apps.available) {
    return { kind: "unavailable", code: apps.code ?? null, reason: apps.reason ?? null };
  }
  if (apps.serverEnabled === false) return { kind: "server_disabled" };
  return { kind: "ready" };
}

export function desktopUseCapability(m: Pick<Machine, "os" | "kind" | "desktopUse" | "access">): DesktopUseCapability {
  const use = m.desktopUse;
  if (!use) {
    return m.os === "windows" ? { kind: "platform_unsupported", os: "windows" } : { kind: "unknown" };
  }
  if (!use.available) {
    if (m.os !== "linux" || use.code === "desktop_use_linux") {
      return { kind: "platform_unsupported", os: m.os };
    }
    return {
      kind: "missing_requirements",
      code: use.code ?? null,
      reason: use.reason ?? null,
      command: commandInReason(use.reason),
    };
  }
  const required: ("desktop" | "commands")[] =
    m.os === "darwin" && m.kind !== "managed" ? ["desktop"] : ["desktop", "commands"];
  const missing = required.filter((tool) => m.access?.tools[tool] !== true);
  if (missing.length > 0) return { kind: "switched_off", missing };
  return { kind: "ready" };
}

export function personalBrowserCapability(tabLink: TabLinkStatus | null | undefined): PersonalBrowserCapability {
  if (!tabLink) return { kind: "unknown" };
  return tabLink.connected
    ? { kind: "connected", allowed: tabLink.allowed, mode: tabLink.mode }
    : { kind: "disconnected" };
}

export function machineControlCapabilities(
  m: Pick<Machine, "os" | "kind" | "agents" | "apps" | "desktopUse" | "access">,
  tabLink?: TabLinkStatus | null,
): MachineControlCapabilities {
  const localApps = localAppsCapability(m);
  const desktopUse = desktopUseCapability(m);
  const personalBrowser = personalBrowserCapability(tabLink);
  const managed = m.kind === "managed";
  const targetedOnDemand = !managed && m.kind !== "host" && m.agents.length === 0;
  const show = !managed && (m.apps != null || m.os === "windows");
  return { targetedOnDemand, localApps, desktopUse, personalBrowser, show };
}
