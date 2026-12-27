/**
 * Preferences › General › This Mac: this computer's own row in its workspace's devices, who can use it and its phones
 * (the server's devices API through the main window's session, `Host.siteFetch`), and the iPhone setup's checklist,
 * from what the runner reports (`iphone.setup`, and the phones in its status). Pure, so the tests read it as is.
 */
import type { RunnerPhone } from "@dougbot/adapters/machine-protocol";
import type { ControlIphoneSetup } from "@dougbot/adapters/runner-control";
import {
  ApiError,
  type ComputerDevice,
  type ComputerDeviceInput,
  type DevicesList,
  type Machine,
  type Member,
  type OrgRoles,
  type WifiIphone,
} from "@dougbot/client";
import type { Host } from "../host/types";
import { homeServer } from "./server";
import type { Home } from "./store";

const enc = encodeURIComponent;

/**
 * The app API on `server`, asked through the main window's session (`Host.siteFetch`) for the desktop's own device,
 * pairing, member and role endpoints. Avoids bundling the full web HTTP client into the desktop renderer.
 */
export function siteApi(host: Host, server: string) {
  const req = async <T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const answer = await host.siteFetch(server, method, path, body !== undefined ? JSON.stringify(body) : undefined);
    if (answer.status === 204) return undefined as T;
    let data: unknown;
    try {
      data = answer.body ? JSON.parse(answer.body) : undefined;
    } catch {
      data = undefined;
    }
    if (answer.status >= 400) {
      const raw = (
        data as { error?: string | { code?: string; message?: string; params?: Record<string, unknown> } } | undefined
      )?.error;
      const error = typeof raw === "string" ? { code: raw, message: raw, params: undefined } : raw;
      throw new ApiError(
        answer.status,
        error?.code ?? `http_${answer.status}`,
        error?.message ?? `HTTP ${answer.status}`,
        error?.params && typeof error.params === "object" ? error.params : undefined,
      );
    }
    return data as T;
  };
  const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
  return {
    devices: {
      list: (orgId: string) => req<DevicesList>("GET", `${org(orgId)}/devices`),
      updateComputer: (orgId: string, machineId: string, input: ComputerDeviceInput) =>
        req<ComputerDevice>("PATCH", `${org(orgId)}/devices/computers/${enc(machineId)}`, input),
      wifiIphones: (orgId: string, machineId: string) =>
        req<{ available: WifiIphone[] }>("GET", `${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones`),
      pickIphoneOverWifi: (orgId: string, machineId: string, serial: string) =>
        req<{ available: WifiIphone[] }>(
          "PUT",
          `${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones/${enc(serial)}`,
          {},
        ),
      forgetPhone: (orgId: string, phoneId: string) =>
        req<void>("DELETE", `${org(orgId)}/devices/phones/${enc(phoneId)}`),
      stopPhone: (orgId: string, phoneId: string) =>
        req<void>("POST", `${org(orgId)}/devices/phones/${enc(phoneId)}/stop`, {}),
    },
    machines: {
      confirmDevice: (orgId: string, userCode: string, input: { name?: string }) =>
        req<Machine>("POST", `${org(orgId)}/machines/device/${enc(userCode)}/confirm`, input),
    },
    orgs: {
      members: async (orgId: string) => (await req<{ members: Member[] }>("GET", `${org(orgId)}/members`)).members,
    },
    roles: {
      list: (orgId: string) => req<OrgRoles>("GET", `${org(orgId)}/roles`),
    },
  };
}

/** Rust's answer when the main window has no session on that server (never opened there, or signed out). */
export const SIGNED_OUT = "signed_out";

/** A failed ask meant "sign in there first": no session in the window, or the server refused the one it had. */
export const isSignedOut = (err: unknown) =>
  err === SIGNED_OUT || (typeof err === "object" && err !== null && (err as { status?: number }).status === 401);

/** This computer's own row in its workspace's list, by the machine its runner is paired as. */
export const thisComputer = (list: DevicesList | undefined, home: Home): ComputerDevice | null =>
  list?.devices.find((d) => d.id === home.status?.machine?.id) ?? null;

/** The server a home's devices are asked on: the server here's homes point at its loopback, its window at its address. */
export const deviceServer = (home: Home, local: { run: boolean; url: string | null; publicUrl: string | null }) => {
  const server = homeServer(home);
  return local.run && server && server === local.url && local.publicUrl ? local.publicUrl : server;
};

/**
 * Where an account is given to agents: the web's Painel de IA, every agent with what it thinks with and "Trocar a IA"
 * (docs/adr/doug-0017-agents-lean.md).
 */
