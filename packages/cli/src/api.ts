import { CliError } from "./errors";
import type { SignIn, Store } from "./store";

/**
 * The server, as any AI app reaches it (ADR 0119, docs/adr/doug-0220-local-folder-and-cli.md): one tool call per
 * request on `/mcp`, with the connection the person allowed. The access token is renewed here, by itself.
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface Endpoints {
  issuer: string;
  authorize: string;
  token: string;
  register: string;
  revoke: string | null;
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/** What a person types as their server, as an address: `dougbot.app` is https, `localhost:3000` http. */
export function serverUrl(typed: string): string {
  const text = typed.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new CliError("cli.bad_server", text, undefined, 2);
  }
  if (!/^https?:\/\//i.test(text) && LOOPBACK.test(url.hostname)) url.protocol = "http:";
  return url.origin;
}

export async function discover(server: string, fetcher: Fetch): Promise<Endpoints> {
  let res: Response;
  try {
    res = await fetcher(`${server}/.well-known/oauth-authorization-server`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new CliError("cli.unreachable", server);
  }
  const found = res.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
  if (!res.ok) await res.body?.cancel().catch(() => {});
  const at = (key: string) => (typeof found?.[key] === "string" ? (found[key] as string) : null);
  const issuer = at("issuer");
  const [authorize, token, register] = ["authorization_endpoint", "token_endpoint", "registration_endpoint"].map(at);
  if (!issuer || !authorize || !token || !register) throw new CliError("cli.not_dougbot", server);
  const own = [authorize, token, register].every((url) => new URL(url).origin === new URL(issuer).origin);
  if (!own) throw new CliError("cli.not_dougbot", server);
  return { issuer: new URL(issuer).origin, authorize, token, register, revoke: at("revocation_endpoint") };
}

export interface Tokens {
  access: string;
  refresh?: string;
  expiresAt?: number;
}

/** The token endpoint's answer, or the OAuth error it gives. */
export async function askTokens(
  url: string,
  form: Record<string, string>,
  fetcher: Fetch,
): Promise<Tokens | { error: string }> {
  let res: Response;
  try {
    res = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CliError("cli.unreachable", new URL(url).origin);
  }
  const json = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!res.ok || typeof json.access_token !== "string")
    return { error: typeof json.error === "string" ? json.error : `http_${res.status}` };
  return {
    access: json.access_token,
    ...(typeof json.refresh_token === "string" ? { refresh: json.refresh_token } : {}),
    ...(typeof json.expires_in === "number" ? { expiresAt: Date.now() + json.expires_in * 1000 } : {}),
  };
}

export interface ToolRefusal {
  code: string;
  params: Record<string, unknown>;
}

/** A tool's own refusal: the server's words, and the code the command words it by. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly refusal: ToolRefusal | null,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A renewal starts this long before the token ends. */
const EARLY_MS = 60_000;

export interface ClientOptions {
  store: Store;
  signIn: SignIn;
  /** False for a token of the environment, which no file keeps. */
  kept: boolean;
  fetch?: Fetch;
  wait?: (ms: number) => Promise<unknown>;
}

export function createClient({ store, signIn, kept, fetch: fetcher = fetch, wait = sleep }: ClientOptions) {
  let now = signIn;
  let ids = 0;

  const signedOut = () => new CliError("cli.signed_out", now.server, undefined, 3);

  async function renew(): Promise<void> {
    // Another `doug` may have renewed it already: its token is the good one.
    const stored = kept ? store.read().signIn : undefined;
    if (stored && stored.server === now.server && stored.access !== now.access) {
      now = stored;
      return;
    }
    if (!now.refresh || !now.clientId) throw signedOut();
    const got = await askTokens(
      `${now.server}/api/oauth/token`,
      { grant_type: "refresh_token", refresh_token: now.refresh, client_id: now.clientId },
      fetcher,
    );
    if ("error" in got) {
      if (got.error === "invalid_grant" || got.error === "invalid_client") throw signedOut();
      throw new CliError("cli.server_error", got.error);
    }
    now = { ...now, ...got };
    if (kept) store.update((s) => ({ ...s, signIn: now }));
  }

  /** One tool call. A read is asked again when the server doesn't answer; what changes something never is. */
  async function call<T>(name: string, args: Record<string, unknown>, options: { read?: boolean } = {}): Promise<T> {
    if (now.expiresAt && now.expiresAt - EARLY_MS < Date.now()) await renew();
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const again = options.read === true && attempt < 4;
      let res: Response;
      try {
        res = await fetcher(`${now.server}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${now.access}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++ids,
            method: "tools/call",
            params: { name, arguments: args },
          }),
          signal: AbortSignal.timeout(options.read ? 70_000 : 180_000),
        });
      } catch {
        if (!again) throw new CliError(options.read ? "cli.unreachable" : "cli.unanswered", now.server);
        await wait(1_000 * 2 ** attempt);
        continue;
      }
      if (res.status === 401) {
        await res.body?.cancel().catch(() => {});
        if (renewed) throw signedOut();
        renewed = true;
        await renew();
        continue;
      }
      if (res.status === 429 && attempt < 4) {
        await res.body?.cancel().catch(() => {});
        await wait(Math.min(Number(res.headers.get("retry-after")) || 5, 60) * 1_000);
        continue;
      }
      if (res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        if (!again) throw new CliError(options.read ? "cli.unreachable" : "cli.unanswered", now.server);
        await wait(1_000 * 2 ** attempt);
        continue;
      }
      return read<T>(name, res);
    }
  }

  async function read<T>(name: string, res: Response): Promise<T> {
    type Rpc = {
      error?: { code: number; message: string };
      result?: {
        isError?: boolean;
        content?: { text?: string }[];
        structuredContent?: unknown;
        _meta?: Record<string, unknown>;
      };
    };
    const rpc = (await res.json().catch(() => null)) as Rpc | null;
    if (rpc?.error) {
      // A tool this connection isn't offered: a server with no DEV area yet, or a sign-in that only reads.
      if (/tool .*(not found|disabled)|unknown tool/i.test(rpc.error.message)) throw new CliError("cli.no_tool", name);
      throw new CliError("cli.server_error", rpc.error.message);
    }
    if (!rpc?.result) throw new CliError("cli.server_error", `HTTP ${res.status}`);
    const text = rpc.result.content?.[0]?.text ?? "";
    if (rpc.result.isError) {
      if (/tool .*(not found|disabled)/i.test(text)) throw new CliError("cli.no_tool", name);
      const refusal = rpc.result._meta?.["dougbot/error"];
      throw new ToolError(messageOf(text), refusal ? (refusal as ToolRefusal) : null);
    }
    return (rpc.result.structuredContent ?? JSON.parse(text)) as T;
  }

  return { call, server: now.server, workspace: () => now.workspace };
}
export type Client = ReturnType<typeof createClient>;

/** A refusal's sentence, without the facts the server puts after it for a model to read. */
const messageOf = (text: string) => text.replace(/ \{"[\s\S]*\}$/, "");
