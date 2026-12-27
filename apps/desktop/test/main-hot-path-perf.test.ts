import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideApi } from "../electron/main/api";
import { addDesktopShortcut, desktopShortcutPathFor } from "../electron/main/local-apps/desktop";
import { installLauncher } from "../electron/main/local-apps/launchers";
import { httpWithin } from "../electron/main/loopback-http";
import { configurePaths } from "../electron/main/paths";
import {
  POLL_INTERVAL_FAR_MS,
  POLL_INTERVAL_IDLE_MS,
  POLL_INTERVAL_MID_MS,
  POLL_INTERVAL_NEAR_MS,
  PointerForwardingGate,
  STATIONARY_IDLE_MS,
  stationaryPollInterval,
} from "../electron/main/pointer-forwarding-gate";
import { runners } from "../electron/main/runners";
import {
  create as createTray,
  refreshComputerUse,
  refresh as refreshTray,
  resetTray,
  setComputerUse,
} from "../electron/main/tray";
import { prewarmPopover, resetUiWindows, setLeaving } from "../electron/main/ui-windows";

const readDesktop = (rel: string) => Bun.file(new URL(`../${rel}`, import.meta.url).pathname).text();

describe("PointerForwardingGate stationary cursor backoff", () => {
  test("backs off stationary cursor polling up to 500ms and snaps back immediately on 1px movement", () => {
    let cursor = { x: 25, y: 120 }; // near bounds (distance = 23px <= 60px)
    const bounds = { x: 50, y: 100, width: 200, height: 100 };
    const delays: number[] = [];
    const pending: { fn: (() => void) | null } = { fn: null };
    let nextId = 1;

    const gate = new PointerForwardingGate({
      getCursorScreenPoint: () => cursor,
      isWindowVisible: () => true,
      getBounds: () => bounds,
      setForwarding: () => undefined,
      sendMouseMove: () => undefined,
      setTimeout: (cb, ms) => {
        delays.push(ms);
        pending.fn = cb;
        return nextId++ as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {
        pending.fn = null;
      },
    });

    // Simulate 60 seconds with stationary near cursor.
    let elapsed = 0;
    let wakeups = 0;
    gate.sync();
    while (elapsed < 60_000 && pending.fn) {
      const step = delays.at(-1) ?? POLL_INTERVAL_NEAR_MS;
      elapsed += step;
      wakeups++;
      const cb = pending.fn;
      pending.fn = null;
      cb();
    }

    // Initial tick uses 50ms near interval; once stationary past 2s, backs off to 500ms.
    expect(delays[0]).toBe(POLL_INTERVAL_NEAR_MS);
    expect(delays.at(-1)).toBe(POLL_INTERVAL_IDLE_MS);
    // Baseline at constant 50ms = 1200 wakeups/min; backed off must be >80% fewer.
    expect(wakeups).toBeLessThan(180);

    // A 1px movement snaps immediately back to 50ms.
    cursor = { x: 26, y: 120 };
    const cb = pending.fn;
    pending.fn = null;
    cb?.();
    expect(delays.at(-1)).toBe(POLL_INTERVAL_NEAR_MS);
    gate.dispose();
  });

  test("stationaryPollInterval preserves initial interval below threshold and caps at POLL_INTERVAL_IDLE_MS", () => {
    expect(stationaryPollInterval(POLL_INTERVAL_NEAR_MS, 0)).toBe(POLL_INTERVAL_NEAR_MS);
    expect(stationaryPollInterval(POLL_INTERVAL_MID_MS, 400)).toBe(POLL_INTERVAL_MID_MS);
    expect(stationaryPollInterval(POLL_INTERVAL_FAR_MS, STATIONARY_IDLE_MS)).toBe(POLL_INTERVAL_IDLE_MS);
    expect(stationaryPollInterval(POLL_INTERVAL_NEAR_MS, STATIONARY_IDLE_MS * 10)).toBe(POLL_INTERVAL_IDLE_MS);
  });
});

describe("loopback-http socket timeout and chunked parsing", () => {
  test("parses multi-chunk chunked responses and times out stalled sockets cleanly", async () => {
    const server = createServer((socket) => {
      socket.once("data", (buf) => {
        const req = buf.toString("utf8");
        if (req.includes("/slow")) {
          // Intentionally stall to trigger socket.setTimeout(readMs).
          return;
        }
        socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
        setTimeout(() => {
          socket.write('5\r\n{"ok"\r\n');
          setTimeout(() => {
            socket.end("6\r\n:true}\r\n0\r\n\r\n");
          }, 5);
        }, 5);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");

    try {
      const ok = await httpWithin(addr.port, "GET", "/ok", null, 1_000);
      expect(ok).toEqual({ status: 200, body: '{"ok":true}' });

      const started = Date.now();
      const timedOut = await httpWithin(addr.port, "GET", "/slow", null, 80);
      expect(timedOut).toBeNull();
      expect(Date.now() - started).toBeLessThan(800);
    } finally {
      server.close();
    }
  });
});

describe("local-apps launcher and desktop shortcut optimizations", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("macOS installLauncher writes identical in-memory PNG bytes without re-reading iconPath", () => {
    const root = mkdtempSync(join(tmpdir(), "dougbot-launcher-"));
    dirs.push(root);
    const installed = installLauncher(
      { platform: "darwin", homeDir: root, dataDir: join(root, "data"), env: {} },
      { orgId: "org1", appId: "la_1234567890abcdef", name: "My App" },
    );
    const dataIcon = readFileSync(installed.iconPath);
    const bundleIcon = readFileSync(join(installed.launcherPath, "Contents", "Resources", "icon.png"));
    expect(dataIcon.length).toBeGreaterThan(0);
    expect(bundleIcon.equals(dataIcon)).toBe(true);
  });

  test("addDesktopShortcut creates expected shortcut cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "dougbot-desktop-"));
    dirs.push(root);
    const env = {
      platform: "linux" as const,
      homeDir: root,
      dataDir: join(root, "data"),
      desktopDir: join(root, "Desktop"),
      env: {},
    };
    const input = { orgId: "org1", appId: "la_abcdef1234567890", name: "Board" };
    const path = addDesktopShortcut(env, input);
    expect(path).toBe(desktopShortcutPathFor(env, input));
  });
});

describe("tray menu fingerprinting and refreshComputerUse coalescing", () => {
  const dirs: string[] = [];
  const origComputerUse = runners.computerUse.bind(runners);
  const origAnyPaired = runners.anyPaired.bind(runners);

  afterEach(() => {
    runners.computerUse = origComputerUse;
    runners.anyPaired = origAnyPaired;
    resetTray();
    provideApi(null);
    configurePaths(null);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("skips duplicate Menu.buildFromTemplate/setContextMenu calls and coalesces overlapping refreshComputerUse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-tray-perf-"));
    dirs.push(dir);
    mkdirSync(join(dir, "icons", "tray"), { recursive: true });
    writeFileSync(join(dir, "icons", "tray", "color.png"), Buffer.from("png:color"));
    configurePaths({ home: dir, platform: "linux", env: {}, resources: dir });

    let buildCount = 0;
    let setMenuCount = 0;
    provideApi({
      nativeImage: { createFromBuffer: () => ({ setTemplateImage: () => undefined }) } as never,
      Menu: {
        buildFromTemplate: (tpl: unknown) => {
          buildCount++;
          return tpl;
        },
      } as never,
      Tray: class {
        setToolTip() {}
        setContextMenu() {
          setMenuCount++;
        }
        isDestroyed() {
          return false;
        }
      } as never,
    });

    runners.anyPaired = () => true;
    createTray();
    expect(buildCount).toBe(1);
    expect(setMenuCount).toBe(1);

    // Identical state refreshes skip native menu rebuild completely.
    refreshTray();
    refreshTray();
    expect(buildCount).toBe(1);
    expect(setMenuCount).toBe(1);

    // Changing computer-use rows invalidates fingerprint and updates menu.
    setComputerUse([{ homeId: "h1", agentId: "a1", agentName: "Doug", using: ["browser"] }]);
    refreshTray();
    expect(buildCount).toBe(2);
    expect(setMenuCount).toBe(2);

    // Overlapping refreshComputerUse calls coalesce into 1 in-flight + 1 trailing query (not 4 concurrent).
    let queries = 0;
    let releaseFirst!: () => void;
    runners.computerUse = () => {
      queries++;
      if (queries === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve([]);
        });
      }
      return Promise.resolve([]);
    };

    const p1 = refreshComputerUse();
    const p2 = refreshComputerUse();
    const p3 = refreshComputerUse();
    const p4 = refreshComputerUse();
    expect(queries).toBe(1);
    releaseFirst();
    await Promise.all([p1, p2, p3, p4]);
    expect(queries).toBe(2);
  });
});

