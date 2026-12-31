import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect, createServer, isIP, type Server, type Socket } from "node:net";

/**
 * Isolated egress & control gateway for the Meeting Bot (docs/adr/doug-0126-meeting-bot.md).
 *
 * Bridges the three-network topology:
 *   dougbot --(meeting-control, internal)--> meeting-egress --(meeting-media, internal)--> meeting-bot
 *                                                  \--(egress net)--> internet / strict fixed IP
 *
 * - Control plane (`controlPort`, Bearer `bridgeKey`) manages per-session tunnels and reverse-proxies
 *   `/health` and `/v1/sessions/*` to `meeting-bot`, so `meeting-bot` never shares a network with `dougbot`.
 * - Proxy plane (`proxyPort`) enforces per-session Basic auth, SSRF guard (`isPublicIp`), allowed TCP ports
 *   (`80,443`), no 60 s idle timeout, and fail-closed `strict_upstream` (never silently falls back to direct).
 */

export interface EgressUpstream {
  protocol: "http" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface TunnelEntry {
  sessionId: string;
  mode: "direct" | "strict_upstream";
  proxyUser: string;
  proxyPass: string;
  expiresAtMs: number;
  upstream?: EgressUpstream | null;
}

export interface MeetingEgressOptions {
  bridgeKey: string;
  meetingBotUrl: string;
  controlHost?: string;
  controlPort?: number;
  proxyHost?: string;
  proxyPort?: number;
  allowedPorts?: Set<number>;
  /** ONLY for local CI fixture testing. Never enable in production. */
  allowLoopback?: boolean;
}

const HEAD_MAX = 64 * 1024;
const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX = 512;

export function isPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a >= 224) return false;
    return true;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return false;
    if (lower.startsWith("::ffff:")) return isPublicIp(lower.slice(7));
    if (lower.startsWith("fc") || lower.startsWith("fd")) return false;
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb"))
      return false;
    if (lower.startsWith("ff")) return false;
    return true;
  }
  return false;
}

export function encodeSocks5Addr(rawHost: string): Buffer {
  const host = rawHost.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family === 4) return Buffer.from([0x01, ...host.split(".").map(Number)]);
  if (family === 6) {
    const clean = host.split("%")[0] ?? host;
    const [left = "", right = ""] = clean.split("::");
    const l = left ? left.split(":").map((h) => Number.parseInt(h || "0", 16)) : [];
    const r = right ? right.split(":").map((h) => Number.parseInt(h || "0", 16)) : [];
    const fill = clean.includes("::") ? Math.max(0, 8 - l.length - r.length) : 0;
    const groups = [...l, ...Array<number>(fill).fill(0), ...r];
    const buf = Buffer.alloc(17);
    buf[0] = 0x04;
    for (let i = 0; i < 8; i++) buf.writeUInt16BE(groups[i] ?? 0, 1 + i * 2);
    return buf;
  }
  const b = Buffer.from(host, "latin1");
  return Buffer.concat([Buffer.from([0x03, b.length]), b]);
}

