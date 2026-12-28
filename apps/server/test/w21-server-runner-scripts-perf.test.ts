import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { orgTopic } from "@dougbot/adapters";
import { COMPUTER_USE_RECENT_MS, COMPUTER_USE_STOP_MS } from "@dougbot/adapters/machine-protocol";
import type { ControlJob, ControlOut } from "@dougbot/adapters/runner-control";
import { AGY_KEYCHAIN, createCachedKeychainReader, ownAgySignIn } from "../runner/agy-own";
import { ipv6Prefix64, needsUsbList, parseDevicectl, tunnelOf, wifiNearby } from "../runner/apple-devices";
import { AppleTunnels } from "../runner/apple-tunnel";
import { ComputerUseStops, computerUseOf } from "../runner/computer-use";
import { writeConfig } from "../runner/config";
import type { Dial, Socket, SocketHandlers } from "../runner/connection";
import { runControl } from "../runner/control";
import { toolUseOf } from "../runner/tool-use";
import { xmlEscape, xmlUnescape } from "../runner/xml";
import { matchPortalClient } from "../scripts/portal-client-match";
import { createOperatorApp } from "../src/operator/app";
import { decodeSignaturePng } from "../src/routes/app/signatures";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";
import { removeDirs, tempDir, waitFor } from "./runner/helpers";

const dirs: string[] = [];
const servers: TestServer[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  removeDirs(dirs);
});

describe("agy-own macOS keychain cache & singleflight", () => {
  const sampleAuth = {
    token: {
      access_token: "acc",
      token_type: "Bearer",
      refresh_token: "ref",
      expiry: "2026-12-07T13:00:00Z",
      expires_in: 3599,
    },
    auth_method: "consumer",
    id_token_email: "dev@example.com",
  };
  const payload = `go-keyring-base64:${Buffer.from(JSON.stringify(sampleAuth)).toString("base64")}`;

  test("caches positive reads within TTL, refreshes after TTL, and never caches null", async () => {
    let now = 1_000;
    let calls = 0;
    let current: string | null = null;
    const reader = createCachedKeychainReader(
      async () => {
        calls++;
        return current;
      },
      30_000,
      () => now,
    );

    // Null result is not cached so a fresh sign-in is seen immediately.
    expect(await reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account)).toBeNull();
    expect(calls).toBe(1);
    current = payload;
    expect(await reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account)).toBe(payload);
    expect(calls).toBe(2);

    // Within TTL: served from cache with no extra read.
    now += 29_999;
    expect(await reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account)).toBe(payload);
    expect(calls).toBe(2);

    // At/past TTL: re-reads from keychain.
    now += 1;
    expect(await reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account)).toBe(payload);
    expect(calls).toBe(3);

    // Different service/account bypasses the Antigravity cache.
    expect(await reader("other-service", "other-account")).toBe(payload);
    expect(calls).toBe(4);
  });

  test("coalesces concurrent cold reads via singleflight", async () => {
    let calls = 0;
    let finish: (value: string | null) => void = () => {};
    const reader = createCachedKeychainReader(
      () =>
        new Promise<string | null>((resolve) => {
          calls++;
          finish = resolve;
        }),
      30_000,
    );

    const pending = Promise.all([
      reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account),
      reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account),
      reader(AGY_KEYCHAIN.service, AGY_KEYCHAIN.account),
    ]);
    expect(calls).toBe(1);
    finish(payload);
    expect(await pending).toEqual([payload, payload, payload]);
    expect(calls).toBe(1);
  });

  test("ownAgySignIn bypasses the default cache when opts.readKeychain is injected", async () => {
    let calls = 0;
    const readKeychain = async () => {
      calls++;
      return payload;
    };
    expect(await ownAgySignIn({ platform: "darwin", readKeychain })).toMatchObject({ auth: sampleAuth });
    expect(await ownAgySignIn({ platform: "darwin", readKeychain })).toMatchObject({ auth: sampleAuth });
    expect(calls).toBe(2);
  });
});

