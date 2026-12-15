import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The installer against a Cloudflare of our own: a `curl` first in the PATH that keeps the account in a file and
// writes down every call. Nothing here reaches the network.

const here = import.meta.dir;
const TOKEN = "test-token-never-shown";
const TUNNEL = "11111111-2222-3333-4444-555555555555";
const TARGET = `${TUNNEL}.cfargotunnel.com`;

interface Rule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: object;
}
interface Account {
  zones: { id: string; name: string }[];
  tunnels: { id: string; name: string; config_src: string }[];
  config: { ingress?: Rule[]; "warp-routing"?: { enabled: boolean } } | null;
  records: { id: string; type: string; name: string; content: string; proxied: boolean }[];
  /** `METHOD path` answered with an error. */
  refuse?: string;
}

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "apps-domain-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin", "curl"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const method = args[args.indexOf("-X") + 1];
const url = new URL(args.find((a) => a.startsWith("https://")));
const data = args.includes("--data") ? JSON.parse(args[args.indexOf("--data") + 1]) : null;
const auth = fs.readFileSync(0, "utf8");
const path = url.pathname.replace("/client/v4", "");
const file = process.env.FAKE_ACCOUNT;
const s = JSON.parse(fs.readFileSync(file, "utf8"));
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ method, path, data, args, auth: auth.includes(process.env.CLOUDFLARE_API_TOKEN) }) + "\\n");
const say = (result) => { process.stdout.write(JSON.stringify({ success: true, result })); process.exit(0); };
if (url.hostname !== "api.cloudflare.com") process.exit(7);
if (s.refuse === method + " " + path) { process.stdout.write(JSON.stringify({ success: false, errors: [{ message: "no permission" }] })); process.exit(0); }
if (path === "/zones") say(s.zones.filter((z) => z.name === url.searchParams.get("name")));
if (path === "/accounts/acc1/cfd_tunnel") say(s.tunnels);
if (path.endsWith("/configurations")) {
  if (method === "PUT") { s.config = data.config; fs.writeFileSync(file, JSON.stringify(s)); }
  say({ config: s.config });
}
if (path.startsWith("/zones/z1/dns_records")) {
  if (method === "GET") say(s.records.filter((r) => r.name === url.searchParams.get("name")));
  const id = path.split("/")[4];
  s.records = [...s.records.filter((r) => r.id !== id), { id: id ?? "new", ...data }];
  fs.writeFileSync(file, JSON.stringify(s));
  say(data);
}
process.exit(22);
`,
  );
  chmodSync(join(dir, "bin", "curl"), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const account = (extra: Partial<Account> = {}): Account => ({
  zones: [{ id: "z1", name: "example.net" }],
  tunnels: [
    { id: TUNNEL, name: "my-tunnel", config_src: "cloudflare" },
    { id: "other", name: "other", config_src: "cloudflare" },
  ],
  config: {
    ingress: [
      { hostname: "chat.example.com", service: "http://localhost:3000", originRequest: { noTLSVerify: true } },
      { service: "http_status:404" },
    ],
    "warp-routing": { enabled: false },
  },
  records: [],
  ...extra,
});

let n = 0;
async function install(state: Account, ...args: string[]) {
  const [file, log] = [join(dir, `account-${++n}.json`), join(dir, `calls-${n}`)];
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(log, "");
  const run = Bun.spawn(["bash", join(here, "install.sh"), ...args], {
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      CLOUDFLARE_API_TOKEN: TOKEN,
      CLOUDFLARE_ACCOUNT_ID: "acc1",
      FAKE_ACCOUNT: file,
      FAKE_CALLS: log,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; path: string; args: string[]; auth: boolean });
  return {
    out,
    err,
    code,
    calls,
    writes: calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`),
    after: JSON.parse(readFileSync(file, "utf8")) as Account,
  };
}
const ASK = ["--domain", "example.net", "--tunnel", "my-tunnel"];
const APPS: Rule = { hostname: "*.example.net", service: "http://localhost:3000", originRequest: {} };
const RECORD = { id: "r1", type: "CNAME", name: "*.example.net", content: TARGET, proxied: true };

test("a dry run says what it would change, and only reads", async () => {
  const before = account();
  const r = await install(before, ...ASK, "--dry-run");
  expect(r.code).toBe(0);
  expect(r.out).toContain("tunnel: *.example.net -> http://localhost:3000");
  expect(r.out).toContain(`DNS: *.example.net CNAME ${TARGET}, proxied`);
  expect(r.out).toContain("Nothing was changed");
  expect(r.out).not.toContain("APPS_DOMAIN=");
  expect(r.calls.length).toBeGreaterThan(3);
  expect(r.writes).toEqual([]);
  expect(r.after).toEqual(before);
});

