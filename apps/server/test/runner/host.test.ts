import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readStoredConfig, writeConfig } from "../../runner/config";
import { TOKEN_REFUSED_EXIT } from "../../runner/connection";
import { EXIT_LOCKED } from "../../runner/control";
import { defaultHostState, HostComputer, type HostOptions, LOCKED_EXITS_REPORTED } from "../../runner/host";
import { installSystemService, launchdPlist, systemdSystemUnit } from "../../runner/service";
import { removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
const hosts: HostComputer[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  removeDirs(dirs);
});

const A = "0192a6b0-0000-7000-8000-00000000000a";
const B = "0192a6b0-0000-7000-8000-00000000000b";
const MA = "0192a6b0-0000-7000-8000-0000000000aa";
const MB = "0192a6b0-0000-7000-8000-0000000000bb";

interface Sent {
  url: string;
  auth: string;
  body: { name: string; have: string[]; rotate: string[] };
}

/** The server's side: answers set by the test, requests kept. */
function fakeServer() {
  const sent: Sent[] = [];
  let answer: () => Response = () => Response.json({ orgs: [] });
  const fetch: HostOptions["fetch"] = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ url, auth: headers.authorization ?? "", body: JSON.parse(String(init.body)) });
    return answer();
  };
  return {
    sent,
    fetch,
    answer: (orgs: Record<string, unknown>[] | number) => {
      answer = () => (typeof orgs === "number" ? new Response(null, { status: orgs }) : Response.json({ orgs }));
    },
  };
}

interface FakeChild {
  home: string;
  label: string;
  signals: string[];
  exit(code: number | null): void;
}

/** Children that run until the test (or a kill) ends them. */
function fakeChildren() {
  const started: FakeChild[] = [];
  const start: HostOptions["start"] = (home, label) => {
    let resolve: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((r) => {
      resolve = r;
    });
    const child: FakeChild = { home, label, signals: [], exit: (code) => resolve(code) };
    started.push(child);
    return {
      exited,
      kill: (signal = "SIGTERM") => {
        child.signals.push(signal);
        resolve(null);
      },
    };
  };
  return { started, start };
}

function makeHost(over: Partial<HostOptions> = {}) {
  const state = tempDir("host-");
  dirs.push(state);
  const server = fakeServer();
  const children = fakeChildren();
  const lines: string[] = [];
  const host = new HostComputer({
    server: "http://127.0.0.1:3000",
    token: () => "host-token",
    state,
    name: "Servidor",
    system: false,
    exec: true,
    log: (line) => lines.push(line),
    start: children.start,
    fetch: server.fetch,
    workspaceBase: path.join(state, "work"),
    ...over,
  });
  hosts.push(host);
  return { host, state, server, children, lines, home: (orgId: string) => path.join(state, "orgs", orgId) };
}

const org = (orgId: string, machineId: string, token?: string, orgName = orgId === A ? "Acme" : "Beta") => ({
  orgId,
  orgName,
  machineId,
  ...(token ? { token } : {}),
});

