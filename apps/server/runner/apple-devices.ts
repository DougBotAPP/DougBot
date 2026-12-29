import net from "node:net";
import type { PhoneReason, RunnerPhone, WifiIphone } from "@dougbot/adapters/machine-protocol";
import { udidKey } from "./usbmux";

/**
 * iPhones a Mac reaches (bring your own devices): real ones from `xcrun devicectl list devices --json-output`
 * (every device ever paired is listed; only one reachable now counts), booted simulators from
 * `xcrun simctl list devices booted -j`.
 */

type Phone = Omit<RunnerPhone, "holder">;

const EMPTY: Record<string, unknown> = Object.freeze({});
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as never) : EMPTY);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The major version of "17.4.1"; 0 when unknown. */
export const majorOf = (version: string) => Number.parseInt(version, 10) || 0;

/** The first iOS that CoreDevice (devicectl, Xcode's test runs on a phone) drives. */
export const IOS_MIN = 17;

/** An iPhone devicectl lists but can't drive: iOS before 17, reached through the old MobileDevice only. */
const isTooOld = (props: Record<string, unknown>, conn: Record<string, unknown>) => {
  const os = majorOf(str(props.osVersionNumber));
  // The version decides when devicectl gives one: a flag alone never turns a working iPhone away.
  return os > 0 ? os < IOS_MIN : conn.isMobileDeviceOnly === true;
};

const devicesOf = (json: unknown) => {
  const devices = rec(rec(json).result).devices;
  return Array.isArray(devices) ? devices : [];
};

/** An iPhone too old for devicectl that it doesn't say is plugged in: usbmuxd's list says whether it is. */
export const needsUsbList = (json: unknown) =>
  devicesOf(json).some((raw) => {
    const d = rec(raw);
    const conn = rec(d.connectionProperties);
    return str(conn.transportType) !== "wired" && isTooOld(rec(d.deviceProperties), conn);
  });

/**
 * `usb`: the UDIDs usbmuxd has over a cable (`udidKey`), for phones devicectl doesn't say are wired. `wifi`: the
 * UDIDs this Mac's owner picked to use over Wi-Fi (`udidKey`).
 */
export function parseDevicectl(
  json: unknown,
  usb: ReadonlySet<string> = new Set(),
  wifi: ReadonlySet<string> = new Set(),
): Phone[] {
  const out: Phone[] = [];
  for (const raw of devicesOf(json)) {
    const d = rec(raw);
    const hw = rec(d.hardwareProperties);
    if (str(hw.platform) !== "iOS" || str(hw.reality) === "virtual") continue;
    const serial = str(hw.udid) || str(d.identifier);
    if (!serial) continue;
    const conn = rec(d.connectionProperties);
    const props = rec(d.deviceProperties);
    const transportType = str(conn.transportType);
    const old = isTooOld(props, conn);
    const key = transportType === "wired" ? "" : udidKey(serial);
    const wired = transportType === "wired" || (old && usb.has(key));
    // Only a phone plugged into this Mac, or one its owner picked to use over Wi-Fi, counts: every iPhone ever paired
    // with Xcode (a family member's, a colleague's) shows up over the network whenever it is near.
    const overWifi = !wired && wifi.has(key);
    if (!wired && !overWifi) continue;
    const name = str(props.name);
    const phone: Phone = {
      platform: "ios",
      serial,
      kind: "device",
      model: str(hw.marketingName) || str(hw.productType) || "iPhone",
      ...(name ? { name } : {}),
      osVersion: str(props.osVersionNumber),
      state: "ready",
      transport: overWifi ? "wifi" : "usb",
    };
    if (old) Object.assign(phone, { state: "unsupported", reason: "os_too_old" });
    else if (str(conn.pairingState) !== "paired")
      Object.assign(phone, { state: "needs_you", reason: overWifi ? "wifi_untrusted" : "untrusted" });
    else if (overWifi && transportType !== "localNetwork")
      Object.assign(phone, { state: "needs_you", reason: "wifi_away" });
    else if (str(props.developerModeStatus) === "disabled") {
      Object.assign(phone, { state: "needs_you", reason: "developer_mode_off" });
    }
    out.push(phone);
  }
  return out;
}