describe("operator/limits no-op write & cache-invalidation skip", () => {
  test("skips SQL UPDATE and pubsub broadcast on identical or nano-equal PUT, writes on change, preserves 404", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    servers.push(t);
    const owner = browser(t);
    await signUp(owner, "owner@limits.example");
    const { orgId } = await seedOrg(owner);

    const token = "op_secret_token_for_limits_test";
    const opApp = createOperatorApp(
      {
        db: t.db,
        pubsub: t.adapters.pubsub,
        hub: t.engine.machineHub,
        rateLimiter: t.adapters.rateLimiter,
        config: t.config,
      } as never,
      token,
    );
    const put = (id: string, payload: unknown) =>
      opApp.request(`/api/operator/v1/orgs/${id}/limits`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    const limits = {
      members: 10,
      membersMax: 25,
      payerUserId: "user_payer_1",
      storageBytes: 50_000_000,
      uploadBytesPerDay: 5_000_000,
      platformUsdPerMonth: 12.5,
      connectorUsdPerMonth: 4.35,
    };

    // Unknown workspace still returns 404.
    expect((await put("0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b", limits)).status).toBe(404);

    const heard: unknown[] = [];
    t.adapters.pubsub.subscribe(orgTopic(orgId), (e) => {
      if (e.type === "org.broadcast") heard.push(e.event);
    });

    const client = (t.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    let updates = 0;
    const origQuery = client.query.bind(client);
    client.query = async (...args: unknown[]) => {
      if (String(args[0]).trimStart().toUpperCase().startsWith("UPDATE")) updates++;
      return origQuery(...args);
    };

    try {
      // First write sets limits and broadcasts once.
      const firstRes = await put(orgId, limits);
      expect(firstRes.status).toBe(200);
      const first = (await firstRes.json()) as Record<string, unknown>;
      expect(first).toEqual({ ...limits, updatedAt: expect.any(String) });
      expect(updates).toBe(1);
      expect(heard).toEqual([{ type: "org.limits", orgId }]);

      // Exact repeat: 0 SQL UPDATEs, 0 extra broadcasts, identical updatedAt.
      const repeatRes = await put(orgId, limits);
      expect(repeatRes.status).toBe(200);
      expect(await repeatRes.json()).toEqual(first);
      expect(updates).toBe(1);
      expect(heard).toHaveLength(1);

      // Sub-nano-USD difference normalizes to the same nano-USD: also 0 SQL UPDATEs.
      const nanoRepeatRes = await put(orgId, { ...limits, connectorUsdPerMonth: 4.3500000001 });
      expect(nanoRepeatRes.status).toBe(200);
      expect(await nanoRepeatRes.json()).toEqual(first);
      expect(updates).toBe(1);
      expect(heard).toHaveLength(1);

      // Actual change writes to DB and broadcasts again.
      const changed = { ...limits, members: 15 };
      const changedRes = await put(orgId, changed);
      expect(changedRes.status).toBe(200);
      expect(await changedRes.json()).toEqual({ ...changed, updatedAt: expect.any(String) });
      expect(updates).toBe(2);
      expect(heard).toHaveLength(2);
    } finally {
      client.query = origQuery;
    }
  });
});

describe("apple-tunnel singleflight coalescing & unique temp paths", () => {
  test("coalesces concurrent address() calls for the same device and uses monotonic unique --json-output paths", async () => {
    const root = tempDir("apple-tunnel-sf-");
    dirs.push(root);
    const logFile = path.join(root, "calls.log");
    const gateFile = path.join(root, "gate");
    const fakeXcrun = path.join(root, "xcrun");
    const detailsJson = JSON.stringify({
      result: {
        connectionProperties: {
          pairingState: "paired",
          tunnelState: "connected",
          tunnelIPAddress: "fd12:3456:789a::1",
        },
      },
    });
    const script = `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--json-output");
const outPath = outIdx >= 0 ? args[outIdx + 1] : "";
const devIdx = args.indexOf("--device");
const device = devIdx >= 0 ? args[devIdx + 1] : "";
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ device, outPath }) + "\\n");
while (existsSync(${JSON.stringify(gateFile)})) await Bun.sleep(10);
if (outPath) writeFileSync(outPath, ${JSON.stringify(detailsJson)});
`;
    writeFileSync(fakeXcrun, script, { mode: 0o755 });
    writeFileSync(gateFile, "hold");

    const utun = { utun5: [{ address: "fd12:3456:789a::2", family: "IPv6" }] };
    const tunnels = new AppleTunnels({ env: process.env, log: () => {}, interfaces: () => utun });

    const p1 = tunnels.address(fakeXcrun, "UDID-AAA");
    const p2 = tunnels.address(fakeXcrun, "UDID-AAA");
    const pOther = tunnels.address(fakeXcrun, "UDID-BBB");

    const readCalls = () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { device: string; outPath: string });

    await waitFor(() => {
      try {
        return readCalls().length >= 2;
      } catch {
        return false;
      }
    });
    // Release the gate so both in-flight commands finish.
    await Bun.file(gateFile).delete();
    const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
    const expected = { address: "fd12:3456:789a::1", local: "fd12:3456:789a::2" };
    expect(r1).toEqual(expected);
    expect(r2).toEqual(expected);
    expect(rOther).toEqual(expected);

    const afterConcurrent = readCalls();
    // Concurrent UDID-AAA calls coalesced into 1 devicectl spawn; UDID-BBB ran separately.
    expect(afterConcurrent.filter((c) => c.device === "UDID-AAA")).toHaveLength(1);
    expect(afterConcurrent.filter((c) => c.device === "UDID-BBB")).toHaveLength(1);
    expect(afterConcurrent[0]?.outPath).not.toBe(afterConcurrent[1]?.outPath);

    // A sequential call after settlement queries fresh with a distinct temp path.
    expect(await tunnels.address(fakeXcrun, "UDID-AAA")).toEqual(expected);
    const allCalls = readCalls();
    const aaaPaths = allCalls.filter((c) => c.device === "UDID-AAA").map((c) => c.outPath);
    expect(aaaPaths).toHaveLength(2);
    expect(aaaPaths[0]).not.toBe(aaaPaths[1]);
  });
});