test("a home per organization (mode 600, kept by the host) and a runner in each; `have` says which it holds", async () => {
  const { host, server, children, home, state } = makeHost();
  server.answer([org(A, MA, "agm_a"), org(B, MB, "agm_b")]);
  await host.sync();
  expect(server.sent[0]).toMatchObject({
    url: "http://127.0.0.1:3000/api/machines/host/sync",
    auth: "Bearer host-token",
    body: { name: "Servidor", have: [], rotate: [] },
  });
  const file = path.join(home(A), "config.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(home(A)).mode & 0o777).toBe(0o700);
  expect(readStoredConfig(home(A))).toEqual({
    server: "http://127.0.0.1:3000",
    machineId: MA,
    name: "Servidor",
    token: "agm_a",
    workspace: path.join(state, "work", "acme"),
    exec: true,
    orgId: A,
    orgName: "Acme",
    managedBy: "host",
    access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true, desktop: true } },
  });
  expect(existsSync(path.join(state, "work", "acme"))).toBe(true);
  expect(readStoredConfig(home(B))?.workspace).toBe(path.join(state, "work", "beta"));
  expect(children.started.map((c) => [c.home, c.label])).toEqual([
    [home(A), "Acme"],
    [home(B), "Beta"],
  ]);

  // Next round: no tokens (it holds them), nothing new runs, and the files stay as they were.
  server.answer([org(A, MA), org(B, MB)]);
  const before = readFileSync(file, "utf8");
  await host.sync();
  expect(server.sent[1]?.body.have.sort()).toEqual([A, B].sort());
  expect(children.started).toHaveLength(2);
  expect(readFileSync(file, "utf8")).toBe(before);

  // A home that lost its config isn't held: the server is asked for its token again.
  rmSync(file);
  await host.sync();
  expect(server.sent[2]?.body.have).toEqual([B]);
});

test("app opt-in survives a sync but never transfers to another computer", async () => {
  const { host, server, home } = makeHost();
  server.answer([org(A, MA, "agm_a")]);
  await host.sync();
  writeConfig({ ...readStoredConfig(home(A)), personalApps: "on" }, home(A));
  server.answer([org(A, MA)]);
  await host.sync();
  expect(readStoredConfig(home(A))?.personalApps).toBe("on");
  server.answer([org(A, MB, "agm_b")]);
  await host.sync();
  expect(readStoredConfig(home(A))?.personalApps).toBeUndefined();
});

test("an organization no longer served stops its runner; a runner that stops starts again", async () => {
  const { host, server, children, home } = makeHost();
  server.answer([org(A, MA, "agm_a"), org(B, MB, "agm_b")]);
  await host.sync();
  const [a, b] = children.started;
  server.answer([org(A, MA)]);
  await host.sync();
  expect(b?.signals).toEqual(["SIGTERM"]);
  expect(a?.signals).toEqual([]);

  a?.exit(1);
  await waitFor(() => children.started.length === 3, 3000);
  expect(children.started[2]?.home).toBe(home(A));
});

test("a child that keeps finding its home locked (exit 4) is reported at error level after 5 in a row", async () => {
  const errors: string[] = [];
  const { host, server, children } = makeHost({ backoff: () => 1, error: (line) => errors.push(line) });
  server.answer([org(A, MA, "agm_a")]);
  await host.sync();
  for (let n = 1; n < LOCKED_EXITS_REPORTED; n++) {
    children.started[n - 1]?.exit(EXIT_LOCKED);
    await waitFor(() => children.started.length === n + 1, 3000);
  }
  expect(errors).toEqual([]);
  children.started[LOCKED_EXITS_REPORTED - 1]?.exit(EXIT_LOCKED);
  await waitFor(() => errors.length === 1, 3000);
  expect(errors[0]).toContain("locked by another runner 5 times in a row");
  // Another way of stopping starts the count again.
  await waitFor(() => children.started.length === LOCKED_EXITS_REPORTED + 1, 3000);
  children.started[LOCKED_EXITS_REPORTED]?.exit(1);
  await waitFor(() => children.started.length === LOCKED_EXITS_REPORTED + 2, 3000);
  children.started[LOCKED_EXITS_REPORTED + 1]?.exit(EXIT_LOCKED);
  await waitFor(() => children.started.length === LOCKED_EXITS_REPORTED + 3, 3000);
  expect(errors).toHaveLength(1);
});

