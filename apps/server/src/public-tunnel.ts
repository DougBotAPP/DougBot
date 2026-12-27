import type { KeyWrapper } from "@dougbot/adapters";
import { validTunnelName } from "@dougbot/client/lib/tunnel-name";
import type { Config } from "@dougbot/config";
import { type Database, eq, ne, schema } from "@dougbot/db";
import { countUsers, openSecret, publicHttpsFetch, randomToken, sealSecret } from "@dougbot/engine";
import { z } from "zod";
import { startCloudflared } from "./cloudflared";
import type { Logger } from "./logger";
import { addressLabel, type TunnelStatus } from "./tunnel-address";

const { instanceTunnel } = schema;
const registration = z.object({ id: z.uuid(), secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const address = z.object({
  url: z.string().max(255),
  token: z.string().min(1).max(8192),
  alias: z.string().refine(validTunnelName).optional(),
});
const failure = z.object({ error: z.object({ code: z.enum(["capacity", "suspended"]) }) });
const singleton = eq(instanceTunnel.id, 1);
const PROBE_PATH_PREFIX = "/.well-known/dougbot-tunnel/";

interface TunnelOptions {
  config: Config;
  db: Database;
  key: KeyWrapper;
  log: Logger;
  http?: typeof fetch;
  launch?: typeof startCloudflared;
}

interface Prepared {
  alias: () => string | null;
  reserve: (label: string) => Promise<"taken" | "unavailable" | "ready">;
  status: () => TunnelStatus;
  guard: (request: Request) => Response | null;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

class AddressFailure extends Error {
  constructor(readonly status: TunnelStatus) {
    super(status);
  }
}

function verifiedOrigin(id: string, value: string) {
  const parsed = new URL(value);
  if (
    parsed.origin !== value ||
    parsed.protocol !== "https:" ||
    parsed.port ||
    !parsed.hostname.startsWith(`${addressLabel(id)}.`) ||
    !/^d-[a-f0-9]{20}\.[a-z0-9-]+\.[a-z]{2,63}$/.test(parsed.hostname) ||
    parsed.hostname.endsWith(".dougbot.app") ||
    parsed.hostname.endsWith(".agentes.chat")
  ) {
    throw new AddressFailure("unavailable");
  }
  return parsed.origin;
}

async function provision({ config, db, key, http = publicHttpsFetch() }: TunnelOptions, alias?: string) {
  const relay = config.TUNNEL_RELAY_URL;
  const enabled = config.PUBLIC_TUNNEL === "on";
  const load = async () => (await db.select().from(instanceTunnel).where(singleton))[0];
  let stored = await load();
  if (!enabled && !stored?.active) return null;
  if (!enabled && stored?.tunnelToken) {
    await db.update(instanceTunnel).set({ tunnelToken: null }).where(singleton);
  }
  if (enabled && !config.OWNER_CLAIM_SHA256 && !config.OWNER_KEY_SHA256 && !(await countUsers(db))) {
    throw new AddressFailure("owner_required");
  }
  if (!stored) {
    const response = await http(`${relay}/api/tunnel-relay/v1/instances`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const data = await response.json();
    if (!response.ok) throw new AddressFailure(failure.safeParse(data).data?.error.code ?? "unavailable");
    const { id, secret } = registration.parse(data);
    await db
      .insert(instanceTunnel)
      .values({
        relayUrl: relay,
        instanceId: id,
        secret: JSON.stringify(await sealSecret(key, secret, `tunnel:${relay}:${id}`)),
      })
      .onConflictDoNothing();
    stored = await load();
  }
  if (!stored || stored.relayUrl !== relay) throw new AddressFailure("unavailable");
  const { instanceId, publicUrl } = stored;
  const secret = await openSecret([key], JSON.parse(stored.secret), `tunnel:${relay}:${instanceId}`);
  const headers = { authorization: `Bearer ${instanceId}.${secret}`, "content-type": "application/json" };
  const endpoint = `${relay}/api/tunnel-relay/v1/tunnel`;
  if (!enabled) {
    const response = await http(endpoint, {
      method: "DELETE",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new AddressFailure("unavailable");
    await db.update(instanceTunnel).set({ active: false }).where(singleton);
    return null;
  }
  await db.update(instanceTunnel).set({ active: true }).where(singleton);
  const result = await http(endpoint, {
    method: "PUT",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(40_000),
    body: JSON.stringify({ port: config.PORT, alias }),
  }).catch(() => null);
  const tokenPurpose = (url: string) => `cloudflared:${relay}:${instanceId}:${url}:${config.PORT}`;
  if (result?.status === 401 || result?.status === 403) {
    await db.update(instanceTunnel).set({ active: false, tunnelToken: null }).where(singleton);
  }
  const body = await result?.json().catch(() => null);
  const refusal = failure.safeParse(body).data?.error.code;
  if (alias && result?.status === 409) throw new NameUnavailable();
  if (!alias && !refusal && (!result || result.status >= 500) && stored.active && stored.tunnelToken && publicUrl) {
    const token = await openSecret([key], JSON.parse(stored.tunnelToken), tokenPurpose(publicUrl));
    return { token, url: verifiedOrigin(instanceId, publicUrl), alias: stored.alias };
  }
  if (!result?.ok) throw new AddressFailure(refusal ?? "unavailable");
  const granted = address.parse(body);
  if (alias && granted.alias !== alias) throw new AddressFailure("unavailable");
  const url = verifiedOrigin(instanceId, granted.url);
  if (publicUrl && publicUrl !== url) throw new AddressFailure("unavailable");
  await db
    .update(instanceTunnel)
    .set({
      publicUrl: url,
      alias: granted.alias ?? null,
      tunnelToken: JSON.stringify(await sealSecret(key, granted.token, tokenPurpose(url))),
    })
    .where(singleton);
  return { url, token: granted.token, alias: granted.alias ?? null };
}

class NameUnavailable extends Error {}

const loopbacks = ["127.0.0.1", "localhost", "[::1]"];

function localOrigin(config: Config) {
  const configured = new URL(config.PUBLIC_URL);
  if (configured.protocol === "http:" && loopbacks.includes(configured.hostname)) return configured.origin;
  const docker = config.DOUG_COMPOSE_SERVICE || config.HOST_PORT;
  return new URL(`http://${docker ? "localhost" : "127.0.0.1"}:${config.HOST_PORT ?? config.PORT}`).origin;
}

export async function commandOrigin(db: Database, config: Config) {
  if (config.PUBLIC_TUNNEL !== "on") return config.PUBLIC_URL;
  const [current] = await db
    .select({
      localFallback: instanceTunnel.localFallback,
      active: instanceTunnel.active,
      id: instanceTunnel.instanceId,
      relay: instanceTunnel.relayUrl,
      url: instanceTunnel.publicUrl,
    })
    .from(instanceTunnel)
    .where(singleton);
  if (!current?.active || current.localFallback || current.relay !== config.TUNNEL_RELAY_URL || !current.url) {
    return localOrigin(config);
  }
  return verifiedOrigin(current.id, current.url);
}

export async function preparePublicTunnel(options: TunnelOptions): Promise<Prepared | null> {
  const { config, log, http = publicHttpsFetch(), launch = startCloudflared } = options;
  if (config.SERVER_ROLE === "worker") return null;
  let state: TunnelStatus = "starting";
  const grant = await provision(options).catch((error: unknown) => {
    state = error instanceof AddressFailure ? error.status : "unavailable";
    log.warn("managed address could not be configured", { status: state });
    return null;
  });
  if (config.PUBLIC_TUNNEL === "off") return null;
  await options.db
    .update(instanceTunnel)
    .set({ localFallback: !grant })
    .where(ne(instanceTunnel.localFallback, !grant));
  const localHosts = new Set(loopbacks.map((name) => `${name}:${config.PORT}`));
  localHosts.add(`${config.DOUG_COMPOSE_SERVICE ?? "dougbot"}:${config.PORT}`);
  const local = localOrigin(config);
  localHosts.add(new URL(local).host);
  config.PUBLIC_URL = grant?.url ?? local;

  const abort = new AbortController();
  const originHost = new URL(config.PUBLIC_URL).host;
  const domain = originHost.slice(originHost.indexOf(".") + 1);
  let alias = grant?.alias ?? null;
  let aliasHost = alias ? `${alias}.${domain}` : null;
  const path = `${PROBE_PATH_PREFIX}${randomToken()}`;
  const proof = randomToken();
  let child: Awaited<ReturnType<typeof startCloudflared>> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failed = 0;
  const check = async (since: number) => {
    const response = await http(`${config.PUBLIC_URL}${path}`, {
      redirect: "error",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
    }).catch(() => null);
    await response?.body?.cancel().catch(() => undefined);
    if (abort.signal.aborted) return;
    if (response?.status === 204 && response.headers.get("x-dougbot-proof") === proof) {
      failed = 0;
      state = "ready";
    } else if (++failed >= 3 && Date.now() - since >= 60_000) {
      state = "unavailable";
    }
    timer = setTimeout(() => void check(since), state === "starting" ? 2000 : 30_000);
    timer.unref?.();
  };
  return {
    status: () => state,
    alias: () => alias,
    async reserve(label) {
      if (!grant || state !== "ready" || !validTunnelName(label)) return "unavailable";
      if (alias && alias !== label) return "taken";
      try {
        const renewed = await provision(options, label);
        if (renewed?.url !== grant.url || renewed.alias !== label) return "unavailable";
        alias = label;
        aliasHost = `${label}.${domain}`;
        return "ready";
      } catch (error) {
        return error instanceof NameUnavailable ? "taken" : "unavailable";
      }
    },
    guard(request) {
      const host = request.headers.get("host") ?? "";
      if (localHosts.has(host)) return null;
      if (grant && aliasHost && host === aliasHost) {
        if (state !== "ready") return new Response(null, { status: 503 });
        if (request.headers.get("x-forwarded-proto") !== "https") return new Response(null, { status: 403 });
        if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
        return new Response(null, {
          status: 302,
          headers: { location: `${grant.url}/#`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
        });
      }
      if (!grant || host !== originHost) return new Response("Unknown server address", { status: 421 });
      if (request.headers.get("x-forwarded-proto") !== "https") return new Response("HTTPS required", { status: 403 });
      if (
        request.method === "GET" &&
        request.url.includes(PROBE_PATH_PREFIX) &&
        new URL(request.url).pathname === path
      ) {
        return new Response(null, { status: 204, headers: { "x-dougbot-proof": proof, "cache-control": "no-store" } });
      }
      return state === "ready"
        ? null
        : new Response("Connecting to DougBot", { status: 503, headers: { "retry-after": "2" } });
    },
    async start() {
      if (!grant || abort.signal.aborted) return;
      try {
        if (!config.FILES_DIR) throw new Error("FILES_DIR required for the connector");
        child = await launch({ token: grant.token, filesDir: config.FILES_DIR, signal: abort.signal });
        if (abort.signal.aborted) await child.stop();
        else await check(Date.now());
      } catch {
        state = "unavailable";
        if (!abort.signal.aborted) log.warn("managed address connector could not start");
      }
    },
    async stop() {
      abort.abort();
      state = "unavailable";
      if (timer) clearTimeout(timer);
      await child?.stop();
    },
  };
}