describe("ui-windows prewarmTimer tracking", () => {
  afterEach(() => resetUiWindows());

  test("cancels prewarmTimer on setLeaving and resetUiWindows without throwing", () => {
    prewarmPopover(60_000);
    setLeaving();
    prewarmPopover(60_000);
    resetUiWindows();
  });
});

describe("desktop main & renderer hot-path structural invariants", () => {
  test("main process cold-boot lazy imports, single login-item query, tray coalescing, and renderer guards", async () => {
    const [
      indexSrc,
      cmdsSrc,
      autostartSrc,
      dougCliSrc,
      traySrc,
      launchersSrc,
      desktopSrc,
      loopbackSrc,
      uiWinSrc,
      toolsSrc,
      convSrc,
      dictSrc,
      appSrc,
    ] = await Promise.all([
      readDesktop("electron/main/index.ts"),
      readDesktop("electron/main/commands.ts"),
      readDesktop("electron/main/autostart.ts"),
      readDesktop("electron/main/doug-cli.ts"),
      readDesktop("electron/main/tray.ts"),
      readDesktop("electron/main/local-apps/launchers.ts"),
      readDesktop("electron/main/local-apps/desktop.ts"),
      readDesktop("electron/main/loopback-http.ts"),
      readDesktop("electron/main/ui-windows.ts"),
      readDesktop("src/windows/prefs/Tools.tsx"),
      readDesktop("src/pointer/Conversation.tsx"),
      readDesktop("src/pointer/use-dictation.ts"),
      readDesktop("src/app.tsx"),
    ]);

    // Dynamic imports off cold-boot critical path
    expect(indexSrc).not.toContain('from "./doug-cli"');
    expect(indexSrc).not.toContain('from "./move-to-applications"');
    expect(indexSrc).toContain('import("./doug-cli")');
    expect(indexSrc).toContain('import("./move-to-applications")');
    expect(cmdsSrc).not.toContain('from "./doug-cli"');
    expect(cmdsSrc).toContain('import("./doug-cli")');

    // Single synchronous getLoginItemSettings call in refreshLoginItem
    const refreshFn = autostartSrc.slice(autostartSrc.indexOf("export async function refreshLoginItem"));
    expect((refreshFn.match(/getLoginItemSettings\(/g) ?? []).length).toBe(1);

    // doug-cli hoists promisify and checks versionFile before PATH scan
    expect(dougCliSrc).toContain("const execFileAsync = promisify(execFile);");
    const refreshCli = dougCliSrc.slice(dougCliSrc.indexOf("export function refreshDougCommand"));
    expect(refreshCli.indexOf("readFileSync(versionFile(env)")).toBeLessThan(refreshCli.indexOf("dougCommand(env)"));

    // tray coalescing, unref, and menu fingerprinting
    expect(traySrc).toContain("computerUseInFlight");
    expect(traySrc).toContain("lookAgain?.unref?.()");
    expect(traySrc).toContain("menuFingerprint(");

    // local-apps in-memory buffer reuse and deduped shortcut path
    expect(launchersSrc).not.toContain("readFileSync(iconPath)");
    expect((desktopSrc.match(/desktopShortcutPathFor\(env, input\)/g) ?? []).length).toBe(1);

    // loopback-http socket timeout and hoisted regexes
    expect(loopbackSrc).toContain("socket.setTimeout(readMs)");
    expect(loopbackSrc).toContain("CHUNKED_HEADER.test(head)");

    // ui-windows prewarmTimer tracking and macOS one-time showAppIcon
    expect(uiWinSrc).toContain("let prewarmTimer:");
    expect(uiWinSrc).toContain("macIconShown");

    // renderer fixes
    expect(toolsSrc).toContain("mounted.current = false");
    expect(convSrc).toContain("const ReplyActions = memo(function ReplyActions");
    expect(dictSrc).toContain(", 500);");
    expect(appSrc).toContain("useMemo(() => ({ host, store }), [host, store])");
  });
});