function dialSocks5(upstream: EgressUpstream, targetHost: string, targetPort: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: upstream.host, port: upstream.port });
    let stage: "greeting" | "auth" | "connect" = "greeting";
    let buf = Buffer.alloc(0);
    const fail = (err: Error) => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("socks5 timeout")), 15_000);
    sock.once("error", fail);
    sock.once("connect", () => {
      const hasAuth = Boolean(upstream.username || upstream.password);
      sock.write(hasAuth ? Buffer.from([0x05, 0x01, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });
    const sendConnect = () => {
      stage = "connect";
      const addr = encodeSocks5Addr(targetHost);
      const p = Buffer.alloc(2);
      p.writeUInt16BE(targetPort, 0);
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, p]));
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting" && buf.length >= 2) {
        const method = buf[1];
        buf = buf.subarray(2);
        if (method === 0x00) sendConnect();
        else if (method === 0x02) {
          stage = "auth";
          const u = Buffer.from(upstream.username ?? "", "utf8");
          const p = Buffer.from(upstream.password ?? "", "utf8");
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
        } else fail(new Error("socks5 unsupported auth"));
      } else if (stage === "auth" && buf.length >= 2) {
        const status = buf[1];
        buf = buf.subarray(2);
        if (status !== 0x00) return fail(new Error("socks5 auth rejected"));
        sendConnect();
      } else if (stage === "connect" && buf.length >= 4) {
        const rep = buf[1];
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) need = 10;
        else if (atyp === 0x04) need = 22;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          need = 7 + (buf[4] ?? 0);
        }
        if (buf.length < need) return;
        clearTimeout(timer);
        sock.off("data", onData);
        if (rep !== 0x00) return fail(new Error(`socks5 connect failed (${rep})`));
        const rest = buf.subarray(need);
        if (rest.length > 0) sock.unshift(rest);
        resolve(sock);
      }
    };
    sock.on("data", onData);
  });
}

function dialHttpUpstream(upstream: EgressUpstream, targetHost: string, targetPort: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: upstream.host, port: upstream.port });
    let buf = Buffer.alloc(0);
    const fail = (err: Error) => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("http upstream timeout")), 15_000);
    sock.once("error", fail);
    sock.once("connect", () => {
      const target = isIP(targetHost) === 6 ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
      const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
      if (upstream.username || upstream.password) {
        const token = Buffer.from(`${upstream.username ?? ""}:${upstream.password ?? ""}`).toString("base64");
        lines.push(`Proxy-Authorization: Basic ${token}`);
      }
      lines.push("", "");
      sock.write(lines.join("\r\n"));
    });
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      clearTimeout(timer);
      sock.off("data", onData);
      const status = buf.subarray(0, buf.indexOf("\r\n")).toString("latin1");
      if (!/^HTTP\/1\.[01]\s+200\b/.test(status)) return fail(new Error(`http upstream refused: ${status}`));
      const rest = buf.subarray(idx + 4);
      if (rest.length > 0) sock.unshift(rest);
      resolve(sock);
    };
    sock.on("data", onData);
  });
}

function parseTarget(method: string, rawTarget: string): { host: string; port: number; path?: string } | null {
  if (method === "CONNECT") {
    const m = /^\[?([^\]\s]+?)\]?:(\d{1,5})$/.exec(rawTarget);
    if (!m?.[1] || !m[2]) return null;
    return { host: m[1].toLowerCase(), port: Number(m[2]) };
  }
  try {
    const u = new URL(rawTarget);
    if (u.protocol !== "http:") return null;
    return {
      host: u.hostname.replace(/^\[|\]$/g, "").toLowerCase(),
      port: u.port ? Number(u.port) : 80,
      path: `${u.pathname}${u.search}`,
    };
  } catch {
    return null;
  }
}

// An allowlist of complete operations, including their query parameters. Tunnels are local.
function bodyLimit(method: string, url: URL): number | null {
  const { pathname, search } = url;
  if (method === "GET" && pathname === "/health" && !search) return 0;
  const v1 = /^\/v1\/sessions\/[\w-]{1,128}(?:\/(feed|ack|leave|audio\/\d+))?$/.exec(pathname);
  if (v1) {
    if (
      v1[1] === "feed" &&
      method === "GET" &&
      [...url.searchParams].every(([k, v]) => /^(after|wait)$/.test(k) && /^\d+$/.test(v))
    )
      return 0;
    if (search) return null;
    if (method === "GET" && v1[1]?.startsWith("audio/")) return 0;
    if ((!v1[1] && method === "PUT") || (method === "POST" && (v1[1] === "ack" || v1[1] === "leave"))) return 65536;
    if (!v1[1] && method === "DELETE") return 0;
    return null;
  }
  if (method === "GET" && !search && /^\/v2\/sessions\/[\w-]{1,128}\/media$/.test(pathname)) return 0;
  const v2 = /^\/v2\/sessions\/[\w-]{1,128}\/(speech|screen)\/[\w-]{1,128}(?:\/(pcm|frame)\/\d{1,15})?$/.exec(pathname);
  if (!v2) return null;
  if (!v2[2]) return search ? null : method === "PUT" ? 2048 : method === "DELETE" ? 0 : null;
  if (method !== "PUT") return null;
  if (v2[1] === "speech") return v2[2] === "pcm" && /^(\?final=[01])?$/.test(search) ? 16384 : null;
  return /^(\?ptsMs=\d{1,15})?$/.test(search) ? (v2[2] === "frame" ? 262144 : 16384) : null;
}