describe("apple-devices pure-JS /64 prefix parity & single-pass parsing", () => {
  test("ipv6Prefix64 matches net.BlockList /64 membership across compressed, expanded, uppercase and edge addresses", () => {
    const cases: [string, string][] = [
      ["fd12:3456:789a::1", "fd12:3456:789a::2"],
      ["FD12:3456:789A:0:0:0:0:1", "fd12:3456:789a::2"],
      ["fd12:3456:789a:0000:0000:0000:0000:0001", "fd12:3456:789a:0::ff"],
      ["fd12:3456::1:2:3:4:5", "fd12:3456:0:1::99"],
      ["fd12:3456:789a::192.0.2.1", "fd12:3456:789a::2"],
      ["fd12:3456:789a::1", "fd12:3456:789b::2"],
      ["fd12:3456:789a:1::1", "fd12:3456:789a::2"],
      ["fd00::1", "fd00::ffff"],
      ["fc00::1", "fd00::1"],
      ["fe80::1", "fd12:3456:789a::1"],
      ["::1", "fd12:3456:789a::1"],
    ];
    for (const [a, b] of cases) {
      const bl = new net.BlockList();
      bl.addSubnet(a, 64, "ipv6");
      const expected = bl.check(b, "ipv6");
      const pa = ipv6Prefix64(a);
      const pb = ipv6Prefix64(b);
      expect(pa).not.toBeNull();
      expect(pb).not.toBeNull();
      const actual = pa !== null && pb !== null && pa[0] === pb[0] && pa[1] === pb[1];
      expect(actual).toBe(expected);
    }
    for (const invalid of ["", "not-an-ip", "fd12::1::2", "fd12:gggg::1", "fd12:1:2:3", "fd12::999.0.0.1"]) {
      expect(ipv6Prefix64(invalid)).toBeNull();
    }
  });

  test("tunnelOf skips non-fd addresses, strips %zone, rejects same address and non-utun interfaces", () => {
    const mk = (tunnelIPAddress: string) => ({
      result: { connectionProperties: { pairingState: "paired", tunnelState: "connected", tunnelIPAddress } },
    });
    expect(
      tunnelOf(mk("FD12:3456:789A:0:0:0:0:1"), {
        en0: [{ address: "fd12:3456:789a::9", family: "IPv6" }],
        utun0: [{ address: "fe80::1%utun0", family: "IPv6" }],
        utun1: [
          { address: "fd12:3456:789a::1", family: "IPv6" },
          { address: "fc00:3456:789a::2", family: "IPv6" },
          { address: "FD12:3456:789A:0000::2%utun1", family: 6 },
        ],
      }),
    ).toEqual({ address: "fd12:3456:789a::1", local: "FD12:3456:789A:0000::2" });
    expect(tunnelOf(mk("fc00::1"), { utun0: [{ address: "fc00::2", family: "IPv6" }] })).toEqual({
      reason: "tunnel_down",
    });
  });

  test("parseDevicectl, wifiNearby and needsUsbList preserve exact single-pass semantics", () => {
    const json = {
      result: {
        devices: [
          {
            hardwareProperties: { platform: "macOS", reality: "physical", udid: "MAC-1" },
            connectionProperties: { transportType: "wired", pairingState: "paired" },
            deviceProperties: { osVersionNumber: "15.0" },
          },
          {
            hardwareProperties: { platform: "iOS", reality: "physical", udid: "AAAA-1111", marketingName: "iPhone 15" },
            connectionProperties: { transportType: "wired", pairingState: "paired" },
            deviceProperties: { name: "Cable", osVersionNumber: "18.1", developerModeStatus: "enabled" },
          },
          {
            hardwareProperties: { platform: "iOS", reality: "physical", udid: "BBBB-2222", productType: "iPhone16,1" },
            connectionProperties: { transportType: "localNetwork", pairingState: "paired" },
            deviceProperties: { name: "Air", osVersionNumber: "18.2", developerModeStatus: "disabled" },
          },
          {
            hardwareProperties: { platform: "iOS", reality: "physical", udid: "CCCC-3333" },
            connectionProperties: { transportType: "localNetwork", pairingState: "paired", isMobileDeviceOnly: true },
            deviceProperties: { osVersionNumber: "16.6" },
          },
        ],
      },
    };
    expect(needsUsbList(json)).toBe(true);
    expect(wifiNearby(json)).toEqual([{ serial: "BBBB-2222", model: "iPhone16,1", name: "Air", osVersion: "18.2" }]);
    expect(parseDevicectl(json, new Set(["CCCC3333"]), new Set(["BBBB2222"]))).toEqual([
      {
        platform: "ios",
        serial: "AAAA-1111",
        kind: "device",
        model: "iPhone 15",
        name: "Cable",
        osVersion: "18.1",
        state: "ready",
        transport: "usb",
      },
      {
        platform: "ios",
        serial: "BBBB-2222",
        kind: "device",
        model: "iPhone16,1",
        name: "Air",
        osVersion: "18.2",
        state: "needs_you",
        reason: "developer_mode_off",
        transport: "wifi",
      },
      {
        platform: "ios",
        serial: "CCCC-3333",
        kind: "device",
        model: "iPhone",
        osVersion: "16.6",
        state: "unsupported",
        reason: "os_too_old",
        transport: "usb",
      },
    ]);
  });
});