test("a restart asked (ADR doug-0005): each runner is asked to restart when idle, none starts again, and the loop ends once all stopped", async () => {
  // Runners that take the request and stop later, when the test says their work ended.
  const started: { label: string; signals: string[]; exit(code: number | null): void }[] = [];
  const { host, server, lines } = makeHost({
    intervalMs: 60_000,
    start: (_home, label) => {
      let resolve: (code: number | null) => void = () => {};
      const exited = new Promise<number | null>((r) => {
        resolve = r;
      });
      const child = { label, signals: [] as string[], exit: (code: number | null) => resolve(code) };
      started.push(child);
      return {
        exited,
        kill: (signal = "SIGTERM") => {
          child.signals.push(signal);
          if (signal !== "SIGUSR2") resolve(null);
        },
      };
    },
  });
  server.answer([org(A, MA, "agm_a"), org(B, MB, "agm_b")]);
  const loop = host.run();
  await waitFor(() => started.length === 2, 3000);
  host.restartWhenIdle();
  expect(started.map((c) => c.signals)).toEqual([["SIGUSR2"], ["SIGUSR2"]]);
  const [a, b] = started;
  a?.exit(75);
  await Bun.sleep(20);
  // One still works: the host waits, and the one that stopped isn't started again.
  expect(host.restartDue).toBe(false);
  expect(started).toHaveLength(2);
  b?.exit(75);
  await loop;
  expect(host.restartDue).toBe(true);
  expect(started).toHaveLength(2);
  expect(lines.some((l) => l.includes("runner stopped to restart"))).toBe(true);
});

test("a refused token: the next sync comes at once, asks for a new one, and the runner starts with it", async () => {
  const { host, server, children, home } = makeHost({ intervalMs: 60_000 });
  server.answer([org(A, MA, "agm_old")]);
  void host.run();
  await waitFor(() => children.started.length === 1);
  server.answer([org(A, MA, "agm_new")]);
  children.started[0]?.exit(TOKEN_REFUSED_EXIT);
  await waitFor(() => server.sent.length === 2);
  expect(server.sent[1]?.body).toMatchObject({ have: [A], rotate: [A] });
  await waitFor(() => readStoredConfig(home(A))?.token === "agm_new");
  await waitFor(() => children.started.length === 2, 3000);
});

test("turned off (404) or refused (401): nothing runs; back on when the server says yes", async () => {
  const { host, server, children, lines } = makeHost();
  server.answer([org(A, MA, "agm_a")]);
  await host.sync();
  server.answer(401);
  await host.sync();
  expect(children.started[0]?.signals).toEqual(["SIGTERM"]);
  expect(lines.some((l) => l.includes("refused this computer's token"))).toBe(true);
  server.answer(404);
  await host.sync();
  expect(children.started).toHaveLength(1);
  expect(lines.some((l) => l.includes("turned off"))).toBe(true);

  // The server unreachable: whatever runs keeps running.
  server.answer([org(A, MA)]);
  await host.sync();
  expect(children.started).toHaveLength(2);
  server.answer(502);
  await host.sync();
  expect(children.started[1]?.signals).toEqual([]);

  // No token at all: idle too.
  const off = makeHost({ token: () => null });
  await off.host.sync();
  expect(off.server.sent).toEqual([]);
  expect(off.children.started).toEqual([]);
});

test("--no-exec turns commands off in new homes; Claude Code, Codex, the browser and screens stay on, on a Mac and on Linux", async () => {
  for (const system of [false, true]) {
    const { host, server, home } = makeHost({ exec: false, system });
    server.answer([org(A, MA, "agm_a")]);
    await host.sync();
    expect(readStoredConfig(home(A))).toMatchObject({
      exec: false,
      access: { folders: [], tools: { claude: true, codex: true, commands: false, browser: true, desktop: true } },
    });
  }
});

test("its homes on a Mac go apart from the agentes app's, which starts every home in <home>/orgs", () => {
  expect(defaultHostState("darwin", "/Users/ana/.agentes-runner")).toBe("/Users/ana/.agentes-runner/host");
  expect(defaultHostState("linux", "/var/lib/agentes-runner")).toBe("/var/lib/agentes-runner");
});

