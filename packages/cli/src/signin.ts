import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { askTokens, type Endpoints, type Fetch, type Tokens } from "./api";
import { CliError } from "./errors";
import type { Text } from "./text";

/**
 * Signing in: the server's own consent page in the browser (OAuth 2.1, PKCE, the answer back on a port of this
 * computer). Over SSH, where that port is another computer's, the person pastes the address the browser ended on.
 */

const LOGIN_MS = 15 * 60_000;

/** Opens a page in the person's browser; false where there is none (a server, an SSH session). */
export function openBrowser(url: string, env = process.env, platform: string = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (platform !== "darwin" && platform !== "win32" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  const [file, ...args] =
    platform === "darwin"
      ? ["open", url]
      : platform === "win32"
        ? ["rundll32", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  try {
    const child = spawn(file as string, args, { stdio: "ignore", detached: true });
    (child as unknown as EventEmitter).on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>DougBot</title><style>body{font:18px/1.5 system-ui;display:grid;place-content:center;min-height:90vh;margin:0 24px;text-align:center;color-scheme:light dark}h1{font-size:28px;margin:0 0 8px}p{margin:0;opacity:.7}</style><h1>${title}</h1><p>${body}</p>`;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

/** What the browser came back with. */
export function answerOf(address: string, state: string, issuer: string): { code: string } | { error: string } | null {
  let q: URLSearchParams;
  try {
    q = new URL(address.trim()).searchParams;
  } catch {
    return null;
  }
  // Another sign-in's answer, or one that isn't this server's (RFC 9207), is no answer to this one.
  if (q.get("state") !== state) return null;
  const iss = q.get("iss");
  if (iss && stripTrailingSlashes(iss) !== issuer) return null;
  const error = q.get("error");
  if (error) return { error };
  const code = q.get("code");
  return code ? { code } : null;
}

export interface SignInOptions {
  endpoints: Endpoints;
  fetch: Fetch;
  text: Text;
  /** Shows the address; `opened` when the browser was asked to open it. */
  show: (url: string, opened: boolean) => void;
  open?: (url: string) => boolean;
  /** A terminal a pasted address is read from, or null. */
  input: NodeJS.ReadStream | null;
  output: NodeJS.WriteStream;
}

export async function signIn(o: SignInOptions): Promise<Tokens & { clientId: string }> {
  const { endpoints, text } = o;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");

  let settle: (answer: { code: string } | { error: string }) => void = () => {};
  const answered = new Promise<{ code: string } | { error: string }>((resolve) => {
    settle = resolve;
  });
  const listener = createServer((req, res) => {
    const answer = req.url?.startsWith("/callback")
      ? answerOf(`http://127.0.0.1${req.url}`, state, endpoints.issuer)
      : null;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("connection", "close");
    if (!answer) {
      res.statusCode = 404;
      return void res.end();
    }
    res.end("code" in answer ? page(text.pageDone, text.pageDoneText) : page(text.pageRefused, text.pageRefusedText));
    settle(answer);
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const redirect = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/callback`;
  let lines: ReturnType<typeof createInterface> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const clientId = await register(endpoints, redirect, o.fetch);
    const url = `${endpoints.authorize}?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      scope: "read write",
      resource: `${endpoints.issuer}/mcp`,
    })}`;
    o.show(url, (o.open ?? openBrowser)(url));
    if (o.input) {
      lines = createInterface({ input: o.input, output: o.output, terminal: true });
      const events = lines as unknown as EventEmitter;
      events.on("SIGINT", () => process.exit(130));
      events.on("line", (line: string) => {
        const answer = answerOf(line, state, endpoints.issuer);
        if (answer) settle(answer);
        else if (line.trim()) o.output.write(`${text.badPaste}\n`);
      });
    }
    const answer = await Promise.race([
      answered,
      new Promise<{ error: string }>((resolve) => {
        timer = setTimeout(() => resolve({ error: "timeout" }), LOGIN_MS);
      }),
    ]);
    if ("error" in answer)
      throw new CliError(answer.error === "access_denied" ? "cli.login_refused" : "cli.login_failed", answer.error);
    const got = await askTokens(
      endpoints.token,
      {
        grant_type: "authorization_code",
        code: answer.code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirect,
      },
      o.fetch,
    );
    if ("error" in got) throw new CliError("cli.login_failed", got.error);
    return { ...got, clientId };
  } finally {
    clearTimeout(timer);
    lines?.close();
    o.input?.pause();
    listener.close();
    listener.closeAllConnections?.();
  }
}

async function register(endpoints: Endpoints, redirect: string, fetcher: Fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetcher(endpoints.register, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: `doug (${hostname().replace(/\.(local|lan|home)$/i, "")})`,
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CliError("cli.unreachable", endpoints.issuer);
  }
  const json = ((await res.json().catch(() => null)) ?? {}) as { client_id?: unknown; error?: unknown };
  if (typeof json.client_id !== "string") throw new CliError("cli.login_failed", String(json.error ?? res.status));
  return json.client_id;
}
