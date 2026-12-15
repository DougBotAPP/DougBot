import { checkServer, normalizeServer, readInstance, type ServerCheck } from "@dougbot/client/lib/server";
import { validTunnelName } from "@dougbot/client/lib/tunnel-name";

const canonical = /^https:\/\/d-[0-9a-f]{20}\.mydoug\.app$/;
const alias = /^https:\/\/([a-z0-9-]+)\.mydoug\.app$/;
const managed = (server: string) => /(?:^|\.)mydoug\.app\.?$/i.test(new URL(server).hostname);

/** Only the address field expands a short name. QR links must already name their origin. */
export function mobileAddress(input: string, allowHttp: boolean, expand = true): string | null {
  const raw = input.trim();
  if (expand && /^[a-z0-9-]+$/i.test(raw) && raw.toLowerCase() !== "localhost") {
    const name = raw.toLowerCase();
    return validTunnelName(name) ? `https://${name}.mydoug.app` : null;
  }
  const server = normalizeServer(raw, { allowHttp });
  if (!server) return null;
  if (!managed(server)) return server;
  if (!/^(?:https:\/\/)?[a-z0-9-]+\.mydoug\.app\/?$/i.test(raw)) return null;
  return canonical.test(server) || validTunnelName(alias.exec(server)?.[1] ?? "") ? server : null;
}

type Probe = (url: string, init: RequestInit) => Promise<Response>;

/** Expo's native fetch supports manual redirects on iOS. Never send the device cookie jar to discovery. */
export async function checkMobileServer(server: string, probe: Probe): Promise<ServerCheck> {
  const invalid = { ok: false, server, problem: "not-agentes" } as const;
  if (!managed(server)) {
    const check = await checkServer(server, (url, init) =>
      probe(url, { ...init, credentials: "omit", redirect: "error" }),
    );
    return check.ok && managed(check.server) && !canonical.test(check.server) ? invalid : check;
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8000);
  const init = { credentials: "omit", redirect: "manual", signal: abort.signal } as const;
  const unreachable = { ok: false, server, problem: "unreachable" } as const;
  try {
    let origin = server;
    if (!canonical.test(origin)) {
      if (!validTunnelName(alias.exec(server)?.[1] ?? "")) return invalid;
      const response = await probe(`${server}/`, init);
      if (response.status >= 500) return unreachable;
      if (response.redirected || response.status !== 302) return invalid;
      origin = (response.headers.get("location") ?? "").replace(/\/#?$/, "");
      if (!canonical.test(origin)) return invalid;
    }
    const response = await probe(`${origin}/api/instance`, init);
    if (response.status >= 500) return unreachable;
    if (response.redirected || !response.ok) return invalid;
    const check = readInstance(origin, await response.json().catch(() => null));
    return check.ok && check.instance.url !== origin ? invalid : check;
  } catch {
    return unreachable;
  } finally {
    clearTimeout(timer);
  }
}

/** A QR credential belongs only to the origin encoded alongside it. */
export const tokenForServer = (source: string | null, target: string, token?: string) =>
  source === target ? token : undefined;