describe("computer-use flat sort & expired stop pruning", () => {
  test("sorts agents and uses by recency without re-parsing dates and omits stopped/expired entries", () => {
    const now = 500_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const mk = (id: string, agentId: string, using: "computer" | "browser", at: number, name?: string): ControlJob => ({
      id,
      kind: "brain",
      summary: "turn",
      startedAt: iso(0),
      agent: { id: agentId, name: name ?? "" },
      using,
      usingAt: iso(at),
    });

    const jobs: ControlJob[] = [
      mk("1", "a", "computer", now - 4_000, "Alpha"),
      mk("2", "a", "browser", now - 1_000, "Alpha"),
      mk("3", "b", "computer", now - 2_000),
      mk("4", "b", "browser", now - 6_000),
      mk("5", "c", "computer", now - COMPUTER_USE_RECENT_MS),
      mk("6", "d", "browser", now - 500, "Stopped"),
    ];
    expect(computerUseOf(jobs, now, (id) => id === "d")).toEqual([
      { agentId: "a", agentName: "Alpha", using: ["browser", "computer"], usingAt: iso(now - 1_000) },
      { agentId: "b", using: ["computer", "browser"], usingAt: iso(now - 2_000) },
    ]);
  });

  test("ComputerUseStops.stop prunes expired entries so the map stays bounded", () => {
    let now = 10_000;
    const stops = new ComputerUseStops(() => now);
    stops.stop("old-1");
    stops.stop("old-2");
    now += COMPUTER_USE_STOP_MS + 1;
    stops.stop("fresh");
    const internal = (stops as unknown as { stopped: Map<string, number> }).stopped;
    expect([...internal.keys()]).toEqual(["fresh"]);
    expect(stops.isStopped("old-1")).toBe(false);
    expect(stops.isStopped("fresh")).toBe(true);
  });
});

describe("signatures zero-copy PNG decoding", () => {
  test("decodes raw base64 and data-URL PNG into an identical plain Uint8Array view", () => {
    const original = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    const b64 = Buffer.from(original).toString("base64");
    const fromRaw = decodeSignaturePng(b64);
    const fromDataUrl = decodeSignaturePng(`data:image/png;base64,${b64}`);
    expect(fromRaw).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(fromRaw)).toBe(false);
    expect(fromDataUrl).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(fromDataUrl)).toBe(false);
    expect(fromRaw).toEqual(original);
    expect(fromDataUrl).toEqual(original);
  });
});