test("it adds the wildcard over the tunnel's last rule and the DNS record, and leaves the rest as it was", async () => {
  const before = account({
    records: [{ ...RECORD, id: "www", name: "www.example.net", content: "192.0.2.1", type: "A" }],
  });
  const r = await install(before, ...ASK);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.after.config).toEqual({
    ingress: [before.config?.ingress?.[0] as Rule, APPS, { service: "http_status:404" }],
    "warp-routing": { enabled: false },
  });
  expect(r.after.records).toMatchObject([
    { name: "www.example.net", content: "192.0.2.1" },
    { type: "CNAME", name: "*.example.net", content: TARGET, proxied: true },
  ]);
  expect(r.out).toContain("APPS_DOMAIN=example.net");

  const again = await install(r.after, ...ASK);
  expect(again.code).toBe(0);
  expect(again.writes).toEqual([]);
  expect(again.out).toContain("already points at the tunnel");
});

test("a tunnel with no rules yet gets a last one, and --service is where it goes", async () => {
  const r = await install(account({ config: null }), ...ASK, "--service", "http://dougbot:3000");
  expect(r.after.config?.ingress).toEqual([
    { ...APPS, service: "http://dougbot:3000" },
    { service: "http_status:404" },
  ]);
});

test("a wildcard that goes elsewhere stops it before anything is written, unless --force", async () => {
  const taken = account({ records: [{ ...RECORD, type: "A", content: "192.0.2.9" }] });
  const r = await install(taken, ...ASK);
  expect(r.code).toBe(1);
  expect(r.err).toContain("already points somewhere else: A 192.0.2.9");
  expect(r.writes).toEqual([]);
  expect(r.after).toEqual(taken);

  const forced = await install(taken, ...ASK, "--force");
  expect(forced.code).toBe(0);
  expect(forced.after.records).toMatchObject([{ id: "r1", type: "CNAME", content: TARGET }]);

  const rule = account({
    config: { ingress: [{ ...APPS, service: "http://localhost:9999" }, { service: "http_status:404" }] },
  });
  const held = await install(rule, ...ASK);
  expect(held.code).toBe(1);
  expect(held.err).toContain("already sends *.example.net to http://localhost:9999");
  expect(held.writes).toEqual([]);
  expect((await install(rule, ...ASK, "--force")).after.config?.ingress).toEqual([
    APPS,
    { service: "http_status:404" },
  ]);
});

test("a record that points at the tunnel without Cloudflare's proxy isn't a way in", async () => {
  const r = await install(account({ records: [{ ...RECORD, proxied: false }] }), ...ASK);
  expect(r.code).toBe(1);
  expect(r.err).toContain("(not proxied)");
});

test("what it can't do it says, and changes nothing", async () => {
  const cases: [Account, string[], string][] = [
    [account(), ["--domain", "apps.example.net", "--tunnel", "my-tunnel"], "isn't a zone of this Cloudflare account"],
    [account(), ["--domain", "example.net", "--tunnel", "nope"], "no tunnel nope"],
    [
      account({ tunnels: [{ id: TUNNEL, name: "my-tunnel", config_src: "local" }] }),
      ASK,
      `cloudflared tunnel route dns ${TUNNEL} "*.example.net"`,
    ],
    [account({ refuse: `GET /accounts/acc1/cfd_tunnel/${TUNNEL}/configurations` }), ASK, "no permission"],
    [account({ refuse: "GET /zones/z1/dns_records" }), ASK, "no permission"],
    [account(), ["--domain", "https://example.net", "--tunnel", "my-tunnel"], "a domain alone"],
    [account(), ["--domain", '*."},{"x', "--tunnel", "my-tunnel"], "a domain alone"],
    [account(), [...ASK, "--service", "http://localhost:3000/x"], "--service must be like"],
    [account(), ["--tunnel", "my-tunnel"], "--domain is required"],
  ];
  for (const [state, args, said] of cases) {
    const r = await install(state, ...args);
    expect(r.err).toContain(said);
    expect(r.code).not.toBe(0);
    expect(r.writes).toEqual([]);
  }
});

test("the token is only ever handed over on standard input", async () => {
  const r = await install(account(), ...ASK);
  expect(r.calls.every((c) => c.auth)).toBe(true);
  expect(JSON.stringify(r.calls.map((c) => c.args))).not.toContain(TOKEN);
  expect(r.out + r.err).not.toContain(TOKEN);
});

test("the Caddyfile asks the server before a certificate, and keeps the compose file's own site", () => {
  const caddy = readFileSync(join(here, "Caddyfile.example"), "utf8");
  const compose = readFileSync(join(here, "../../docker-compose.yml"), "utf8");
  const routes = readFileSync(join(here, "../../apps/server/src/apps-site/sso.ts"), "utf8");
  expect(caddy).toMatch(/on_demand_tls \{\s+ask http:\/\/dougbot:3000\/_doug\/tls-ask\s+\}/);
  expect(routes).toContain('"/_doug/tls-ask"');
  expect(caddy).toMatch(/\*\.example\.net \{\s+tls \{\s+on_demand\s+\}/);
  const imported = /^import (\S+)$/m.exec(caddy)?.[1];
  expect(compose).toContain(`target: ${imported}`);
  expect(compose).toMatch(/^ {2}dougbot:$/m);
});
