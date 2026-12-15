import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCookieJar } from "../../electron/main/cookies";
import { CoverView } from "../../electron/main/cover";
import { registerHooks, resetHooks } from "../../electron/main/hooks";
import * as local from "../../electron/main/local-server";
import { configurePaths } from "../../electron/main/paths";
import {
  enableTunnel,
  setAddress,
  tunnelEnabled,
  tunnelReport,
  waitForTunnel,
} from "../../electron/main/public-tunnel";
import {
  envGet,
  Folder,
  freePort,
  loopbackUrl,
  prepare,
  readEnv,
  sha256Hex,
  writeEnv,
} from "../../electron/main/server-folder";
import * as servers from "../../electron/main/servers";
import { resetPages } from "../../electron/main/windows";
import * as workspaces from "../../electron/main/workspaces";

const address = "https://ana.doug.example";
const instance = (status: string, url = address) =>
  JSON.stringify({ url, publicTunnel: { status, token: "discard-this" }, extra: "ignored" });

const fakeServer = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const folder = process.argv.at(-1);
if (process.argv.includes("migrate")) {
  mkdirSync(folder + "/db", {recursive:true});
  process.exit(0);
}
const env = readFileSync(folder + "/.env", "utf8");
const port = Number(/^PORT=([0-9]+)$/m.exec(env)[1]);
const managed = /^PUBLIC_TUNNEL=on$/m.test(env);
Bun.serve({ hostname: "127.0.0.1", port, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === "/api/health") return Response.json({ ok: true });
  if (path === "/api/instance" && managed) return new Response(readFileSync(folder + "/instance.json"));
  if (path === "/api/app/me") return Response.json({ user: { id: "ana" } });
  if (path === "/api/app/auth-config") {
    const hash = process.env.OWNER_CLAIM_SHA256;
    if (hash) writeFileSync(folder + "/proof", hash);
    return Response.json({ ownerGoogle: managed, ownerClaim: !!hash });
  }
  if (path === "/api/auth/owner-key") {
    writeFileSync(folder + "/used-key", "");
    return Response.json({ token: "fakeOwnerHandoverToken", userId: "ana" });
  }
  return new Response(null, { status: 404 });
} });
writeFileSync(folder + "/server.json", JSON.stringify({ pid: process.pid }));
`;

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await Bun.sleep(20);
  expect(check()).toBe(true);
}

for (const cancel of [false, true]) {
  test(`Google setup refuses an unrelated origin, then publishes before registration (${cancel ? "cancel" : "finish"})`, async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "dougbot-managed-"));
    const resources = join(root, "resources");
    const opened: string[] = [];
    resetPages();
    local.resetLocalServer();
    configurePaths({ home: root, platform: "linux", env: { XDG_CONFIG_HOME: join(root, "config") }, resources });
    servers.load();
    workspaces.setIsHere(local.isHere, local.waitingForTunnel);
    try {
      for (const part of ["server", "web", "bin"]) mkdirSync(join(resources, part), { recursive: true });
      writeFileSync(join(resources, "server", "native.js"), fakeServer);
      writeFileSync(join(resources, "web", "index.html"), "");
      writeFileSync(join(resources, "bin", "agentes-runner"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
        mode: 0o755,
      });
      const desktop: string[] = [];
      registerHooks({
        showUrl: (url) => {
          desktop.push(url);
        },
        openOwnerLink: async (url) => {
          opened.push(url);
        },
      });
      const folder = local.folder();
      mkdirSync(folder.path, { recursive: true });
      const report = (url: string, ownerClaim: boolean) =>
        writeFileSync(
          join(folder.path, "instance.json"),
          JSON.stringify({ publicTunnel: { status: "ready" }, url, ownerClaim }),
        );
      const choice = { google: true, reach: "managed" as const, usage: false };
      expect(local.validChoice(choice)).toBe(true);
      expect(local.validChoice({ ...choice, reach: false })).toBe(false);
      expect(local.validChoice({ ...choice, name: "Ana", email: "ana@example.com" })).toBe(false);
      report(address, true);
      await expect(local.setUp(choice)).rejects.toBe("reach");
      expect(opened).toEqual([]);
      expect(tunnelEnabled(readEnv(folder))).toBe(false);
      expect(envGet(readEnv(folder), "OWNER_CLAIM_SHA256")).toBeNull();
      const origin = "https://new.mydoug.app";
      report(origin, true);
      const setup = local.setUp({ ...choice, language: "pt-BR" });
      await Promise.race([setup, until(() => opened.length > 0)]);
      expect(opened).toHaveLength(1);
      const page = new URL(opened[0] ?? "");
      expect(page.origin + page.pathname).toBe(`${origin}/owner`);
      const params = new URLSearchParams(page.hash.slice(1));
      expect(params.get("google")).toBe("1");
      expect(params.get("lang")).toBe("pt-BR");
      const claim = params.get("claim") ?? "";
      expect(claim).toHaveLength(43);
      expect(claim).not.toBe(readFileSync(folder.ownerKey(), "utf8").trim());
      expect(readEnv(folder)).not.toContain(claim);
      expect(readFileSync(join(folder.path, "proof"), "utf8")).toBe(sha256Hex(claim));
      expect(envGet(readEnv(folder), "OWNER_CLAIM_SHA256")).toBeNull();
      expect(existsSync(join(folder.path, "used-key"))).toBe(false);
      expect(local.status(false).owner).toBe(false);
      if (cancel) {
        local.cancelSetup();
        await expect(setup).rejects.toBe("cancelled");
        expect(desktop).toEqual([]);
        expect(existsSync(folder.db())).toBe(true);
        expect(tunnelEnabled(readEnv(folder))).toBe(false);
        expect(local.status(false).run).toBe(false);
        await local.setUp({ reach: false, usage: false, name: "Ana", email: "ana@example.com" });
        expect(desktop).toEqual([`${local.loopback()}/desktop/handover#token=fakeOwnerHandoverToken`]);
        return;
      }
      report(origin, false);
      await setup;
      expect(local.status(false).owner).toBe(true);
      expect(desktop).toEqual([`${origin}/desktop/handover#token=fakeOwnerHandoverToken`]);
      await expect(local.setUp(choice)).rejects.toBe("database");
      expect(local.status(false).owner).toBe(true);
      expect(envGet(readEnv(folder), "OWNER_CLAIM_SHA256")).toBeNull();
    } finally {
      await local.shutdown();
      local.resetLocalServer();
      workspaces.setIsHere(() => false);
      resetHooks();
      for (const server of servers.get().servers) servers.remove(server);
      configurePaths(null);
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
}