describe("xml single-pass escape parity", () => {
  test("matches 4-pass escape and round-trips with xmlUnescape", () => {
    const legacy = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const samples = [
      "",
      "plain text 123",
      `&<>"`,
      `<tag attr="a & b" x='ok'>1 < 2 && 3 > 2</tag>`,
      "&amp;&lt;&gt;&quot;",
      'Olá — café & pão "quente" <3 > 0',
    ];
    for (const s of samples) {
      const escaped = xmlEscape(s);
      expect(escaped).toBe(legacy(s));
      expect(xmlUnescape(escaped)).toBe(s);
    }
  });
});

describe("tool-use fast-path parity", () => {
  test("preserves exact classification for non-MCP and MCP tool names", () => {
    expect(toolUseOf("  ")).toBeNull();
    expect(toolUseOf("Bash")).toBeNull();
    expect(toolUseOf("Read")).toBeNull();
    expect(toolUseOf("computer_use")).toBe("computer");
    expect(toolUseOf("browser_use")).toBe("browser");
    expect(toolUseOf("mcp__playwright__browser_click")).toBe("browser");
    expect(toolUseOf("mcp__computer-use__left_click")).toBe("computer");
    expect(toolUseOf("mcp__chrome__computer_click")).toBe("browser");
    expect(toolUseOf("mcp__computer-use__open_browser")).toBe("computer");
    expect(toolUseOf("mcp__github__create_pull_request")).toBeNull();
  });
});

describe("control timer & arrival cleanup on shutdown", () => {
  test("resolves pending aim arrivals immediately when control shuts down", async () => {
    const home = tempDir("control-clean-");
    const ws = tempDir("control-ws-");
    dirs.push(home, ws);
    writeConfig(
      {
        server: "https://agentes.test",
        machineId: "m1",
        name: "box",
        token: "agm_token_test_123456",
        workspace: ws,
        exec: false,
        managedBy: "desktop",
        orgId: "o1",
        orgName: "Acme",
        access: { folders: [], tools: { claude: false, codex: false, commands: false } },
      },
      home,
    );

    const input = new PassThrough();
    const out: ControlOut[] = [];
    let buf = "";
    const output = {
      write(chunk: string, cb?: (err?: Error | null) => void) {
        buf += chunk;
        for (;;) {
          const i = buf.indexOf("\n");
          if (i < 0) break;
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line) out.push(JSON.parse(line) as ControlOut);
        }
        cb?.();
        return true;
      },
    };
    const dial: Dial = (_url, handlers: SocketHandlers): Socket => ({
      send: () => {},
      close: () => queueMicrotask(() => handlers.onClose(1000, "")),
    });

    const done = runControl({
      home,
      input,
      output,
      daemon: {
        log: () => {},
        watch: false,
        executors: () => ({}),
        self: { command: ["/opt/agentes/agentes-runner"], compiled: true },
        caffeinate: false,
        dial,
        fetch: async () => new Response(null, { status: 404 }),
        phones: false,
        toolchains: () => undefined,
      },
    });

    await waitFor(() => out.some((o) => o.type === "hello"));
    input.write(`${JSON.stringify({ id: "s1", type: "shutdown" })}\n`);
    await waitFor(() => out.some((o) => o.type === "reply" && o.id === "s1"));
    expect(await done).toBe(0);
  });
});

describe("portal-client-match single-pass parity", () => {
  const clients = [
    { id: "cafe-aurora", name: "Café Aurora" },
    { id: "cafe-aurora-sul", name: "Café Aurora Sul" },
    { id: "alpha", name: null },
    { id: "alpha-beta", name: "Alpha Beta" },
  ];

  test("prefers exact match over prefix match regardless of order and reports ambiguity cleanly", () => {
    expect(matchPortalClient(clients, "Cafe Aurora").id).toBe("cafe-aurora");
    expect(matchPortalClient(clients, "CAFÉ-AURORA-SUL").id).toBe("cafe-aurora-sul");
    expect(matchPortalClient(clients, "alpha").id).toBe("alpha");
    expect(matchPortalClient(clients, "Alpha B").id).toBe("alpha-beta");
    expect(() => matchPortalClient(clients, "Café")).toThrow(/more than one client/);
    expect(() => matchPortalClient(clients, "Missing")).toThrow(/no client/);
    // Duplicate exact matches throw "more than one client".
    const dupes = [
      { id: "one", name: "Acme" },
      { id: "two", name: "ACME!" },
    ];
    expect(() => matchPortalClient(dupes, "acme")).toThrow(/more than one client/);
  });
});