export const agentsPageUrl = (server: string, orgId: string) => `${server}/org/${encodeURIComponent(orgId)}/ai`;

/** The web's Android steps for a phone plugged into this computer (its connect dialog, live with this computer). */
export const androidStepsUrl = (server: string, orgId: string, machineId: string) =>
  `${server}/org/${encodeURIComponent(orgId)}/settings/devices/android-setup?computer=${encodeURIComponent(machineId)}`;

/** The QR on the iPhone setup: the same steps in the phone app (an App Link), or the web where it isn't installed. */
export const iphoneStepsUrl = (server: string, orgId: string, machineId: string) =>
  `${server}/org/${encodeURIComponent(orgId)}/settings/devices/iphone-setup?computer=${encodeURIComponent(machineId)}`;

// ── The iPhone setup ─────────────────────────────────────────────────────────

/** Preferences opens the welcome window as the iPhone setup (read once by that window, then cleared). */
export const IPHONE_SETUP_PREF = "iphoneSetup";

export const IPHONE_SETUP_STEPS = [
  "xcode",
  "tools",
  "account",
  "connected",
  "developerMode",
  "uiAutomation",
  "helper",
] as const;
export type IphoneSetupStep = (typeof IPHONE_SETUP_STEPS)[number];
/** `active`: the Mac is at it (looking, downloading, building); `needs`: only the person can do it. */
export type IphoneStepState = "done" | "active" | "needs" | "todo";

/** The iPhone this Mac reaches: a real one (a simulator needs none of this). */
export const iphoneHere = (phones: readonly RunnerPhone[] | undefined) =>
  phones?.find((p) => p.platform === "ios" && p.kind === "device") ?? null;

const PHONE_STEP: Partial<Record<string, IphoneSetupStep>> = {
  xcode_missing: "xcode",
  xcode_too_old: "xcode",
  ios_behind_xcode: "helper",
  device_support: "tools",
  untrusted: "connected",
  locked: "connected",
  os_too_old: "connected",
  wifi_away: "connected",
  wifi_asleep: "connected",
  tunnel_down: "connected",
  wifi_untrusted: "connected",
  developer_mode_off: "developerMode",
  ui_automation_off: "uiAutomation",
  helper_missing: "helper",
  helper_expired: "helper",
  apple_account_missing: "account",
  apple_team_missing: "account",
  ui_not_authorized: "uiAutomation",
  helper_untrusted: "helper",
  team_limit: "helper",
};

/**
 * Where the setup stands: steps before the first undone one are done, that one is the Mac's to do (`active`) or the
 * person's (`needs`), the rest wait. The Mac's own steps come first; the iPhone's come from its reason, which turns
 * a step done by itself once the iPhone reports it. Null `setup`: still asking the Mac. An iPhone restarting to turn
 * Developer Mode on (`restarting`, `useIphoneRestart`) stays on that step, under way.
 */
export function iphoneSteps(
  setup: ControlIphoneSetup | null,
  phone: RunnerPhone | null,
  restarting = false,
): { states: Record<IphoneSetupStep, IphoneStepState>; current: IphoneSetupStep | null; done: number } {
  const reason = phone?.state === "ready" ? undefined : phone?.reason;
  const fromPhone = reason ? PHONE_STEP[reason] : undefined;
  let at: IphoneSetupStep | null = null;
  let mac = false;
  if (!setup) [at, mac] = ["xcode", true];
  else if (!setup.xcode || fromPhone === "xcode") at = "xcode";
  else if (setup.platform.state !== "installed" || fromPhone === "tools")
    [at, mac] = ["tools", setup.platform.state !== "failed"];
  else if (!setup.account || fromPhone === "account") at = "account";
  else if (!phone) [at, mac] = [restarting ? "developerMode" : "connected", true];
  else if (fromPhone) [at, mac] = [fromPhone, fromPhone === "helper" && phone.state === "preparing"];
  else if (phone.state !== "ready") [at, mac] = ["helper", phone.state === "preparing"];
  const index = at ? IPHONE_SETUP_STEPS.indexOf(at) : IPHONE_SETUP_STEPS.length;
  const states = Object.fromEntries(
    IPHONE_SETUP_STEPS.map((s, i) => [s, i < index ? "done" : i > index ? "todo" : mac ? "active" : "needs"]),
  ) as Record<IphoneSetupStep, IphoneStepState>;
  return { states, current: at, done: index };
}

/** The download is due: Xcode is here, the platform isn't, and nothing is downloading or failed (Try again asks). */
export const downloadDue = (setup: ControlIphoneSetup | null) => !!setup?.xcode && setup.platform.state === "missing";
