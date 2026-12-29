import type { ReachResult, TunnelFailure } from "../shared/types";
import { httpWithin } from "./loopback-http";
import { sleep } from "./process";
import { envGet, type Folder, loopbackUrl, portOf, readEnv, writeEnv } from "./server-folder";
import { originOf } from "./servers";

export const tunnelEnabled = (env: string) => envGet(env, "PUBLIC_TUNNEL") === "on";

type TunnelReport = { status: "ready"; url: string; claimed?: true } | { status: "starting" | TunnelFailure };
export type TunnelCheck = { ok: true; url: string } | { ok: false; problem: { reason: TunnelFailure | "stopped" } };

const TUNNEL_ORIGIN_RE = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function tunnelReport(body: string): TunnelReport {
  try {
    const instance = JSON.parse(body) as { url?: unknown; ownerClaim?: unknown; publicTunnel?: { status?: unknown } };
    const status = instance.publicTunnel?.status;
    switch (status) {
      case "starting":
      case "unavailable":
      case "capacity":
      case "suspended":
      case "owner_required":
        return { status };
      case "ready": {
        const url = instance.url;
        if (
          typeof url === "string" &&
          TUNNEL_ORIGIN_RE.test(url) &&
          originOf(url) === url &&
          !url.endsWith(".localhost")
        ) {
          return { status, url, ...(instance.ownerClaim === false ? { claimed: true as const } : {}) };
        }
        break;
      }
    }
  } catch {
    return { status: "unavailable" };
  }
  return { status: "unavailable" };
}

export async function readTunnel(port: number): Promise<TunnelReport | null> {
  const answer = await httpWithin(port, "GET", "/api/instance", null, 3000);
  return answer?.status === 200 ? tunnelReport(answer.body) : null;
}

export async function waitForTunnel(
  read: () => Promise<TunnelReport | null>,
  stopped: () => boolean,
  waitMs = 120_000,
): Promise<TunnelCheck> {
  const deadline = Date.now() + waitMs;
  while (!stopped()) {
    const report = await read();
    if (stopped()) break;
    if (report?.status === "ready") return { ok: true, url: report.url };
    if (report && report.status !== "starting") return { ok: false, problem: { reason: report.status } };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, problem: { reason: "unavailable" } };
    await sleep(Math.min(1000, remaining));
  }
  return { ok: false, problem: { reason: "stopped" } };
}

export function setAddress(folder: Folder, url: string, managed: boolean): void {
  writeEnv(folder, [
    ["PUBLIC_TUNNEL", managed ? "on" : "off"],
    ["PUBLIC_URL", url],
  ]);
}

export async function enableTunnel(
  folder: Folder,
  restart: () => Promise<void>,
  check: () => Promise<TunnelCheck>,
): Promise<ReachResult> {
  const port = portOf(folder);
  if (!port) return { ok: false, problem: { reason: "start" } };
  let result: ReachResult;
  try {
    if (!tunnelEnabled(readEnv(folder))) {
      setAddress(folder, loopbackUrl(port), true);
      await restart();
    }
    result = await check();
    if (result.ok) {
      setAddress(folder, result.url, true);
      return result;
    }
  } catch {
    result = { ok: false, problem: { reason: "start" } };
  }
  try {
    setAddress(folder, loopbackUrl(portOf(folder) ?? port), false);
    await restart();
  } catch {
    return { ok: false, problem: { reason: "back" } };
  }
  return result;
}