describe("calibrate Python memoization & single-read settings hygiene", () => {
  test("remover_gancho reads settings.json once and recomendar memoizes E.geracao", () => {
    const tmp = tempDir("calibrate-py-");
    dirs.push(tmp);
    const settingsPath = path.join(tmp, "settings.json");
    mkdirSync(tmp, { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: "startup",
              hooks: [
                { type: "command", command: 'test -f "/x/calibrar.py" && python3 "/x/calibrar.py" gancho || true' },
              ],
            },
          ],
        },
      }),
    );

    const scriptsDir = path.join(import.meta.dir, "..", "runner", "calibrate", "scripts");
    const pyCode = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
import aplicar as A
import estimar as E
import recomendar as R

reads = 0
orig_ler = A.ler_settings
def counted_ler(caminho=None):
    global reads
    reads += 1
    return orig_ler(caminho)
A.ler_settings = counted_ler

ok, msg = A.remover_gancho(simular=True)
assert ok is True, msg
assert reads == 1, f"expected 1 settings.json read, got {reads}"

# Parallel launchctl helper preserves exact mapping for 0, 1, and multiple keys.
A.launchctl_ler = lambda k: f"val:{k}"
assert A._launchctl_ler_varias([]) == {}
assert A._launchctl_ler_varias(["A"]) == {"A": "val:A"}
assert A._launchctl_ler_varias(["A", "B", "C", "D"]) == {"A": "val:A", "B": "val:B", "C": "val:C", "D": "val:D"}

# Verify recomendar() memoizes E.geracao across 7 areas x 4 levels.
calls = 0
orig_g = E.geracao
def counted_g(*a, **kw):
    global calls
    calls += 1
    return orig_g(*a, **kw)
E.geracao = counted_g

medicao = {
    "quando": "2026-12-01T12:00:00-03:00",
    "modo": "padrao",
    "sistema": {"modelo": "MacBook Pro 14", "chip": "Apple M5 Pro", "apple_silicon": True, "macos": "26.2",
                "memoria_bytes": 48 * 1024**3, "cpu": {"nucleos": 15, "nucleos_rapidos": 10}, "gpu": {"nucleos": 16}},
    "energia": {"tem_bateria": True, "fonte": "tomada", "modo_agora": "alto_desempenho", "modo_tomada": "alto_desempenho"},
    "memoria": {"total_gib": 48.0, "disponivel_gib": 34.0, "pressao": "normal"},
    "gpu": {"limite_memoria_gib": 36.0, "leitura": {"valor": 273.0}, "calculo_f16": {"valor": 16000.0}, "calculo_f32": {"valor": 8000.0}},
    "cpu": {"escala": [{"threads": 1, "inteiro": {"valor": 4200.0}, "fp": {"valor": 2100.0}},
                       {"threads": 15, "inteiro": {"valor": 47500.0}, "fp": {"valor": 23750.0}}],
            "compactacao": {"um_thread": {"valor": 85.0}, "todos": {"valor": 820.0}}},
    "disco": {"escrita": {"valor": 4500.0}, "leitura": {"valor": 5200.0}, "livre_gb": 420.0, "total_gb": 1000.0},
    "video": {"testes": [{"nome": "h264_hardware", "velocidade": {"valor": 420.0}, "fps_fonte": 30}]},
    "ia": {"medicoes": [], "detectado": {"ollama": {"modelos": [{"nome": "qwen3:8b"}]}}},
    "ferramentas": {"comandos": {}, "aplicativos": []},
}
rec = R.recomendar(medicao)
assert len(rec["areas"]) == 7
# Without memoization this calls E.geracao ~289 times; with memoization it calls <= 50 times (once per model at 2k + context-full).
assert calls <= 50, f"expected <= 50 E.geracao calls, got {calls}"
print(json.dumps({"reads": reads, "geracaoCalls": calls}))
`;
    const run = Bun.spawnSync(["python3", "-c", pyCode], {
      env: { ...process.env, CALIBRAR_MAC_CLAUDE_SETTINGS: settingsPath, CALIBRAR_MAC_HOME: tmp },
    });
    expect(run.exitCode).toBe(0);
    const summary = JSON.parse(run.stdout.toString("utf8")) as { reads: number; geracaoCalls: number };
    expect(summary.reads).toBe(1);
    expect(summary.geracaoCalls).toBeLessThanOrEqual(50);
  });
});