test("system mode: each organization its own block of agent uids, root's folder as workspace, one list of uids", async () => {
  const { host, server, home } = makeHost({ system: true, uidRange: [20000, 20299] });
  server.answer([org(A, MA, "agm_a"), org(B, MB, "agm_b")]);
  await host.sync();
  expect(readStoredConfig(home(A))).toMatchObject({
    mode: "system",
    agentUidRange: [20000, 20099],
    workspace: path.join(home(A), "work"),
    access: { tools: { commands: true, browser: true } },
  });
  expect(readStoredConfig(home(B))).toMatchObject({ mode: "system", agentUidRange: [20100, 20199] });
  // A block, once given, stays with its organization.
  server.answer([org(B, MB)]);
  await host.sync();
  expect(readStoredConfig(home(B))?.agentUidRange).toEqual([20100, 20199]);

  writeFileSync(path.join(home(A), "agents.json"), JSON.stringify([{ id: "x", user: "ag-aaaaaaaa", uid: 20000 }]));
  writeFileSync(path.join(home(B), "agents.json"), JSON.stringify([{ id: "y", user: "ag-bbbbbbbb", uid: 20100 }]));
  expect(host.agentUids().sort()).toEqual([20000, 20100]);
});

test("an answer that names something other than ids makes no folder", async () => {
  const { host, server, state, children } = makeHost();
  mkdirSync(path.join(state, "orgs"), { recursive: true });
  server.answer([{ orgId: "../../escape", orgName: "x", machineId: MA, token: "agm_x" }]);
  await host.sync();
  expect(existsSync(path.join(state, "..", "escape"))).toBe(false);
  expect(children.started).toEqual([]);
});

test("its service: the root unit runs `host` (the token from a file), starts with no pairing, and leaves the home alone", () => {
  const state = tempDir("host-svc-");
  dirs.push(state);
  const launch = {
    runtime: "/opt/dougbot-runner/bin/bun",
    script: "/opt/dougbot-runner/dougbot-runner.mjs",
    home: state,
  };
  const args = ["host", "--server", "http://127.0.0.1:3000", "--token-file", `${state}/host-token`, "--state", state];
  expect(systemdSystemUnit(launch, args)).toContain(
    `ExecStart="/opt/dougbot-runner/bin/bun" "/opt/dougbot-runner/dougbot-runner.mjs" host --server http://127.0.0.1:3000 --token-file ${state}/host-token --state ${state}\n`,
  );
  expect(launchdPlist(launch, args)).toContain("<string>host</string>\n    <string>--server</string>");
  const calls: string[] = [];
  const unitPath = path.join(state, "etc/systemd/system/dougbot-runner.service");
  const code = installSystemService({
    print: () => {},
    run: (file, a) => {
      calls.push(`${file} ${a.join(" ")}`);
      return { code: 0, output: "" };
    },
    launch,
    args,
    uid: 0,
    platform: "linux",
    unitPath,
    booted: true,
  });
  expect(code).toBe(0);
  expect(readFileSync(unitPath, "utf8")).toContain(" host --server ");
  expect(calls).toEqual([
    "systemctl daemon-reload",
    "systemctl enable dougbot-runner",
    "systemctl restart dougbot-runner",
  ]);
  expect(readStoredConfig(state)).toBeNull();
});