test("the actual desktop supervisor follows a checked address, rechecks on restart and rolls back locally", async () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "dougbot-managed-"));
  const resources = join(root, "resources");
  const opened: string[] = [];
  resetPages();
  local.resetLocalServer();
  configurePaths({ home: root, platform: "linux", env: { XDG_CONFIG_HOME: join(root, "config") }, resources });
  servers.load();
  workspaces.setIsHere(local.isHere, local.waitingForTunnel);
  const loaded: string[] = [];
  const cover = new CoverView({
    id: 1,
    site: () => servers.current(),
    partition: "",
    window: {
      isDestroyed: () => false,
      webContents: {
        loadURL: async (url: string) => {
          loaded.push(url);
        },
      },
    } as unknown as ConstructorParameters<typeof CoverView>[0]["window"],
  });
  try {
    for (const part of ["server", "web", "bin"]) mkdirSync(join(resources, part), { recursive: true });
    writeFileSync(join(resources, "server", "native.js"), fakeServer);
    writeFileSync(join(resources, "web", "index.html"), "");
    writeFileSync(join(resources, "bin", "agentes-runner"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
      mode: 0o755,
    });
    registerHooks({
      showUrl: (url) => {
        opened.push(url);
      },
    });
    setCookieJar({
      get: async () => [{ name: "session", value: "test", domain: "127.0.0.1", path: "/" }],
      remove: async () => {},
    });
    const folder = local.folder();
    await prepare(folder, false, freePort);
    const report = (state: string) => writeFileSync(join(folder.path, "instance.json"), instance(state));
    local.startFromWindow();
    await until(local.isRunning);
    const initial = local.loopback() as string;
    servers.choose(initial);
    expect(await local.retryTunnelFromCover()).toBe(false);
    report("ready");
    expect(await local.reachFromWindow("managed")).toEqual({ ok: true, url: address });
    expect(servers.current()?.origin).toBe(address);
    expect(opened).toEqual([`${address}/desktop/handover#token=fakeOwnerHandoverToken`]);
    expect(await local.answersWithin(address, 0)).toBe(true);
    expect(local.waitingForTunnel(address)).toBe(false);
    expect(await local.retryTunnelFromCover()).toBe(false);
    report("suspended");
    await local.restartFromWindow();
    await until(() => local.status(false).publicTunnel === "suspended");
    expect(await local.answersWithin(address, 0)).toBe(false);
    expect(local.waitingForTunnel(address)).toBe(true);
    expect(local.waitingForTunnel("https://other.doug.example")).toBe(false);
    expect(cover.deferForTunnel(new URL(`${address}/org/ana/home`))).toBe(true);
    cover.loadAgain();
    expect(loaded).toEqual([]);
    await expect(workspaces.withSession(address, "GET", "/api/app/me", null)).rejects.toBe("not_ready");
    expect(local.status(false).tailnetDown).toBe(false);
    report("ready");
    expect(await local.retryTunnelFromCover()).toBe(true);
    await until(() => local.status(false).publicTunnel === "ready");
    expect(servers.current()?.origin).toBe(address);
    expect(await local.answersWithin(address, 0)).toBe(true);
    cover.loadAgain();
    expect(loaded).toEqual([`${address}/org/ana/home`]);
    expect(await local.reachFromWindow(false)).toEqual({ ok: true, url: initial });
    expect(servers.current()?.origin).toBe(initial);
    expect(tunnelEnabled(readEnv(folder))).toBe(false);
    report("capacity");
    expect(await local.reachFromWindow("managed")).toEqual({ ok: false, problem: { reason: "capacity" } });
    expect(servers.current()?.origin).toBe(initial);
    expect(local.status(false)).toMatchObject({
      reach: false,
      publicTunnel: null,
      publicUrl: initial,
      phase: "running",
    });
  } finally {
    cover.dispose();
    await local.shutdown();
    local.resetLocalServer();
    workspaces.setIsHere(() => false);
    setCookieJar(null);
    resetHooks();
    for (const server of servers.get().servers) servers.remove(server);
    configurePaths(null);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

describe("loopback instance report", () => {
  test("only a ready HTTPS origin can become a desktop handover destination", () => {
    expect(tunnelReport(instance("ready"))).toEqual({ status: "ready", url: address });
    for (const status of ["starting", "capacity", "suspended", "owner_required", "unavailable"] as const) {
      expect(tunnelReport(instance(status))).toEqual({ status });
    }
    for (const url of [
      "http://ana.doug.example",
      "https://user@ana.doug.example",
      "https://localhost",
      "https://127.0.0.1",
      "https://name.localhost",
      `${address}:8080`,
      `${address}/login`,
      `${address}?token=bad`,
      `${address}#bad`,
    ])
      expect(tunnelReport(instance("ready", url))).toEqual({ status: "unavailable" });
    for (const body of ["null", "not json", JSON.stringify({ url: address }), instance("unknown")]) {
      expect(tunnelReport(body)).toEqual({ status: "unavailable" });
    }
  });

  test("a late answer after cancellation is ignored, and a pending check times out", async () => {
    let cancelled = false;
    const result = await waitForTunnel(
      async () => {
        cancelled = true;
        return tunnelReport(instance("ready"));
      },
      () => cancelled,
    );
    expect(result).toEqual({ ok: false, problem: { reason: "stopped" } });
    for (const report of [null, tunnelReport(instance("starting"))]) {
      expect(
        await waitForTunnel(
          async () => report,
          () => false,
          0,
        ),
      ).toEqual({ ok: false, problem: { reason: "unavailable" } });
    }
  });
});

describe("the server here's managed address", () => {
  let folder: Folder;
  const settings = () => {
    const env = readEnv(folder);
    return [envGet(env, "PUBLIC_TUNNEL"), envGet(env, "PUBLIC_URL")];
  };
  beforeEach(() => {
    folder = new Folder(mkdtempSync(join(tmpdir(), "dougbot-tunnel-")));
    writeEnv(folder, [
      ["PORT", "4311"],
      ["PUBLIC_URL", loopbackUrl(4311)],
      ["TELEMETRY", "off"],
    ]);
  });
  afterEach(() => rmSync(folder.path, { recursive: true, force: true }));

  test("one restart with loopback, then publish only after the server checks HTTPS", async () => {
    const starts: ReturnType<typeof settings>[] = [];
    let reads = 0;
    const result = await enableTunnel(
      folder,
      async () => {
        starts.push(settings());
      },
      () =>
        waitForTunnel(
          async () => {
            expect(settings()).toEqual(["on", loopbackUrl(4311)]);
            return tunnelReport(instance(++reads === 1 ? "starting" : "ready"));
          },
          () => false,
        ),
    );
    expect(starts).toEqual([["on", loopbackUrl(4311)]]);
    expect(reads).toBe(2);
    expect(result).toEqual({ ok: true, url: address });
    expect(settings()).toEqual(["on", address]);
    expect(readEnv(folder)).not.toContain("discard-this");
    expect(envGet(readEnv(folder), "TELEMETRY")).toBe("off");
    setAddress(folder, loopbackUrl(4311), false);
    expect(settings()).toEqual(["off", loopbackUrl(4311)]);
    setAddress(folder, "https://ana.tail123.ts.net", false);
    expect(tunnelEnabled(readEnv(folder))).toBe(false);
  });

  test("an existing opt-in can recheck and move without another restart", async () => {
    setAddress(folder, "https://old.doug.example", true);
    let starts = 0;
    const result = await enableTunnel(
      folder,
      async () => {
        starts++;
      },
      async () => ({ ok: true, url: address }),
    );
    expect(result).toEqual({ ok: true, url: address });
    expect(settings()).toEqual(["on", address]);
    expect(starts).toBe(0);
  });

  test("on failure or cancellation restart locally, using the port the server actually got", async () => {
    for (const reason of ["capacity", "suspended", "owner_required", "unavailable", "stopped"] as const) {
      writeEnv(folder, [["PORT", "4311"]]);
      const starts: ReturnType<typeof settings>[] = [];
      const result = await enableTunnel(
        folder,
        async () => {
          starts.push(settings());
          writeEnv(folder, [["PORT", "4312"]]);
        },
        async () => ({ ok: false, problem: { reason } }),
      );
      expect(result).toEqual({ ok: false, problem: { reason } });
      expect(starts).toEqual([
        ["on", loopbackUrl(4311)],
        ["off", loopbackUrl(4312)],
      ]);
      expect(settings()).toEqual(["off", loopbackUrl(4312)]);
    }
  });

  test("distinguishes a failed start from a failed local recovery", async () => {
    for (const recovery of [true, false]) {
      const result = await enableTunnel(
        folder,
        async () => {
          if (!recovery || tunnelEnabled(readEnv(folder))) throw new Error("server did not start");
        },
        async () => ({ ok: true, url: address }),
      );
      expect(result).toEqual({ ok: false, problem: { reason: recovery ? "start" : "back" } });
      expect(settings()).toEqual(["off", loopbackUrl(4311)]);
    }
  });
});
