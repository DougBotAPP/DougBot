/**
 * One HTTP/1.1 request to a server on this computer's loopback, by a plain socket (`Host` is its own address, which it
 * answers). Where a program on a loopback port is asked "are you the server I think you are", the answer has to come
 * from that program alone: no proxy, no redirect, no cookie, nothing the network stack adds.
 */
import { connect } from "node:net";

/** The answer of `GET /api/health` and the like: the status and the body as text. */
export interface Answered {
  status: number;
  body: string;
}

/** A body is read up to this much. */
const READ_MAX = 4 * 1024 * 1024;

/** A chunked body, by bytes: chunk sizes count bytes, which may end inside a character. */
export function dechunk(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let rest = raw;
  for (;;) {
    const end = rest.indexOf("\r\n");
    if (end < 0) break;
    const size = rest.subarray(0, end).toString("latin1").split(";")[0]?.trim() ?? "";
    if (!/^[0-9a-fA-F]+$/.test(size)) break;
    const n = Number.parseInt(size, 16);
    const after = rest.subarray(end + 2);
    if (n === 0 || after.length < n) break;
    out.push(after.subarray(0, n));
    const next = after.subarray(n);
    rest = next.subarray(0, 2).toString("latin1") === "\r\n" ? next.subarray(2) : next;
  }
  return Buffer.concat(out);
}

/**
 * `method path` to `127.0.0.1:port`, waiting at most `readMs` for each read of the answer (and two seconds to
 * connect). Null when nothing answers or what answers isn't HTTP.
 */
export function httpWithin(
  port: number,
  method: string,
  path: string,
  body: unknown | null,
  readMs: number,
): Promise<Answered | null> {
  return new Promise((resolve) => {
    const payload = body === null || body === undefined ? "" : JSON.stringify(body);
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (answer: Answered | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(readTimer);
      socket.destroy();
      resolve(answer);
    };
    const parse = (): Answered | null => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf("\r\n\r\n");
      if (split < 0) return null;
      const head = raw.subarray(0, split).toString("utf8");
      const status = Number.parseInt(head.split(/\s+/)[1] ?? "", 10);
      if (!Number.isFinite(status)) return null;
      const rest = raw.subarray(split + 4);
      const chunked = head.split(/\r?\n/).some((line) => /^transfer-encoding:/i.test(line) && /chunked/i.test(line));
      return { status, body: (chunked ? dechunk(rest) : rest).toString("utf8") };
    };
    const connectTimer = setTimeout(() => finish(null), 2000);
    let readTimer = setTimeout(() => finish(null), 2000 + readMs);
    socket.once("connect", () => {
      clearTimeout(connectTimer);
      socket.write(
        `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nAccept: application/json\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
      );
      clearTimeout(readTimer);
      readTimer = setTimeout(() => finish(null), readMs);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      clearTimeout(readTimer);
      readTimer = setTimeout(() => finish(null), readMs);
      if (size > READ_MAX) finish(parse());
    });
    socket.once("end", () => finish(parse()));
    socket.once("error", () => finish(null));
    socket.once("close", () => finish(parse()));
  });
}

/** The server's own `GET /api/health` answer. */
export const http = (port: number, method: string, path: string, body: unknown | null = null) =>
  httpWithin(port, method, path, body, 15_000);

export async function healthy(port: number): Promise<boolean> {
  return (await http(port, "GET", "/api/health"))?.status === 200;
}