test("its service updated with --when-idle (ADR doug-0005): a running unit is asked to restart when idle, one stopped starts", () => {
  const state = tempDir("host-svc-");
  dirs.push(state);
  const launch = { runtime: "/opt/bun", script: "/opt/dougbot-runner.mjs", home: "/var/lib/dougbot-runner" };
  const args = ["host", "--server", "http://127.0.0.1:3000", "--token-file", "/etc/agentes/host-token"];
  const install = (active: boolean) => {
    const calls: string[] = [];
    const code = installSystemService({
      print: () => {},
      run: (file, a) => {
        calls.push(`${file} ${a.join(" ")}`);
        return { code: a[0] === "is-active" && !active ? 3 : 0, output: "" };
      },
      launch,
      args,
      uid: 0,
      platform: "linux",
      // Under an /etc of its own: the drop-ins and tmpfiles.d go beside it, two levels up (`agentTmpCleanupPath`).
      unitPath: path.join(state, "etc/systemd/system/dougbot-runner.service"),
      booted: true,
      whenIdle: true,
    });
    return { code, calls };
  };
  expect(install(true)).toEqual({
    code: 0,
    calls: [
      "systemctl is-active --quiet dougbot-runner",
      "systemctl daemon-reload",
      "systemctl enable dougbot-runner",
      "systemctl kill --signal=SIGUSR2 --kill-who=main dougbot-runner",
    ],
  });
  expect(install(false).calls.slice(1)).toEqual([
    "systemctl daemon-reload",
    "systemctl enable dougbot-runner",
    "systemctl restart dougbot-runner",
  ]);
});

test("once: the homes written, every tool off, nothing started; what is new and what is gone", async () => {
  // Commands on, as `host` has them without --no-exec: once's homes still get no tool at all.
  const { host, server, children, home } = makeHost({ exec: true, rotate: [B] });
  server.answer([org(A, MA, "agm_a"), org(B, MB, "agm_b")]);
  expect(await host.once()).toEqual({
    status: "on",
    homes: [
      { orgId: A, orgName: "Acme", machineId: MA, home: home(A), new: true },
      { orgId: B, orgName: "Beta", machineId: MB, home: home(B), new: true },
    ],
    gone: [],
  });
  expect(server.sent[0]?.body.rotate).toEqual([B]);
  expect(children.started).toEqual([]);
  const stored = readStoredConfig(home(A));
  expect(stored).toMatchObject({ managedBy: "host", exec: false, access: { folders: [] } });
  // Nothing else on: a browser that's off has no key.
  expect(stored?.access?.tools).toEqual({ claude: false, codex: false, commands: false });

  // The next round: nothing new, and an organization it no longer serves is named, its home left alone.
  server.answer([org(A, MA)]);
  const next = await host.once();
  expect(next).toMatchObject({ status: "on", homes: [{ orgId: A, new: false }], gone: [B] });
  expect(existsSync(home(B))).toBe(true);
  expect(children.started).toEqual([]);
});

test("once: the server at another port is the same server, its homes not new and its tools kept", async () => {
  const { host, server, state, home } = makeHost();
  server.answer([org(A, MA, "agm_a")]);
  await host.once();
  const opened = { ...readStoredConfig(home(A)), access: { folders: [], tools: { claude: true, commands: true } } };
  writeFileSync(path.join(home(A), "config.json"), JSON.stringify(opened));

  const moved = makeHost({ server: "http://127.0.0.1:4311", state, fetch: server.fetch }).host;
  expect(await moved.once()).toMatchObject({ status: "on", homes: [{ orgId: A, new: false }], gone: [] });
  expect(readStoredConfig(home(A))).toMatchObject({
    server: "http://127.0.0.1:4311",
    access: { tools: { claude: true, commands: true } },
  });
});

test("once: says why it wrote nothing", async () => {
  const { host, server } = makeHost({ exec: false });
  server.answer(404);
  expect(await host.once()).toEqual({ status: "off", homes: [], gone: [] });
  server.answer(401);
  expect(await host.once()).toEqual({ status: "refused", homes: [], gone: [] });
  server.answer(502);
  expect(await host.once()).toEqual({ status: "unreachable", homes: [], gone: [] });
  expect((await makeHost({ token: () => null }).host.once()).status).toBe("no_token");
});