/**
 * The iPhones on this Mac's network that trust it (paired, iOS 17 or newer), not plugged in and not in `used`
 * (`udidKey`): offered to use over Wi-Fi, never used until picked.
 */
export function wifiNearby(json: unknown, used: ReadonlySet<string> = new Set()): WifiIphone[] {
  const out: WifiIphone[] = [];
  for (const raw of devicesOf(json)) {
    const d = rec(raw);
    const conn = rec(d.connectionProperties);
    if (str(conn.transportType) !== "localNetwork" || str(conn.pairingState) !== "paired") continue;
    const hw = rec(d.hardwareProperties);
    if (str(hw.platform) !== "iOS" || str(hw.reality) === "virtual") continue;
    const serial = str(hw.udid) || str(d.identifier);
    if (!serial) continue;
    const props = rec(d.deviceProperties);
    if (isTooOld(props, conn) || used.has(udidKey(serial))) continue;
    const name = str(props.name);
    out.push({
      serial,
      model: str(hw.marketingName) || str(hw.productType) || "iPhone",
      ...(name ? { name } : {}),
      osVersion: str(props.osVersionNumber),
    });
  }
  return out;
}

type Interfaces = Partial<Record<string, { address: string; family: string | number }[]>>;

const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;

/** Parses an IPv6 address's top 64 bits (`/64` prefix) as two unsigned 32-bit integers, or null if invalid. */
export function ipv6Prefix64(ip: string): [number, number] | null {
  if (!ip) return null;
  const split = ip.indexOf("::");
  if (split >= 0 && ip.indexOf("::", split + 2) >= 0) return null;
  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const vals: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        const octets = part.split(".");
        if (octets.length !== 4) return null;
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        let b3 = 0;
        for (let j = 0; j < 4; j++) {
          const o = octets[j] as string;
          if (!/^\d{1,3}$/.test(o) || (o.length > 1 && o.startsWith("0"))) return null;
          const n = Number(o);
          if (n > 255) return null;
          if (j === 0) b0 = n;
          else if (j === 1) b1 = n;
          else if (j === 2) b2 = n;
          else b3 = n;
        }
        vals.push((b0 << 8) | b1, (b2 << 8) | b3);
        continue;
      }
      if (!HEX_GROUP.test(part)) return null;
      vals.push(Number.parseInt(part, 16));
    }
    return vals;
  };
  let h0 = 0;
  let h1 = 0;
  let h2 = 0;
  let h3 = 0;
  if (split < 0) {
    const groups = parseSide(ip, true);
    if (!groups || groups.length !== 8) return null;
    h0 = groups[0] as number;
    h1 = groups[1] as number;
    h2 = groups[2] as number;
    h3 = groups[3] as number;
  } else {
    const left = parseSide(ip.slice(0, split), false);
    const right = parseSide(ip.slice(split + 2), true);
    if (!left || !right) return null;
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) return null;
    const at = (idx: number) =>
      idx < left.length
        ? (left[idx] as number)
        : idx < left.length + zeros
          ? 0
          : (right[idx - left.length - zeros] as number);
    h0 = at(0);
    h1 = at(1);
    h2 = at(2);
    h3 = at(3);
  }
  return [((h0 << 16) | h1) >>> 0, ((h2 << 16) | h3) >>> 0];
}

/**
 * The phone's end of CoreDevice's tunnel (`devicectl device info details --json-output`), checked: the tunnel is up,
 * and its address is unique local and on a `/64` this Mac has on one of its own `utun` interfaces
 * (`os.networkInterfaces()`), so only this Mac reaches it. Anything less is a reason, never another address. A phone
 * that didn't answer reads `tunnelState: "unavailable"` with no transport at all. `local`: this Mac's own end.
 */
