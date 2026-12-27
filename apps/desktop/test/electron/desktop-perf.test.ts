import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushWidgetLogs, logWidget } from "../../electron/main/home-widgets/log";
import { generateAppIconPng } from "../../electron/main/local-apps/icons";
import {
  addLocalAppToDesktop,
  cleanupInstalledLocalApps,
  type InstallerEnv,
  installLocalApp,
  listInstalledApps,
} from "../../electron/main/local-apps/installer";
import { checked, displayName, downloadTarget } from "../../electron/main/main-window";
import { configurePaths } from "../../electron/main/paths";
import { answer, clearProtocolCache } from "../../electron/main/protocol";
import { labelOf, registerPage, resetPages, unregisterPage } from "../../electron/main/windows";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dougbot-desk-perf-"));
  clearProtocolCache();
  resetPages();
});

afterEach(() => {
  clearProtocolCache();
  resetPages();
  configurePaths(null);
  rmSync(root, { recursive: true, force: true });
});

describe("protocol packaged-asset cache", () => {
  test("caches immutable /assets/* and HTML templates while applying theme dynamically per request", async () => {
    const assetsDir = join(root, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const htmlFile = join(root, "index.html");
    const jsFile = join(assetsDir, "app-abc123.js");
    writeFileSync(htmlFile, '<html lang="en"><body>ok</body></html>', "utf8");
    writeFileSync(jsFile, "console.log('v1');", "utf8");

    const firstHtml = await answer({ url: "dougbot-desktop://app/index.html" }, { root, theme: () => "dark" });
    expect(firstHtml.status).toBe(200);
    expect(await firstHtml.text()).toBe('<html data-theme="dark" lang="en"><body>ok</body></html>');

    const firstJs = await answer({ url: "dougbot-desktop://app/assets/app-abc123.js" }, { root });
    expect(firstJs.status).toBe(200);
    expect(await firstJs.text()).toBe("console.log('v1');");

    // Mutate files on disk: packaged cache serves cached template & asset while still applying the fresh theme.
    writeFileSync(htmlFile, '<html lang="en"><body>mutated</body></html>', "utf8");
    writeFileSync(jsFile, "console.log('v2');", "utf8");

    const secondHtml = await answer({ url: "dougbot-desktop://app/index.html" }, { root, theme: () => "light" });
    expect(await secondHtml.text()).toBe('<html data-theme="light" lang="en"><body>ok</body></html>');

    const secondJs = await answer({ url: "dougbot-desktop://app/assets/app-abc123.js" }, { root });
    expect(await secondJs.text()).toBe("console.log('v1');");

    // Custom `read` bypasses cache (preserves test injection semantics).
    const custom = await answer(
      { url: "dougbot-desktop://app/assets/app-abc123.js" },
      { root, read: async () => Buffer.from("custom") },
    );
    expect(await custom.text()).toBe("custom");
  });
});

describe("local-apps batching and icon memoization", () => {
  test("generateAppIconPng memoizes identical palette/size PNG outputs", () => {
    const a = generateAppIconPng("la_app_one", 128);
    const b = generateAppIconPng("la_app_one", 128);
    expect(a).toBe(b);
    expect(a.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const small = generateAppIconPng("la_app_one", 64);
    expect(small.length).not.toBe(a.length);
  });

  test("cleanupInstalledLocalApps and addLocalAppToDesktop preserve registry integrity in a single write", () => {
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const desktopDir = join(homeDir, "Desktop");
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const env: InstallerEnv = {
      platform: "linux",
      homeDir,
      dataDir,
      desktopDir,
      env: { HOME: homeDir, XDG_DATA_HOME: join(homeDir, ".local", "share") },
    };
    const orgId = "11111111-1111-4111-8111-111111111111";
    const keepId = "la_KeepApp000000001";
    addLocalAppToDesktop({ orgId, appId: keepId, name: "Keep Me" }, env);
    for (let i = 0; i < 6; i++) {
      installLocalApp({ orgId, appId: `la_StaleApp0000000${i}`, name: `Stale ${i}` }, env);
    }
    expect(listInstalledApps(orgId, env)).toHaveLength(7);
    expect(cleanupInstalledLocalApps(orgId, [keepId], env)).toBe(6);
    expect(listInstalledApps(orgId, env).map((r) => r.appId)).toEqual([keepId]);
  });
});

describe("home-widgets async log queue and sync flush", () => {
  test("writes safe fields and strips unknown keys upon flushWidgetLogs", () => {
    configurePaths({
      home: root,
      platform: "linux",
      env: { XDG_CONFIG_HOME: join(root, ".config"), XDG_DATA_HOME: join(root, ".local/share") },
      resources: null,
    });
    logWidget({ event: "widget.sync", orgId: "org-1", latencyMs: 12, secretToken: "never-log" });
    logWidget({ event: "widget.done", orgId: "org-1", count: 3 });
    flushWidgetLogs();
    const logPath = join(root, ".local", "share", "app.dougbot.desktop", "logs", "window.log");
    const text = readFileSync(logPath, "utf8");
    expect(text).toContain('"event":"widget.sync"');
    expect(text).toContain('"event":"widget.done"');
    expect(text).not.toContain("secretToken");
    expect(text).not.toContain("never-log");
  });
});

describe("main-window fast validation and download collision scan", () => {
  test("downloadTarget with existsSync skips collisions using directory listing", () => {
    const dlDir = join(root, "downloads");
    mkdirSync(dlDir, { recursive: true });
    writeFileSync(join(dlDir, "report.pdf"), "x");
    for (let i = 1; i <= 15; i++) writeFileSync(join(dlDir, `report (${i}).pdf`), "x");
    expect(downloadTarget(dlDir, "report.pdf", existsSync)).toBe(join(dlDir, "report (16).pdf"));
    expect(downloadTarget(dlDir, "fresh.pdf", existsSync)).toBe(join(dlDir, "fresh.pdf"));
  });

  test("displayName and checked() preserve surrogate pairs and exact JSON size limits", () => {
    // 80 emoji code points (= 160 UTF-16 code units) must stay intact without splitting surrogate pairs.
    const emojis = "🚀".repeat(85);
    const clipped = displayName(emojis);
    expect(clipped).toBe("🚀".repeat(80));
    expect(displayName("bad\u0007name")).toBeNull();

    const orgId = "11111111-1111-4111-8111-111111111111";
    const ok = checked({
      kind: "islandAgents",
      orgId,
      agents: [
        {
          agentId: "agent-1",
          name: "Atlas",
          link: `/org/${orgId}/c/1`,
          appearance: { body: "teal", face: "happy", quotes: '"escaped"' },
        },
      ],
    });
    expect(ok.kind).toBe("islandAgents");

    // Appearance just over 1024 bytes when JSON-escaped must still be rejected identically to JSON.stringify().
    expect(() =>
      checked({
        kind: "islandAgents",
        orgId,
        agents: [
          {
            agentId: "agent-1",
            name: "Atlas",
            link: `/org/${orgId}/c/1`,
            appearance: { data: '"'.repeat(600) },
          },
        ],
      }),
    ).toThrow("bad agents");
  });
});

describe("windows reverse idToLabel map", () => {
  test("tracks register, replace, unregister and destroyed contents in O(1)", () => {
    let dead = false;
    const p1 = { id: 10, isDestroyed: () => dead, send: () => {} };
    const p2 = { id: 20, isDestroyed: () => false, send: () => {} };
    registerPage("popover", p1);
    expect(labelOf({ id: 10 })).toBe("popover");
    registerPage("popover", p2);
    expect(labelOf({ id: 10 })).toBeNull();
    expect(labelOf({ id: 20 })).toBe("popover");
    unregisterPage("popover", p1); // mismatched contents must not remove p2
    expect(labelOf({ id: 20 })).toBe("popover");
    unregisterPage("popover", p2);
    expect(labelOf({ id: 20 })).toBeNull();
    registerPage("prefs", p1);
    dead = true;
    expect(labelOf({ id: 10 })).toBeNull();
  });
});
