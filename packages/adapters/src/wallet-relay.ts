import { ZimMediaError, type ZimMediaTransport, zimMediaRefusal } from "./zim-media";

/**
 * Doug Wallet through DougBot's wallet relay (docs/adr/doug-0135-doug-wallet.md §2, §5, §7), the installation's side.
 * A server without the wallet service's address and secret reaches the credit wallet and the house services through
 * the relay on dougbot.app. It registers there on first use (no account, nothing to configure), as with the connector
 * relay (docs/adr/doug-0072-connectors-via-dougbot.md), keeps what the relay gave it, and registers again once when the
 * relay no longer knows it (a 401). Every call names the workspace that pays (`x-dougbot-org`); the relay builds the
 * wallet's key from it and this installation's id, so nothing here can name another's wallet.
 */

export interface WalletRelayIdentity {
  instanceId: string;
  secret: string;
}

/** What an installation keeps from the wallet relay (the engine stores it sealed in `instance_wallet_relay`). */
export interface WalletRelayCredentials {
  get(): Promise<WalletRelayIdentity | null>;
  save(credentials: WalletRelayIdentity): Promise<void>;
  clear(): Promise<void>;
}

/** What the relay serves now and the hints a screen needs (`GET services`, §5). */
export interface WalletRelayServices {
  pricing: { creditsPerUsd: number; marginBps: number } | null;
  services: { id: string; costNanoUsd?: number; unit?: string; model?: string }[];
}

/** A refusal from the relay, read from its answer: `no_credit` (402, with `balance`), `service_off`, `blocked`… */
export class WalletRelayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly balance?: number,
  ) {
    super(message);
    this.name = "WalletRelayError";
  }

  /** The error an answer carries (`{ error: { code, message, params } }`, or the wallet service's own shape). */
  static async from(response: Response): Promise<WalletRelayError> {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string | { code?: string; message?: string; params?: { balance?: unknown } };
      code?: string;
      balance?: unknown;
    };
    const error = body.error;
    const nested = error && typeof error === "object" ? error : null;
    const code = nested?.code ?? body.code ?? `http_${response.status}`;
    const message =
      nested?.message ?? (typeof error === "string" ? error : `DougBot's wallet relay answered ${response.status}`);
    const balance = nested?.params?.balance ?? body.balance;
    return new WalletRelayError(message, response.status, code, typeof balance === "number" ? balance : undefined);
  }
}

/** DougBot's wallet relay gave no answer (down, or this server can't get out to it). */
export class WalletRelayUnreachableError extends Error {
  constructor(cause: unknown) {
    super(`could not reach DougBot's wallet relay: ${String(cause)}`);
    this.name = "WalletRelayUnreachableError";
  }
}

export interface WalletRelayRequest {
  method?: string;
  /** The workspace that pays: its uuid. */
  org?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  contentType?: string;
  timeoutMs?: number;
}

export interface WalletRelayClient {
  /** The relay's base, e.g. `https://dougbot.app/api/wallet-relay/v1`. */
  readonly url: string;
  /** Registers lazily, again once on a 401. Returns the relay's answer whatever its status; throws only when the relay can't be reached. */
  request(path: string, init?: WalletRelayRequest): Promise<Response>;
  /** Where a WebSocket to the relay opens and the headers it needs (Bun's `new WebSocket(url, { headers })`). */
  socket(
    path: string,
    o: { org: string; query?: Record<string, string> },
  ): Promise<{ url: string; headers: Record<string, string> }>;
  /** `GET services`, kept five minutes; null while the relay can't be reached. */
  services(): Promise<WalletRelayServices | null>;
  /** The wallet service's own routes through the relay's passthrough, for `createZimMediaOver`. */
  transport(): ZimMediaTransport;
  /** Whether the relay answered the last time it was asked. */
  available(): boolean;
}

/** How long `services()` keeps the relay's answer. */
const SERVICES_TTL_MS = 5 * 60_000;