export function tunnelOf(
  json: unknown,
  interfaces: Interfaces,
): { address: string; local: string } | { reason: PhoneReason } {
  const d = rec(rec(json).result);
  const conn = rec(d.connectionProperties);
  if (str(conn.pairingState) !== "paired") return { reason: "wifi_untrusted" };
  if (str(conn.tunnelState) !== "connected") return { reason: "wifi_asleep" };
  const raw = str(conn.tunnelIPAddress);
  const target = net.isIPv6(raw) === true ? ipv6Prefix64(raw) : null;
  // CoreDevice's tunnel addresses are unique local IPv6 (fd00::/8), never a network's.
  if (!target || target[0] >>> 24 !== 0xfd) return { reason: "tunnel_down" };
  // The spelling WDA's listener and a URL both take: lower case, zeros compressed.
  const address = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  for (const [name, list] of Object.entries(interfaces)) {
    if (!name.startsWith("utun") || !list) continue;
    for (const entry of list) {
      if ((entry.family !== "IPv6" && entry.family !== 6) || entry.address === address) continue;
      const pct = entry.address.indexOf("%");
      const cand = pct >= 0 ? entry.address.slice(0, pct) : entry.address;
      // Target is in fd00::/8 (top hextet fd00..fdff), so any matching /64 candidate starts with "fd" (case-insensitive).
      if (cand.length < 4 || (cand.charCodeAt(0) | 32) !== 102 || (cand.charCodeAt(1) | 32) !== 100) continue;
      const prefix = ipv6Prefix64(cand);
      if (prefix && prefix[0] === target[0] && prefix[1] === target[1]) {
        return { address, local: cand };
      }
    }
  }
  return { reason: "tunnel_down" };
}

/** `com.apple.CoreSimulator.SimRuntime.iOS-26-2` → `26.2`; null for watchOS, tvOS and visionOS. */
const iosRuntime = (key: string) => /\.SimRuntime\.iOS-([\d-]+)$/.exec(key)?.[1]?.replace(/-/g, ".") ?? null;

export function parseSimctl(json: unknown): Phone[] {
  const out: Phone[] = [];
  for (const [runtime, list] of Object.entries(rec(rec(json).devices))) {
    const osVersion = iosRuntime(runtime);
    if (osVersion === null || !Array.isArray(list)) continue;
    for (const d of list) {
      const s = rec(d);
      if (str(s.state) !== "Booted" || !str(s.udid)) continue;
      const model =
        /SimDeviceType\.(.+)$/
          .exec(str(s.deviceTypeIdentifier))?.[1]
          ?.replace(/-/g, " ")
          .replace(/(\d) (\d)/g, "$1.$2") ?? "iPhone";
      const name = str(s.name);
      out.push({
        platform: "ios",
        serial: str(s.udid),
        kind: "simulator",
        model,
        ...(name && name !== model ? { name } : {}),
        osVersion,
        state: "ready",
        transport: "local",
      });
    }
  }
  return out;
}

/** The phone's iOS is newer than the Mac's iPhone SDK (`xcrun --sdk iphoneos --show-sdk-version`) can drive. */
export const sdkTooOld = (osVersion: string, sdk: string | null) =>
  sdk !== null && majorOf(sdk) > 0 && majorOf(osVersion) > majorOf(sdk);

/** The phone's iOS major is below the Mac's iPhone SDK's: a newer Xcode may no longer drive it. */
export const iosBehindSdk = (osVersion: string, sdk: string | null) =>
  sdk !== null && majorOf(osVersion) > 0 && majorOf(osVersion) < majorOf(sdk);

/** `devicectl device info lockState --json-output`: the phone asks for its passcode now; null when unread. */
export function parseLockState(json: unknown): boolean | null {
  const v = rec(rec(json).result).passcodeRequired;
  return typeof v === "boolean" ? v : null;
}

/** devicectl's error text for what the person must do on the iPhone, in words; null for anything else. */
export function appleNeedsYou(text: string): string | null {
  if (/explicitly trusted|Untrusted Developer|profile has not been/i.test(text)) {
    return "On the iPhone: Settings › General › VPN & Device Management, tap the developer, then Trust.";
  }
  if (/developer mode/i.test(text)) {
    return "Developer Mode is off on the iPhone: Settings › Privacy & Security › Developer Mode, then restart it.";
  }
  if (/\block(ed)?\b|passcode|could not be, unlocked/i.test(text))
    return "The iPhone is locked. Unlock it and try again.";
  return null;
}

/** An app's bundle id as the tools take it (never reaches a shell, but a predicate). */
export const APPLE_APP = /^[A-Za-z0-9][\w.-]*$/;