export async function readCappedBody(req: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const rawLen = req.headers.get("content-length");
  const declared = rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : null;
  if (declared !== null ? declared > limit : Number(rawLen) > limit) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  let first: Uint8Array<ArrayBuffer> | null = null;
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (bytes) return bytes.subarray(0, length);
        return first ?? new Uint8Array();
      }
      if (value.byteLength === 0) continue;
      if (length + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      if (!first && !bytes) {
        first = value as Uint8Array<ArrayBuffer>;
        length = value.byteLength;
        continue;
      }
      if (!bytes) {
        const cap = Math.min(
          limit,
          Math.max(declared !== null && declared > 0 ? declared : 4096, length + value.byteLength),
        );
        bytes = new Uint8Array(cap);
        bytes.set(first!, 0);
        first = null;
      } else if (length + value.byteLength > bytes.byteLength) {
        const nextCap = Math.min(limit, Math.max(bytes.byteLength * 2, length + value.byteLength));
        const grown = new Uint8Array(nextCap);
        grown.set(bytes.subarray(0, length), 0);
        bytes = grown;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function startMeetingEgress(options: MeetingEgressOptions) {
  const allowedPorts = options.allowedPorts ?? new Set([80, 443]);
  const botBase = options.meetingBotUrl.replace(/\/+$/, "");
  const expectedBearer = Buffer.from(`Bearer ${options.bridgeKey}`);
  const tunnels = new Map<string, TunnelEntry>();
  const openSockets = new Set<Socket>();
  const dnsCache = new Map<string, { ip: string; exp: number }>();

  const resolveHost = async (host: string): Promise<string> => {
    const now = Date.now();
    const cached = dnsCache.get(host);
    if (cached && cached.exp > now) return cached.ip;
    const ip = (await lookup(host, { all: false })).address;
    if (dnsCache.size >= DNS_CACHE_MAX) {
      for (const [k, v] of dnsCache) {
        if (v.exp <= now) dnsCache.delete(k);
      }
      if (dnsCache.size >= DNS_CACHE_MAX) {
        const oldest = dnsCache.keys().next().value;
        if (oldest !== undefined) dnsCache.delete(oldest);
      }
    }
    dnsCache.set(host, { ip, exp: now + DNS_CACHE_TTL_MS });
    return ip;
  };

  const isAuthorizedControl = (authHeader: string | null): boolean => {
    if (!authHeader) return false;
    const got = Buffer.from(authHeader);
    return got.length === expectedBearer.length && timingSafeEqual(got, expectedBearer);
  };

  const matchTunnel = (proxyAuth: string | null): TunnelEntry | null => {
    const basic = proxyAuth ? /^basic\s+(\S+)$/i.exec(proxyAuth)?.[1] : undefined;
    if (!basic) return null;
    const decoded = Buffer.from(basic, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return null;
    const user = decoded.slice(0, colon);
    const pass = Buffer.from(decoded.slice(colon + 1));
    const now = Date.now();
    for (const entry of tunnels.values()) {
      if (entry.expiresAtMs < now) continue;
      if (entry.proxyUser !== user) continue;
      const expected = Buffer.from(entry.proxyPass);
      if (pass.length === expected.length && timingSafeEqual(pass, expected)) return entry;
    }
    return null;
  };

  const replyHttp = (socket: Socket, status: string, extra: string[] = []) => {
    socket.end([`HTTP/1.1 ${status}`, ...extra, "Content-Length: 0", "Connection: close", "", ""].join("\r\n"));
  };

  const proxyServer: Server = createServer((client) => {
    openSockets.add(client);
    client.once("close", () => openSockets.delete(client));
    // No 60 s idle timeout: quiet WebRTC/signaling connections stay alive for up to 4 h.
    client.setKeepAlive(true, 30_000);
    client.on("error", () => client.destroy());

    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > HEAD_MAX) {
        client.off("data", onData);
        replyHttp(client, "431 Request Header Fields Too Large");
        return;
      }
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.off("data", onData);
      client.pause();
      const lines = buf.subarray(0, end).toString("latin1").split("\r\n");
      const rest = buf.subarray(end + 4);
      void handleProxy(client, lines, rest);
    };
    client.on("data", onData);
  });

  async function handleProxy(client: Socket, lines: string[], rest: Buffer) {
    const [method = "", rawTarget = ""] = (lines[0] ?? "").split(" ");
    const proxyAuthLine = lines.find((l) => l.toLowerCase().startsWith("proxy-authorization:"));
    const proxyAuth = proxyAuthLine ? proxyAuthLine.slice("proxy-authorization:".length).trim() : null;
    const tunnel = matchTunnel(proxyAuth);
    if (!tunnel) {
      replyHttp(client, "407 Proxy Authentication Required", ['Proxy-Authenticate: Basic realm="meeting-egress"']);
      return;
    }
    const target = parseTarget(method, rawTarget);
    if (!target) return replyHttp(client, "400 Bad Request");
    if (!allowedPorts.has(target.port)) return replyHttp(client, "403 Forbidden");

    let resolvedIp = target.host;
    if (!isIP(target.host)) {
      try {
        resolvedIp = await resolveHost(target.host);
      } catch {
        return replyHttp(client, "502 Bad Gateway");
      }
    }
    const isLoopback = resolvedIp === "127.0.0.1" || resolvedIp === "::1";
    if (!isPublicIp(resolvedIp) && !(options.allowLoopback && isLoopback)) {
      return replyHttp(client, "403 Forbidden");
    }

    let remote: Socket;
    try {
      if (tunnel.mode === "strict_upstream") {
        if (!tunnel.upstream) throw new Error("strict_upstream missing upstream");
        // Fail-closed: never fall back to direct!
        remote =
          tunnel.upstream.protocol === "socks5"
            ? await dialSocks5(tunnel.upstream, target.host, target.port)
            : await dialHttpUpstream(tunnel.upstream, target.host, target.port);
      } else {
        remote = await new Promise<Socket>((resolve, reject) => {
          const s = connect({ host: resolvedIp, port: target.port });
          const timer = setTimeout(() => {
            s.destroy();
            reject(new Error("direct connect timeout"));
          }, 15_000);
          s.once("error", (e) => {
            clearTimeout(timer);
            reject(e);
          });
          s.once("connect", () => {
            clearTimeout(timer);
            resolve(s);
          });
        });
      }
    } catch {
      return replyHttp(client, "502 Bad Gateway");
    }

    remote.setKeepAlive(true, 30_000);
    openSockets.add(remote);
    remote.once("close", () => openSockets.delete(remote));
    const closeBoth = () => {
      client.destroy();
      remote.destroy();
    };
    client.once("close", closeBoth);
    remote.once("close", closeBoth);
    remote.once("error", closeBoth);

    if (method === "CONNECT") {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    } else {
      const [reqLine = "", ...hdrs] = lines;
      const [m, , ver = "HTTP/1.1"] = reqLine.split(" ");
      const kept = hdrs.filter((h) => !/^(proxy-authorization|proxy-connection):/i.test(h));
      remote.write([`${m} ${target.path || "/"} ${ver}`, ...kept, "", ""].join("\r\n"));
    }
    if (rest.length > 0) remote.write(rest);
    client.on("data", (c: Buffer) => {
      if (!remote.write(c)) client.pause();
    });
    remote.on("drain", () => client.resume());
    remote.on("data", (c: Buffer) => {
      if (!client.write(c)) remote.pause();
    });
    client.on("drain", () => remote.resume());
    client.resume();
  }

  await new Promise<void>((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(options.proxyPort ?? 0, options.proxyHost ?? "0.0.0.0", () => resolve());
  });
  const proxyAddr = proxyServer.address();
  const proxyPort = typeof proxyAddr === "object" && proxyAddr ? proxyAddr.port : 0;

  // Control plane HTTP server (meeting-control network only)
  const controlServer = Bun.serve({
    hostname: options.controlHost ?? "0.0.0.0",
    port: options.controlPort ?? 0,
    // Past the longest feed wait (25 s) and its own timeout to the bot: Bun's 10 s would cut a quiet call's pull.
    idleTimeout: 60,
    async fetch(req) {
      if (!isAuthorizedControl(req.headers.get("authorization"))) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const url = new URL(req.url);
      const tunnelMatch = !url.search ? /^\/v1\/tunnels\/([\w-]{1,128})$/.exec(url.pathname) : null;
      const limit = tunnelMatch ? (req.method === "PUT" ? 65536 : 0) : bodyLimit(req.method, url);
      if (limit === null) return Response.json({ error: "not_found" }, { status: 404 });
      const bytes = await readCappedBody(req, limit).catch(() => undefined);
      if (bytes === null) return Response.json({ error: "oversized" }, { status: 413 });
      if (!bytes) return Response.json({ error: "bad_request" }, { status: 400 });
      if (tunnelMatch?.[1]) {
        const sessionId = decodeURIComponent(tunnelMatch[1]);
        if (req.method === "PUT") {
          const body = (await new Response(bytes).json().catch(() => null)) as {
            mode?: "direct" | "strict_upstream";
            proxyUser?: string;
            proxyPass?: string;
            ttlSec?: number;
            upstream?: EgressUpstream | null;
          } | null;
          if (!body?.proxyUser || !body?.proxyPass) {
            return Response.json({ error: "invalid_tunnel" }, { status: 400 });
          }
          const ttlSec = Math.max(60, Math.min(24 * 3600, Number(body.ttlSec ?? 15_300)));
          tunnels.set(sessionId, {
            sessionId,
            mode: body.mode === "strict_upstream" ? "strict_upstream" : "direct",
            proxyUser: body.proxyUser,
            proxyPass: body.proxyPass,
            expiresAtMs: Date.now() + ttlSec * 1000,
            upstream: body.upstream ?? null,
          });
          return Response.json({ ok: true });
        }
        if (req.method === "DELETE") {
          tunnels.delete(sessionId);
          return Response.json({ ok: true });
        }
        return Response.json({ error: "method_not_allowed" }, { status: 405 });
      }

      const headers = new Headers();
      for (const name of ["content-type", "x-meeting-boot-id", "x-meeting-epoch"]) {
        const value = req.headers.get(name);
        if (value) headers.set(name, value);
      }
      try {
        const upstreamRes = await fetch(`${botBase}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          body: bytes.length ? bytes : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(
            url.pathname.endsWith("/feed") && url.pathname.startsWith("/v1/")
              ? 35_000
              : url.pathname.endsWith("/leave") || req.method === "DELETE"
                ? 15_000
                : 5_000,
          ),
        });
        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          headers: { "content-type": upstreamRes.headers.get("content-type") ?? "application/json" },
        });
      } catch {
        return Response.json({ error: "meeting_bot_unreachable" }, { status: 502 });
      }
    },
  });

  return {
    controlPort: controlServer.port!,
    proxyPort,
    close: async () => {
      controlServer.stop(true);
      dnsCache.clear();
      for (const s of openSockets) s.destroy();
      openSockets.clear();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    },
  };
}