export function createWalletRelayClient(o: {
  url: string;
  credentials: WalletRelayCredentials;
  publicUrl: string;
  version: string;
  fetch?: typeof fetch;
  now?: () => number;
}): WalletRelayClient {
  const http = o.fetch ?? fetch;
  const base = o.url.replace(/\/+$/, "");
  const now = o.now ?? Date.now;
  const userAgent = `dougbot/${o.version}`;
  let registering: Promise<WalletRelayIdentity> | null = null;
  let known: WalletRelayIdentity | null = null;
  let answered = true;
  let services: { at: number; value: WalletRelayServices } | null = null;

  /** A relay that answered (any status below 500) is there; one that didn't, or failed on its side, is not. */
  const saw = (res: Response | null) => {
    answered = res !== null && res.status < 500;
  };

  function register(): Promise<WalletRelayIdentity> {
    if (registering) return registering;
    const pending = (async () => {
      let res: Response;
      try {
        res = await http(`${base}/instances`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", "user-agent": userAgent },
          body: JSON.stringify({ publicUrl: o.publicUrl, version: o.version }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        saw(null);
        throw new WalletRelayUnreachableError(error);
      }
      saw(res);
      if (!res.ok) throw await WalletRelayError.from(res);
      const body = (await res.json().catch(() => ({}))) as Partial<{ id: string; secret: string }>;
      if (typeof body.id !== "string" || typeof body.secret !== "string") {
        throw new WalletRelayError(
          "DougBot's wallet relay answered the registration without credentials",
          502,
          "bad_answer",
        );
      }
      const credentials = { instanceId: body.id, secret: body.secret };
      await o.credentials.save(credentials);
      known = credentials;
      return credentials;
    })().finally(() => {
      registering = null;
    });
    registering = pending;
    return pending;
  }

  async function current(): Promise<WalletRelayIdentity> {
    known = (await o.credentials.get()) ?? known;
    return known ?? (await register());
  }

  const authHeaders = (who: WalletRelayIdentity, org?: string): Record<string, string> => ({
    authorization: `Bearer ${who.instanceId}.${who.secret}`,
    "x-dougbot-public-url": o.publicUrl,
    "user-agent": userAgent,
    ...(org ? { "x-dougbot-org": org } : {}),
  });

  async function request(path: string, init: WalletRelayRequest = {}): Promise<Response> {
    let who = await current();
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await http(`${base}/${path.replace(/^\/+/, "")}`, {
          method: init.method ?? "GET",
          headers: {
            accept: "application/json",
            ...authHeaders(who, init.org),
            ...(init.body !== undefined ? { "content-type": init.contentType ?? "application/json" } : {}),
            ...init.headers,
          },
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
        });
      } catch (error) {
        saw(null);
        throw new WalletRelayUnreachableError(error);
      }
      saw(res);
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel().catch(() => undefined);
        await o.credentials.clear();
        known = null;
        who = await register();
        continue;
      }
      return res;
    }
  }

  return {
    url: base,
    request,
    available: () => answered,

    async socket(path, { org, query }) {
      const who = await current();
      const url = new URL(`${base}/${path.replace(/^\/+/, "")}`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
      return { url: url.toString(), headers: authHeaders(who, org) };
    },

    async services() {
      if (services && now() - services.at < SERVICES_TTL_MS) return services.value;
      try {
        const res = await request("services");
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return services?.value ?? null;
        }
        const body = (await res.json()) as Partial<WalletRelayServices>;
        const value: WalletRelayServices = {
          pricing: body.pricing ?? null,
          services: Array.isArray(body.services) ? body.services.filter((s) => typeof s?.id === "string") : [],
        };
        services = { at: now(), value };
        return value;
      } catch {
        return null;
      }
    },

    transport(): ZimMediaTransport {
      return async (method, path, body, contentType, timeoutMs = 30_000) => {
        let res: Response;
        try {
          res = await request(`wallet${path.startsWith("/") ? path : `/${path}`}`, {
            method,
            ...(body !== undefined ? { body, contentType: contentType ?? "application/json" } : {}),
            timeoutMs,
          });
        } catch (error) {
          if (error instanceof WalletRelayError) throw new ZimMediaError(error.message, error.status, error.code);
          throw new ZimMediaError("O serviço de mídia não respondeu.", 502);
        }
        if (!res.ok) throw await zimMediaRefusal(res);
        return res;
      };
    },
  };
}
