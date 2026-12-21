import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { desktopDmMode, desktopDmSurface, onDesktopDmModeChange, setDesktopDmMode } from "@/lib/desktop-env";
import { STORAGE_KEYS, storage } from "@/lib/storage";

const setDesktop = (bridge: object | undefined) => {
  (window as { __agentesDesktop?: object }).__agentesDesktop = bridge;
};

beforeEach(() => {
  storage.remove(STORAGE_KEYS.desktopDmMode);
  setDesktop(undefined);
});

afterEach(() => {
  storage.remove(STORAGE_KEYS.desktopDmMode);
  setDesktop(undefined);
});

test("desktop DM mode defaults to separate on desktop and shares web/mobile when set to shared", () => {
  // Outside the desktop app, surface is always undefined regardless of stored preference.
  expect(desktopDmMode()).toBe("separate");
  expect(desktopDmSurface()).toBeUndefined();

  // Inside the desktop app, separate keeps `desktop` surface; shared clears it to match web & mobile.
  setDesktop({ platform: "mac", engine: "electron" });
  expect(desktopDmSurface()).toBe("desktop");

  let events = 0;
  const off = onDesktopDmModeChange(() => {
    events++;
  });
  setDesktopDmMode("shared");
  expect(events).toBe(1);
  expect(desktopDmMode()).toBe("shared");
  expect(desktopDmSurface()).toBeUndefined();

  setDesktopDmMode("separate");
  expect(events).toBe(2);
  expect(desktopDmMode()).toBe("separate");
  expect(desktopDmSurface()).toBe("desktop");
  off();
});

test("index.html early boot prefetch respects agentes.desktop.dmMode", () => {
  const html = readFileSync(path.join(import.meta.dir, "../index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
  const bootScript = scripts.find((s) => s.includes("__agentesEarlyFetch"));
  expect(bootScript).toBeDefined();

  const runBoot = (mode: "separate" | "shared" | null) => {
    const fetched: string[] = [];
    if (mode === null) storage.remove(STORAGE_KEYS.desktopDmMode);
    else storage.set(STORAGE_KEYS.desktopDmMode, mode);
    setDesktop({ platform: "mac", engine: "electron" });
    delete (window as { __agentesEarlyFetch?: unknown }).__agentesEarlyFetch;
    const origFetch = window.fetch;
    const origGlobalFetch = globalThis.fetch;
    const stub = ((url: string) => {
      fetched.push(url);
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    window.fetch = stub;
    globalThis.fetch = stub;
    window.history.replaceState({}, "", "/org/11111111-1111-4111-8111-111111111111");
    try {
      new Function(bootScript ?? "")();
    } finally {
      window.fetch = origFetch;
      globalThis.fetch = origGlobalFetch;
    }
    return fetched.find((u) => u.includes("/boot"));
  };

  expect(runBoot(null)).toBe("/api/app/organizations/11111111-1111-4111-8111-111111111111/boot?surface=desktop");
  expect(runBoot("separate")).toBe("/api/app/organizations/11111111-1111-4111-8111-111111111111/boot?surface=desktop");
  expect(runBoot("shared")).toBe("/api/app/organizations/11111111-1111-4111-8111-111111111111/boot");
});
