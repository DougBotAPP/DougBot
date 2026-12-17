import { describe, expect, test } from "bun:test";
import type { Machine } from "../src/api/types";
import {
  desktopUseCapability,
  localAppsCapability,
  machineControlCapabilities,
  personalBrowserCapability,
} from "../src/lib/machine-capabilities";

function baseMachine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "m-1",
    name: "PC Windows",
    kind: "connected",
    online: true,
    lastSeenAt: "2026-12-17T08:00:00Z",
    hostname: "win-pc",
    os: "windows",
    arch: "x64",
    runnerVersion: "1.0.0",
    execAllowed: true,
    pairedBy: { id: "u-1", name: "Lucas" },
    agents: [],
    workspace: null,
    canManage: true,
    createdAt: "2026-12-17T08:00:00Z",
    access: { folders: [], tools: { claude: true, codex: false, commands: true, browser: true, desktop: false } },
    desktopUse: { available: false, reason: "Desktop use runs on Linux computers only", code: "desktop_use_linux" },
    apps: { available: true, reason: null, code: null, serverEnabled: false },
    ...overrides,
  };
}

describe("machineControlCapabilities", () => {
  test("Windows paired PC with PERSON_APPS_ENABLED off on server and Chrome panel disconnected", () => {
    const caps = machineControlCapabilities(baseMachine(), { connected: false, allowed: false, mode: null });
    expect(caps.show).toBe(true);
    expect(caps.targetedOnDemand).toBe(true);
    expect(caps.localApps).toEqual({ kind: "server_disabled" });
    expect(caps.desktopUse).toEqual({ kind: "platform_unsupported", os: "windows" });
    expect(caps.personalBrowser).toEqual({ kind: "disconnected" });
  });

  test("Windows paired PC with PERSON_APPS_ENABLED on and Chrome panel connected", () => {
    const caps = machineControlCapabilities(
      baseMachine({ apps: { available: true, reason: null, code: null, serverEnabled: true } }),
      { connected: true, allowed: true, mode: "approve" },
    );
    expect(caps.localApps).toEqual({ kind: "ready" });
    expect(caps.desktopUse).toEqual({ kind: "platform_unsupported", os: "windows" });
    expect(caps.personalBrowser).toEqual({ kind: "connected", allowed: true, mode: "approve" });
  });

  test("Linux server in system mode reports apps unavailable and desktopUse switched off cleanly", () => {
    const linux = baseMachine({
      name: "Linux Server",
      kind: "host",
      os: "linux",
      agents: [{ id: "a-1", name: "Ada", handle: "ada" }],
      apps: { available: false, reason: "Agents work as their own users", code: "apps_own_users", serverEnabled: true },
      desktopUse: { available: true, reason: null, code: null },
      access: { folders: [], tools: { claude: true, codex: true, commands: true, desktop: false } },
    });
    const caps = machineControlCapabilities(linux, null);
    expect(caps.targetedOnDemand).toBe(false);
    expect(caps.localApps).toEqual({
      kind: "unavailable",
      code: "apps_own_users",
      reason: "Agents work as their own users",
    });
    expect(caps.desktopUse).toEqual({ kind: "switched_off", missing: ["desktop"] });
    expect(caps.personalBrowser).toEqual({ kind: "unknown" });
  });

  test("Managed workspace computer hides the personal controls card", () => {
    const managed = baseMachine({ kind: "managed", os: "other", apps: null, desktopUse: null });
    expect(machineControlCapabilities(managed).show).toBe(false);
    expect(localAppsCapability({ apps: null })).toEqual({ kind: "unknown" });
    expect(desktopUseCapability(managed)).toEqual({ kind: "unknown" });
    expect(personalBrowserCapability(undefined)).toEqual({ kind: "unknown" });
  });

  test("Connected Mac with native desktopUse requires only desktop switch (not commands)", () => {
    const mac = baseMachine({
      os: "darwin",
      desktopUse: { available: true, reason: null, code: null },
      access: { folders: [], tools: { claude: false, codex: false, commands: false, desktop: true } },
    });
    expect(desktopUseCapability(mac)).toEqual({ kind: "ready" });
  });
});
