import { type Socket, connect as tcpConnect } from "node:net";
import type { EgressUpstream } from "./machine-protocol";

/**
 * One tunnel to `target` through a residential proxy (docs/adr/doug-0075-ip-fixo.md): HTTP `CONNECT` with Basic
 * credentials, or SOCKS5 with username and password (RFC 1928, RFC 1929), the name resolved by the proxy so sites see
 * its country's answers. Resolves with the socket once the tunnel carries bytes; rejects otherwise. Its credentials
 * are never in an error's message.
 */
export function dialUpstream(
  upstream: EgressUpstream,
  target: { host: string; port: number },
  options: { connect?: (host: string, port: number) => Socket; timeoutMs?: number } = {},
): Promise<Socket> {
  const socket = (options.connect ?? ((host, port) => tcpConnect({ host, port })))(upstream.host, upstream.port);
  return new Promise<Socket>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    const fail = (why: string) => {
      cleanup();
      socket.destroy();
      reject(new UpstreamError(why));
    };
    const timer = setTimeout(() => fail("the fixed IP's proxy didn't answer in time"), options.timeoutMs ?? 10_000);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const done = (rest: Buffer) => {
      cleanup();
      socket.pause();
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    const onError = () => fail("the fixed IP's proxy is unreachable");
    const onClose = () => fail("the fixed IP's proxy closed the connection");
    const hostBytes = Buffer.from(target.host.replace(/^\[|\]$/g, ""), "latin1");
    const port = Buffer.from([target.port >> 8, target.port & 0xff]);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (upstream.protocol === "http") {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buf.length > 8192) fail("the fixed IP's proxy answered too much");
          return;
        }
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(buf.toString("latin1", 0, Math.min(end, 64)))?.[1];
        if (status !== "200") return fail(`the fixed IP's proxy refused (${status ?? "no status"})`);
        return done(buf.subarray(end + 4));
      }
      // SOCKS5: the method, then the credentials' answer, then the request's.
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 2) return fail("the fixed IP's proxy takes no password");
        buf = buf.subarray(2);
        stage = 1;
        const user = Buffer.from(upstream.username, "utf8");
        const pass = Buffer.from(upstream.password, "utf8");
        socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        if (buf[1] !== 0) return fail("the fixed IP's proxy refused its credentials");
        buf = buf.subarray(2);
        stage = 2;
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostBytes.length]), hostBytes, port]));
      }
      if (stage === 2) {
        if (buf.length < 5) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail(`the fixed IP's proxy couldn't reach the site (${buf[1]})`);
        const atyp = buf[3];
        const length = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? 7 + (buf[4] as number) : -1;
        if (length < 0) return fail("the fixed IP's proxy answered something else");
        if (buf.length < length) return;
        return done(buf.subarray(length));
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.once("connect", () => {
      if (upstream.protocol === "http") {
        const at = target.host.includes(":") ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;
        const basic = Buffer.from(`${upstream.username}:${upstream.password}`, "utf8").toString("base64");
        socket.write(`CONNECT ${at} HTTP/1.1\r\nHost: ${at}\r\nProxy-Authorization: Basic ${basic}\r\n\r\n`);
      } else socket.write(Buffer.from([5, 1, 2]));
    });
  });
}

/** Why a tunnel through the fixed IP didn't open; its message names no credential. */
export class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamError";
  }
}

/**
 * Counts the fixed IP's failures in a row (a success starts again): at `limit`, `onFailing` once, then not again for
 * `quietMs`. The server asks for another address then (`replace` with `unreachable`).
 */
export function upstreamFailures(o: { limit?: number; quietMs?: number; onFailing: () => void; now?: () => number }) {
  const limit = o.limit ?? 3;
  const now = o.now ?? Date.now;
  let row = 0;
  let quietUntil = 0;
  return {
    ok() {
      row = 0;
    },
    failed() {
      row++;
      if (row < limit || now() < quietUntil) return;
      row = 0;
      quietUntil = now() + (o.quietMs ?? 10 * 60_000);
      o.onFailing();
    },
  };
}
