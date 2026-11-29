import { createServer, type Server, type Socket } from "node:net";
import type { EgressUpstream } from "./machine-protocol";
import { type MediaProxy, ZimMediaError, type ZimMediaProxy } from "./zim-media";

/**
 * The Zim Mídia service's fixed IP in memory, for tests (docs/adr/doug-0075-ip-fixo.md): each workspace's wallet has
 * `credits` (default 1000), the first month costs `monthlyCredits`, and `addresses` are the proxies it hands out in
 * turn (none left: 409 `none_available`).
 */
export function createFakeZimMediaProxy(
  options: {
    credits?: number;
    monthlyCredits?: number;
    addresses?: { protocol: "http" | "socks5"; host: string; port: number; username: string; password: string }[];
  } = {},
): ZimMediaProxy & {
  /** Every call, in order (`op orgId`). */
  calls: string[];
  credits: Map<string, number>;
  /** The service's next answer fails with this status, once. */
  failNext(status: number, code?: string): void;
} {
  const monthlyCredits = options.monthlyCredits ?? 500;
  const addresses = [
    ...(options.addresses ?? [
      { protocol: "http" as const, host: "br1.proxy.test", port: 8000, username: "zim-1", password: "secret-1" },
      { protocol: "socks5" as const, host: "br2.proxy.test", port: 1080, username: "zim-2", password: "secret-2" },
    ]),
  ];
  const state = new Map<string, { address: number; renewsAt: string }>();
  const credits = new Map<string, number>();
  const calls: string[] = [];
  let failure: { status: number; code?: string } | null = null;
  const used = () => new Set([...state.values()].map((s) => s.address));
  const free = () => addresses.findIndex((_, i) => !used().has(i));
  const view = (orgId: string, status?: MediaProxy["status"]): MediaProxy => {
    const s = state.get(orgId);
    const a = s ? addresses[s.address] : undefined;
    if (!s || !a) return { status: status ?? "off", monthlyCredits };
    return { status: "on", proxy: { ...a, country: "BR" }, monthlyCredits, renewsAt: s.renewsAt };
  };
  const step = (op: string, orgId: string) => {
    calls.push(`${op} ${orgId}`);
    const f = failure;
    failure = null;
    if (f) throw new ZimMediaError("fake failure", f.status, f.code);
  };
  return {
    calls,
    credits,
    failNext(status, code) {
      failure = { status, ...(code ? { code } : {}) };
    },
    async get(orgId) {
      step("get", orgId);
      return view(orgId);
    },
    async on(orgId) {
      step("on", orgId);
      if (state.has(orgId)) return view(orgId);
      const balance = credits.get(orgId) ?? options.credits ?? 1000;
      if (balance < monthlyCredits) throw new ZimMediaError("Sem créditos", 402, "no_credit", monthlyCredits, balance);
      const address = free();
      if (address < 0) throw new ZimMediaError("Sem IPs disponíveis", 409, "none_available");
      credits.set(orgId, balance - monthlyCredits);
      state.set(orgId, { address, renewsAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString() });
      return view(orgId);
    },
    async off(orgId) {
      step("off", orgId);
      state.delete(orgId);
      return view(orgId);
    },
    async replace(orgId, reason) {
      step(`replace${reason ? `:${reason}` : ""}`, orgId);
      const s = state.get(orgId);
      if (!s) return view(orgId);
      const address = free();
      if (address < 0) throw new ZimMediaError("Sem IPs disponíveis", 409, "none_available");
      state.set(orgId, { ...s, address });
      return view(orgId);
    },
  };
}

/** A residential proxy for tests: HTTP CONNECT or SOCKS5 with a password, tunnels to an echo that names the target. */
export function createFakeUpstreamProxy(protocol: "http" | "socks5", creds = { username: "zim", password: "s3cret" }) {
  const seen: { host: string; port: number }[] = [];
  let refuse = false;
  const clients = new Set<Socket>();
  const server: Server = createServer((client: Socket) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    let buf = Buffer.alloc(0);
    let stage = 0;
    const tunnel = (host: string, port: number, reply: Buffer, rest: Buffer) => {
      seen.push({ host, port });
      client.write(reply);
      client.removeAllListeners("data");
      // The "site": answers what it was asked, so the test reads its bytes back.
      client.on("data", (d: Buffer) => client.write(`${host}:${port} got ${d.toString()}`));
      if (rest.length) client.write(`${host}:${port} got ${rest.toString()}`);
    };
    client.on("error", () => undefined);
    client.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (refuse) return client.destroy();
      if (protocol === "http") {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buf.toString("latin1", 0, end);
        const m = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.1/.exec(head);
        const auth = /proxy-authorization: basic (\S+)/i.exec(head)?.[1];
        const ok = auth && Buffer.from(auth, "base64").toString() === `${creds.username}:${creds.password}`;
        if (!m || !ok) return void client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        return tunnel(m[1] as string, Number(m[2]), Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), buf.subarray(end + 4));
      }
      if (stage === 0 && buf.length >= 3) {
        if (!buf.subarray(2, 2 + (buf[1] as number)).includes(2)) return void client.end(Buffer.from([5, 0xff]));
        buf = buf.subarray(2 + (buf[1] as number));
        stage = 1;
        client.write(Buffer.from([5, 2]));
      }
      if (stage === 1 && buf.length >= 2) {
        const ul = buf[1] as number;
        if (buf.length < 3 + ul) return;
        const pl = buf[2 + ul] as number;
        if (buf.length < 3 + ul + pl) return;
        const user = buf.subarray(2, 2 + ul).toString();
        const pass = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (user !== creds.username || pass !== creds.password) return void client.end(Buffer.from([1, 1]));
        client.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buf.length >= 5) {
        const n = buf[4] as number;
        if (buf.length < 7 + n) return;
        const host = buf.subarray(5, 5 + n).toString();
        const port = buf.readUInt16BE(5 + n);
        stage = 3;
        tunnel(host, port, Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), buf.subarray(7 + n));
      }
    });
  });
  const ready = new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
  );
  return {
    seen,
    ready,
    refuse(on = true) {
      refuse = on;
    },
    async upstream(): Promise<EgressUpstream> {
      return { protocol, host: "127.0.0.1", port: await ready, ...creds };
    },
    close: () =>
      new Promise<void>((done) => {
        for (const c of clients) c.destroy();
        server.close(() => done());
      }),
  };
}