test("host --once from the command line: one JSON line, as this computer's user, in the home's orgs on a Mac too", async () => {
  const state = tempDir("host-once-");
  dirs.push(state);
  writeFileSync(path.join(state, "token"), "host-token\n", { mode: 0o600 });
  const seen: unknown[] = [];
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      seen.push(await req.json());
      return Response.json({ orgs: [org(A, MA, "agm_a")] });
    },
  });
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "../../runner/main.ts"),
        "host",
        "--once",
        "--server",
        `http://127.0.0.1:${fake.port}`,
        "--token-file",
        path.join(state, "token"),
        "--name",
        "Ana's Mac",
        "--rotate",
        A,
      ],
      // HOME too: the organization's workspace goes in ~/agentes.
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, DOUGBOT_RUNNER_HOME: state, HOME: state } },
    );
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(out.trim().split("\n")).toHaveLength(1);
    // Without --state, where the agentes app keeps the homes it starts (not `host`'s own folder on a Mac).
    expect(JSON.parse(out)).toMatchObject({
      status: "on",
      homes: [{ orgId: A, new: true, home: path.join(state, "orgs", A) }],
      gone: [],
    });
    expect(seen[0]).toMatchObject({ name: "Ana's Mac", rotate: [A] });
    // Single-user, on Linux too: no system mode, no uid block.
    const stored = readStoredConfig(path.join(state, "orgs", A));
    expect(stored?.mode).toBeUndefined();
    expect(stored?.agentUidRange).toBeUndefined();
  } finally {
    await fake.stop(true);
  }
});

test("cached org snapshots stay fresh across config, agents.json, and egress-proxy.json changes and allocate O(N) blocks", async () => {
  const { host, server, home } = makeHost({ system: true, uidRange: [20000, 21999] });
  const orgs = Array.from({ length: 12 }, (_, i) => {
    const id = `0192a6b0-0000-7000-8000-${String(i + 1).padStart(12, "0")}`;
    const mid = `0192a6b0-0000-7000-9000-${String(i + 1).padStart(12, "0")}`;
    return org(id, mid, `agm_tok_${i}`, `Org ${i}`);
  });
  server.answer(orgs);
  await host.sync();

  // Every org gets a distinct non-overlapping 100-uid block in ascending order.
  const ranges = orgs.map((o) => readStoredConfig(home(o.orgId))?.agentUidRange);
  for (let i = 0; i < orgs.length; i++) {
    expect(ranges[i]).toEqual([20000 + i * 100, 20099 + i * 100]);
  }

  // guardState(), agentUids(), and egressProxies() reflect added and updated files immediately.
  const firstId = orgs[0]?.orgId as string;
  const secondId = orgs[1]?.orgId as string;
  expect(host.guardState()).toEqual({ uids: [], proxies: [] });

  writeFileSync(
    path.join(home(firstId), "agents.json"),
    JSON.stringify([{ id: "a1", user: "ag-aaaaaaaa", uid: 20001 }]),
  );
  writeFileSync(path.join(home(firstId), "egress-proxy.json"), JSON.stringify({ port: 41234 }));
  writeFileSync(
    path.join(home(secondId), "agents.json"),
    JSON.stringify([{ id: "a2", user: "ag-bbbbbbbb", uid: 20101 }]),
  );

  const snap = host.guardState();
  expect(snap.uids.sort()).toEqual([20001, 20101]);
  expect(snap.proxies).toEqual([{ uids: [20000, 20099], port: 41234 }]);
  expect(host.agentUids().sort()).toEqual([20001, 20101]);
  expect(host.egressProxies()).toEqual([{ uids: [20000, 20099], port: 41234 }]);

  // Modifying egress-proxy.json and deleting config.json both invalidate the cache immediately.
  writeFileSync(path.join(home(firstId), "egress-proxy.json"), JSON.stringify({ port: 45678 }));
  expect(host.egressProxies()).toEqual([{ uids: [20000, 20099], port: 45678 }]);
  rmSync(path.join(home(firstId), "config.json"));
  expect(host.agentUids()).toEqual([20101]);
  expect(host.egressProxies()).toEqual([]);
});
