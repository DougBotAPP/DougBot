/**
 * A stand-in for DougBot's mail relay (`/api/agent-mail-relay/v1`) on a local `Bun.serve`, for tests that need the
 * client's real HTTP path (timeouts, 401s, retries) without the relay's server. It keeps what the real relay keeps that
 * these tests look at: installations and their secrets, workspace parts and addresses (one holder each), and one send
 * per installation and idempotency key (the real relay passes the key on to its email sender, which sends it once).
 * Knobs: `failAuth` answers the next N authenticated requests 401, `sendDelayMs` answers a send late (after it is
 * recorded, as a relay that sent but answered after the client gave up), `sends` is what `GET /info` says, `blocked`
 * cuts every installation off (403 `blocked`), `sendAnswer` replaces the body of a send's 200.
 */
export interface RelaySim {
  url: string;
  domain: string;
  /** Messages the relay sent, once per installation and key. */
  delivered: {
    instanceId: string;
    fromAddress: string;
    fromName?: string;
    to: string[];
    subject: string;
    key: string;
  }[];
  /** Every `POST /send` that reached the relay, duplicates included. */
  sendCalls: number;
  /** Bodies of `POST /instances`. */
  registrations: Record<string, unknown>[];
  installations: Map<string, string>;
  /** Address → installation that holds it. */
  addresses: Map<string, string>;
  failAuth: number;
  sendDelayMs: number;
  sends: boolean;
  blocked: boolean;
  sendAnswer: unknown;
  /** Paths of every authenticated request, with the status answered. */
  log: string[];
  stop(): void;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refuse = (status: number, code: string, message: string) => json(status, { error: { code, message } });

export function startRelaySim(options: { domain?: string } = {}): RelaySim {
  const domain = options.domain ?? "relay.test";
  const workspaces = new Map<string, string>(); // `${instanceId}|${orgId}` → part
  const sentKeys = new Map<string, string>(); // `${instanceId}:${key}` → id
  const sim: RelaySim = {
    url: "",
    domain,
    delivered: [],
    sendCalls: 0,
    registrations: [],
    installations: new Map(),
    addresses: new Map(),
    failAuth: 0,
    sendDelayMs: 0,
    sends: true,
    blocked: false,
    sendAnswer: undefined,
    log: [],
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/v1/, "");
      const body = req.method === "GET" ? {} : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
      if (req.method === "POST" && path === "/instances") {
        sim.registrations.push(body);
        const instanceId = crypto.randomUUID();
        const secret = `s-${crypto.randomUUID()}`;
        sim.installations.set(instanceId, secret);
        return json(201, { instanceId, secret });
      }
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      const dot = token.indexOf(".");
      const instanceId = token.slice(0, dot);
      const known = sim.installations.get(instanceId) === token.slice(dot + 1);
      if (sim.failAuth > 0 || !known) {
        if (sim.failAuth > 0) sim.failAuth--;
        sim.log.push(`${req.method} ${path} 401`);
        return refuse(401, "unauthorized", "Unknown installation or wrong secret");
      }
      sim.log.push(`${req.method} ${path}`);
      if (sim.blocked) return refuse(403, "blocked", "This installation is cut off from DougBot's mail relay");
      if (req.method === "GET" && path === "/info") return json(200, { domain, sends: sim.sends });
      if (req.method === "GET" && path === "/inbox") return json(200, { messages: [] });
      if (req.method === "POST" && path === "/workspaces/claim") {
        const key = `${instanceId}|${body.orgId}`;
        const part = workspaces.get(key) ?? String(body.preferred || body.name || "w").replace(/[^a-z0-9]/gi, "");
        const holder = [...workspaces].find(([k, p]) => p === part.toLowerCase() && k !== key);
        if (holder) return refuse(409, "workspace_taken", "No free workspace part for this name");
        if (body.make !== false) workspaces.set(key, part.toLowerCase());
        return json(200, { workspacePart: part.toLowerCase(), reserved: body.make !== false });
      }
      if (req.method === "POST" && path === "/addresses/claim") {
        const address = String(body.address).toLowerCase();
        const holder = sim.addresses.get(address);
        if (holder && holder !== instanceId) return refuse(409, "address_taken", "That address is taken");
        sim.addresses.set(address, instanceId);
        return json(200, { address, created: !holder });
      }
      if (req.method === "POST" && path === "/addresses/reconcile") {
        const listed = (body.addresses as { address: string }[]).map((a) => a.address.toLowerCase());
        const out = { released: [] as string[], claimed: [] as string[], conflicts: [] as string[] };
        for (const [address, holder] of sim.addresses)
          if (holder === instanceId && !listed.includes(address)) {
            sim.addresses.delete(address);
            out.released.push(address);
          }
        for (const address of listed) {
          const holder = sim.addresses.get(address);
          if (holder === instanceId) continue;
          if (holder) out.conflicts.push(address);
          else {
            sim.addresses.set(address, instanceId);
            out.claimed.push(address);
          }
        }
        return json(200, out);
      }
      if (req.method === "POST" && path === "/send") {
        sim.sendCalls++;
        const fromAddress = String(body.fromAddress);
        // In the real relay's order: the body's shape first (400), then the address (403), then whether it sends.
        if (typeof body.fromName === "string" && /[\r\n"\\<>]/.test(body.fromName))
          return refuse(400, "invalid_request", "a plain name");
        if (sim.addresses.get(fromAddress) !== instanceId || fromAddress !== fromAddress.toLowerCase())
          return refuse(403, "not_your_address", "This installation doesn't hold that address");
        if (!sim.sends) return refuse(503, "not_sending", "DougBot's mail relay doesn't send email right now");
        const key = `${instanceId}:${body.idempotencyKey}`;
        let id = sentKeys.get(key);
        if (!id) {
          id = crypto.randomUUID();
          sentKeys.set(key, id);
          sim.delivered.push({
            instanceId,
            fromAddress,
            ...(typeof body.fromName === "string" ? { fromName: body.fromName } : {}),
            to: body.to as string[],
            subject: String(body.subject),
            key: String(body.idempotencyKey),
          });
        }
        if (sim.sendDelayMs > 0) await Bun.sleep(sim.sendDelayMs);
        return json(200, sim.sendAnswer === undefined ? { id } : sim.sendAnswer);
      }
      return refuse(404, "not_found", "Route not found");
    },
  });
  sim.url = `http://127.0.0.1:${server.port}/v1`;
  return sim;
}
