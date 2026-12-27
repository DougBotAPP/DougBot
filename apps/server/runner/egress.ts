import { BlockList, isIP, type Socket, connect as tcpConnect } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import type { MachineEgress } from "@dougbot/adapters/machine-protocol";
import { type AgentUser, systemLauncher } from "./agent-users";
import { execFile } from "./spawn";

/**
 * Deduplicates resolved addresses and orders IPv4 ahead of IPv6: `dns.lookup(..., { all: true })` often returns
 * AAAA before A (e.g. CDN hosts like `pbs.twimg.com`), and connecting only to the first IPv6 address hangs on
 * networks without working IPv6 routing.
 */
export function orderDialAddresses(addresses: readonly string[]): string[] {
  const seen = new Set<string>();
  const v4: string[] = [];
  const other: string[] = [];
  for (const addr of addresses) {
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    if (isIP(addr) === 4) v4.push(addr);
    else other.push(addr);
  }
  return [...v4, ...other];
}

/**
 * Connects to the first reachable address in `addresses` (IPv4 first, falling back to the rest on error or
 * per-attempt timeout) within `timeoutMs`. Every address must already have been checked as public by the caller.
 */
export async function dialFirstReachable(
  addresses: readonly string[],
  port: number,
  options: {
    connect?: (host: string, port: number) => Socket;
    timeoutMs: number;
  },
): Promise<Socket> {
  const candidates = orderDialAddresses(addresses);
  if (candidates.length === 0) throw new Error("No addresses to dial");
  const connect = options.connect ?? ((host: string, p: number) => tcpConnect({ host, port: p }));
  const deadline = Date.now() + options.timeoutMs;
  let lastError: Error = new Error("The site didn't answer in time");
  for (let i = 0; i < candidates.length; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const left = candidates.length - i;
    const attemptMs = left === 1 ? remaining : Math.min(remaining, Math.max(2_500, Math.floor(remaining / left)));
    try {
      return await dialOne(candidates[i] as string, port, connect, attemptMs);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError;
}

function dialOne(
  address: string,
  port: number,
  connect: (host: string, port: number) => Socket,
  timeoutMs: number,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(address, port);
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.on("error", () => undefined);
      socket.destroy();
      reject(new Error("The site refused the connection"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.on("error", () => undefined);
      socket.destroy();
      reject(new Error("The site didn't answer in time"));
    }, timeoutMs);
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

export function publicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (!family || ip.includes("%")) return false;
  if (family === 6) {
    const value = new URL(`http://[${ip}]/`).hostname.slice(1, -1).toLowerCase();
    if (value.startsWith("::ffff:")) {
      const tail = value.slice(7);
      if (tail.includes(".")) return publicAddress(tail);
      const [hi, lo] = tail.split(":").map((n) => Number.parseInt(n, 16));
      if (hi === undefined || lo === undefined) return false;
      return publicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return /^[23]/.test(value);
  }
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return (
    a !== 0 &&
    a !== 10 &&
    a !== 127 &&
    a < 224 &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && b === 168) &&
    !(a === 198 && (b === 18 || b === 19)) &&
    !(a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Whether `ip` is on one of this computer's own networks (an interface's subnet). `publicAddress` lets a global IPv6
 * address through, yet devices at home have those too (the router is often the prefix's `::1`), as can a LAN with
 * public IPv4 addresses: a connection lent to others never reaches those.
 */
export function onOwnNetwork(
  ip: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): boolean {
  const family = isIP(ip);
  if (!family) return false;
  const own = new BlockList();
  for (const a of Object.values(interfaces).flat()) {
    const [net, prefix] = a?.cidr?.split("/") ?? [];
    if (!net || !prefix) continue;
    try {
      own.addSubnet(net, Number(prefix), net.includes(":") ? "ipv6" : "ipv4");
    } catch {
      // An address the list can't hold is no network to keep out.
    }
  }
  return own.check(ip, family === 6 ? "ipv6" : "ipv4");
}

export function parseEgress(value: unknown): MachineEgress | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.ip !== "string" || !publicAddress(v.ip)) return null;
  const country =
    typeof v.country === "string" && /^[A-Z]{2}$/.test(v.country) && v.country !== "XX" ? v.country : undefined;
  return { ip: v.ip, ...(country ? { country } : {}) };
}

/** The observation survives an occasional failed lookup, but never an extended outage. */
export class EgressObservation {
  private failed = 0;
  private value: MachineEgress | null = null;
  get current() {
    return this.value;
  }
  record(answer: unknown) {
    const parsed = parseEgress(answer);
    this.failed = parsed ? 0 : this.failed + 1;
    const next = parsed ?? (this.failed >= 3 ? { ip: null } : this.value);
    if (JSON.stringify(next) !== JSON.stringify(this.value)) this.value = next;
    return this.value;
  }
  reset() {
    this.failed = 0;
    this.value = null;
  }
  clear() {
    this.failed = 3;
    this.value = { ip: null };
  }
}

/** No machine credentials enter the agent process. Its route is the same route its programs use. */
export async function probeEgress(
  server: string,
  user?: AgentUser,
  get: typeof fetch = fetch,
  run: typeof execFile = execFile,
  systemd?: boolean,
): Promise<unknown> {
  const url = new URL(`${server.replace(/\/+$/, "")}/api/machines/ip`);
  if (!user) {
    const response = await get(url, { signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error("Address lookup failed");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty address lookup");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 4096) {
          await reader.cancel();
          throw new Error("Address lookup too large");
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  const launch = systemLauncher(user, systemd);
  const [file, ...args] = [
    ...launch.prefix,
    "/usr/bin/curl",
    "-q",
    "--noproxy",
    "*",
    "--silent",
    "--show-error",
    "--fail",
    "--max-time",
    "10",
    "--max-filesize",
    "4096",
    url.href,
  ];
  return new Promise((resolve, reject) => {
    run(
      file as string,
      args,
      { env: { ...launch.env, DOUGBOT_NETWORK_OBSERVATION: "1" }, cwd: launch.home, timeout: 12_000, maxBuffer: 4096 },
      (error, stdout) => {
        if (error) return reject(new Error("Address lookup failed"));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("Invalid address lookup"));
        }
      },
    );
  });
}
