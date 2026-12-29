import { expect, test } from "bun:test";
import type { ExecFileOptions, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { parseRunnerFrame } from "@dougbot/adapters/machine-protocol";
import {
  dialFirstReachable,
  EgressObservation,
  orderDialAddresses,
  parseEgress,
  probeEgress,
  publicAddress,
} from "../../runner/egress";

test("egress accepts only public IPv4 and IPv6, including mapped forms", () => {
  for (const ip of ["8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) expect(publicAddress(ip)).toBe(true);
  for (const ip of [
    "no",
    "999.1.1.1",
    "127.0.0.1",
    "10.0.0.1",
    "172.31.1.2",
    "192.168.1.1",
    "100.64.1.1",
    "169.254.1.1",
    "0.0.0.0",
    "224.1.1.1",
    "198.18.1.1",
    "198.19.1.1",
    "::",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
  ])
    expect(publicAddress(ip)).toBe(false);
  expect(parseEgress({ ip: "8.8.8.8", country: "US", secret: "ignored" })).toEqual({ ip: "8.8.8.8", country: "US" });
  expect(parseEgress({ ip: "8.8.8.8", country: "XX" })).toEqual({ ip: "8.8.8.8" });
});
test("two failures keep an observation; three clear it, a new route restores it", () => {
  const seen = new EgressObservation();
  const first = seen.record({ ip: "8.8.8.8", country: "US" });
  expect(seen.record({ ip: "8.8.8.8", country: "US" })).toBe(first);
  expect(seen.record(null)).toBe(first);
  expect(seen.record({ ip: "127.0.0.1" })).toBe(first);
  expect(seen.record(null)).toEqual({ ip: null });
  expect(seen.record({ ip: "1.1.1.1" })).toEqual({ ip: "1.1.1.1" });
  seen.reset();
  expect(seen.current).toBeNull();
});
test("single-user probe sends no machine token and never follows a redirect", async () => {
  let init: RequestInit | undefined;
  const get = (async (url: URL, opts: RequestInit) => {
    expect(url.href).toBe("https://example.test/api/machines/ip");
    init = opts;
    return Response.json({ ip: "8.8.8.8", country: "US" });
  }) as typeof fetch;
  expect(await probeEgress("https://example.test/", undefined, get)).toEqual({ ip: "8.8.8.8", country: "US" });
  expect(init?.headers).toBeUndefined();
  expect(init?.redirect).toBe("error");
});
test("pong parses an observation and its explicit removal without trusting extra fields", () => {
  expect(
    parseRunnerFrame(
      JSON.stringify({ type: "pong", at: 1, egress: { ip: "8.8.8.8", country: "US", token: "ignored" } }),
    ),
  ).toEqual({ type: "pong", at: 1, egress: { ip: "8.8.8.8", country: "US" } });
  expect(parseRunnerFrame(JSON.stringify({ type: "pong", at: 2, egress: { ip: null } }))).toEqual({
    type: "pong",
    at: 2,
    egress: { ip: null },
  });
  expect(parseRunnerFrame(JSON.stringify({ type: "pong", at: 3, egress: { ip: "<script>" } }))).toEqual({
    type: "pong",
    at: 3,
  });
});

test("system probe ignores user curl settings and inherited proxy or loader variables", async () => {
  let captured: { file: string; args: string[]; options: ExecFileOptions } | undefined;
  const run = ((
    file: string,
    args: string[],
    options: ExecFileOptions,
    done: (err: null, stdout: string, stderr: string) => void,
  ) => {
    captured = { file, args, options };
    done(null, JSON.stringify({ ip: "8.8.8.8" }), "");
    return {};
  }) as unknown as typeof execFile;
  const user = { id: "agent1", user: "ag-a1b2c3d4", uid: 21000 };
  expect(await probeEgress("https://example.test", user, fetch, run, false)).toEqual({ ip: "8.8.8.8" });
  expect(captured?.options.env?.DOUGBOT_NETWORK_OBSERVATION).toBe("1");
  expect(captured?.file).toBe("/usr/bin/setpriv");
  expect(captured?.args.slice(0, 8)).toEqual([
    "--reuid=ag-a1b2c3d4",
    "--regid=ag-a1b2c3d4",
    "--init-groups",
    "--",
    "/usr/bin/curl",
    "-q",
    "--noproxy",
    "*",
  ]);
  await probeEgress("https://example.test", user, fetch, run, true);
  expect(captured?.file).toBe("/usr/bin/systemd-run");
  expect(captured?.args).toContain("--slice=agents-21000.slice");
  expect(captured?.args).toContain("/usr/bin/curl");
  // A host with rootless Podman adds the agent's containers service (CONTAINER_HOST, DOCKER_HOST, XDG_RUNTIME_DIR).
  const containers = new Set(["CONTAINER_HOST", "DOCKER_HOST", "XDG_RUNTIME_DIR"]);
  const keys = Object.keys(captured?.options.env ?? {}).filter((k) => !containers.has(k));
  expect(keys.sort()).toEqual([
    "ANDROID_ADB_SERVER_PORT",
    "DOUGBOT_NETWORK_OBSERVATION",
    "DOUGBOT_SHARED_BIN",
    "GRADLE_OPTS",
    "HOME",
    "LANG",
    "LOGNAME",
    "PATH",
    "SHELL",
    "USER",
  ]);
});

test("orderDialAddresses prefers IPv4 ahead of IPv6 and deduplicates", () => {
  expect(orderDialAddresses(["2a04:4e42:f::159", "151.101.204.159", "2a04:4e42:f::159", "151.101.140.159"])).toEqual([
    "151.101.204.159",
    "151.101.140.159",
    "2a04:4e42:f::159",
  ]);
  expect(orderDialAddresses(["2606:4700::1"])).toEqual(["2606:4700::1"]);
});

test("dialFirstReachable tries IPv4 first and falls back across addresses on error", async () => {
  const attempted: string[] = [];
  const fakeSocket = (succeeds: boolean) => {
    const s = Object.assign(new EventEmitter(), { destroy: () => {} }) as unknown as Socket;
    queueMicrotask(() => s.emit(succeeds ? "connect" : "error", succeeds ? undefined : new Error("ECONNREFUSED")));
    return s;
  };
  // Even when IPv6 is first in DNS (like pbs.twimg.com), IPv4 is tried first.
  const first = await dialFirstReachable(["2a04:4e42:f::159", "151.101.204.159"], 443, {
    timeoutMs: 2_000,
    connect: (host) => {
      attempted.push(host);
      return fakeSocket(host === "151.101.204.159");
    },
  });
  expect(first).toBeDefined();
  expect(attempted).toEqual(["151.101.204.159"]);

  // When IPv4 fails, falls back to IPv6 automatically.
  attempted.length = 0;
  const fallback = await dialFirstReachable(["2a04:4e42:f::159", "151.101.204.159"], 443, {
    timeoutMs: 2_000,
    connect: (host) => {
      attempted.push(host);
      return fakeSocket(host === "2a04:4e42:f::159");
    },
  });
  expect(fallback).toBeDefined();
  expect(attempted).toEqual(["151.101.204.159", "2a04:4e42:f::159"]);
});
