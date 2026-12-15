import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvolutionGoGateway } from "@dougbot/adapters";
import { createWhatsAppLocal, findWhatsAppLocal, startWhatsAppLocal, whatsappLocalEnv } from "../src/whatsapp-local";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "dougbot-wa-local-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const silentLog = { info() {}, warn() {} };

describe("findWhatsAppLocal", () => {
  test("prefers explicit override, then PATH, then sidecar bin/ on every platform", () => {
    const none = { which: () => null, execPath: "/x/bun", argv1: undefined };
    expect(
      findWhatsAppLocal("/custom/dougbot-whatsapp", {
        ...none,
        exists: (f) => f === "/custom/dougbot-whatsapp",
      }),
    ).toBe("/custom/dougbot-whatsapp");
    expect(findWhatsAppLocal("/missing/dougbot-whatsapp", { ...none, exists: () => false })).toBeNull();
    expect(
      findWhatsAppLocal(undefined, {
        platform: "darwin",
        which: () => null,
        execPath: "/Applications/DougBot.app/Contents/Resources/bin/agentes-runner",
        argv1: undefined,
        exists: (f) => f === "/Applications/DougBot.app/Contents/Resources/bin/dougbot-whatsapp",
      }),
    ).toBe("/Applications/DougBot.app/Contents/Resources/bin/dougbot-whatsapp");
    expect(
      findWhatsAppLocal(undefined, {
        platform: "win32",
        which: () => null,
        execPath: "C:\\DougBot\\resources\\bin\\agentes-runner.exe",
        argv1: undefined,
        exists: (f) => f === "C:\\DougBot\\resources\\bin\\dougbot-whatsapp.exe",
      }),
    ).toBe("C:\\DougBot\\resources\\bin\\dougbot-whatsapp.exe");
  });
});

describe("whatsappLocalEnv", () => {
  test("passes only gateway config and never leaks server secrets", () => {
    const env = whatsappLocalEnv(
      { port: 14567, apiKey: "gw-key", dataDir: "/data/whatsapp" },
      {
        platform: "darwin",
        tmp: "/tmp",
        env: {
          PATH: "/usr/local/bin:/usr/bin",
          DOUGBOT_SECRET: "super-secret",
          DATABASE_URL: "postgres://secret",
          ANTHROPIC_API_KEY: "sk-ant-leak",
        },
      },
    );
    expect(env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/data/whatsapp",
      TMPDIR: "/tmp",
      HOST: "127.0.0.1",
      PORT: "14567",
      GLOBAL_API_KEY: "gw-key",
      DATA_DIR: "/data/whatsapp",
      OS_NAME: "DougBot",
      CONNECT_ON_STARTUP: "true",
    });
    expect(env.DOUGBOT_SECRET).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("preserves required Windows system variables case-insensitively", () => {
    const env = whatsappLocalEnv(
      { port: 14568, apiKey: "gw-key", dataDir: "C:\\Users\\ana\\.agentes\\whatsapp" },
      {
        platform: "win32",
        tmp: "C:\\Temp",
        env: {
          Path: "C:\\Windows\\System32",
          SystemRoot: "C:\\Windows",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          DOUGBOT_SECRET: "leak",
        },
      },
    );
    expect(env.PATH).toBe("C:\\Windows\\System32");
    expect(env.SYSTEMROOT).toBe("C:\\Windows");
    expect(env.COMSPEC).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(env.USERPROFILE).toBe("C:\\Users\\ana\\.agentes\\whatsapp");
    expect(env.DOUGBOT_SECRET).toBeUndefined();
  });
});

describe("startWhatsAppLocal", () => {
  test("stays off when an external gateway is already configured or WHATSAPP_LOCAL=off", async () => {
    expect(
      await startWhatsAppLocal(
        {
          WHATSAPP_GATEWAY_URL: "http://whatsapp:8080",
          WHATSAPP_GATEWAY_KEY: "ext-key",
          WHATSAPP_LOCAL: "on",
          WHATSAPP_LOCAL_BIN: "/nonexistent",
          WHATSAPP_LOCAL_DIR: undefined,
          WHATSAPP_LOCAL_PORT: 0,
          FILES_DIR: undefined,
        },
        silentLog,
      ),
    ).toBeNull();
    expect(
      await startWhatsAppLocal(
        {
          WHATSAPP_GATEWAY_URL: undefined,
          WHATSAPP_GATEWAY_KEY: undefined,
          WHATSAPP_LOCAL: "off",
          WHATSAPP_LOCAL_BIN: undefined,
          WHATSAPP_LOCAL_DIR: undefined,
          WHATSAPP_LOCAL_PORT: 0,
          FILES_DIR: undefined,
        },
        silentLog,
      ),
    ).toBeNull();
  });

  test("spawns a local gateway binary on loopback, speaks the Evolution Go contract, and stops cleanly", async () => {
    const dir = tempDir();
    // Use a real compiled binary when provided via env, else a tiny Bun-backed HTTP mock binary.
    const realBin = process.env.TEST_WHATSAPP_LOCAL_BIN;
    let bin: string;
    if (realBin && existsSync(realBin)) {
      bin = realBin;
    } else {
      const script = join(dir, "mock-whatsapp.ts");
      writeFileSync(
        script,
        `
const port = Number(process.env.PORT);
const key = process.env.GLOBAL_API_KEY;
const instances = new Map<string, { id: string; token: string }>();
Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/instance/create" && req.method === "POST") {
      if (req.headers.get("apikey") !== key) return Response.json({ error: "unauthorized" }, { status: 401 });
      const body = (await req.json()) as { token: string };
      const id = "inst-1";
      instances.set(body.token, { id, token: body.token });
      return Response.json({ data: { id } });
    }
    if (url.pathname === "/instance/status") {
      if (!instances.has(req.headers.get("apikey") ?? "")) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({ data: { Connected: false, LoggedIn: false } });
    }
    if (url.pathname.startsWith("/instance/delete/") && req.method === "DELETE") {
      if (req.headers.get("apikey") !== key) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({ data: { deleted: true } });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  },
});
`,
      );
      bin = join(dir, "dougbot-whatsapp");
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
      chmodSync(bin, 0o755);
    }

    const local = await createWhatsAppLocal({
      bin,
      dataDir: join(dir, "data"),
      apiKey: "local-secret-key",
      port: 0,
      log: silentLog,
    });
    try {
      expect(await local.healthy()).toBe(true);
      const gateway = createEvolutionGoGateway({
        url: () => local.url,
        apiKey: local.apiKey,
        name: "whatsapp-local",
      });
      expect(gateway.name).toBe("whatsapp-local");
      const { instanceId } = await gateway.createInstance({ name: "Principal", token: "tok-local-1" });
      expect(instanceId.length).toBeGreaterThan(0);
      expect(await gateway.status("tok-local-1")).toEqual({ connected: false, loggedIn: false });
      await gateway.deleteInstance(instanceId);
    } finally {
      await local.close();
    }
    expect(await local.healthy()).toBe(false);
  });
});
