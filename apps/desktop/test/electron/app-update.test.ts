/**
 * The app's new version, said in every server window (`app-update.ts`): before, only the tray's menu and Preferences
 * knew, and people stayed on an old version without knowing a new one was out.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  callServerPages,
  cardScript,
  followInstalls,
  found,
  NOTES_MAX,
  pending,
  progressScript,
  quietSeconds,
  resetForTests,
  updateOf,
} from "../../electron/main/app-update";
import { type Caller, checked, thisMac } from "../../electron/main/main-window";
import {
  FEED_URL,
  installUpdate,
  type NativeUpdater,
  provideUpdater,
  quitForInstall,
  setReopenAfterFailedUpdate,
  setStopChildrenBeforeUpdate,
  stageOnMac,
  watchUpdate,
  windowsInstallDirectory,
} from "../../electron/main/updater";
import { WINDOW_COMMANDS } from "../../electron/shared/commands";

const OWN = "https://team.example";

afterEach(() => {
  resetForTests();
  provideUpdater(null);
});

describe("what the popover's check hands over", () => {
  test("a version the feed names and short notes; anything else is nothing", () => {
    expect(updateOf("0.8.34", "- Novo")).toEqual({ version: "0.8.34", notes: "- Novo" });
    expect(updateOf("1.0.0-beta.2", 7)).toEqual({ version: "1.0.0-beta.2", notes: "" });
    expect(updateOf('0.8.34");alert(1);("', "")).toBeNull();
    expect(updateOf(42, "")).toBeNull();
    expect(updateOf("0.8.34", "x".repeat(NOTES_MAX + 50))?.notes.length).toBe(NOTES_MAX);
  });

  test("only the popover may say it", () => {
    expect(WINDOW_COMMANDS.popover).toContain("app_update_found");
    expect(WINDOW_COMMANDS.prefs).not.toContain("app_update_found");
  });
});

describe("how long nobody has been there", () => {
  test("the system's idle time, counted again from the last sound in a window", () => {
    expect(quietSeconds(700, false, 1_000_000)).toBe(700);
    expect(quietSeconds(700, true, 1_000_000)).toBe(0);
    // A pause in a call: still there.
    expect(quietSeconds(730, false, 1_030_000)).toBe(30);
    expect(quietSeconds(1_400, false, 1_700_000)).toBe(700);
  });

  test("only the popover asks", () => {
    expect(WINDOW_COMMANDS.popover).toContain("update_quiet");
    expect(WINDOW_COMMANDS.prefs).not.toContain("update_quiet");
  });
});

describe("every window is told", () => {
  test("the card's call is a fixed name with quoted words", () => {
    expect(cardScript({ version: "0.8.34", notes: 'a");alert(1);("' })).toBe(
      `window.__agentesAppUpdate?.("0.8.34","a\\");alert(1);(\\"") === true`,
    );
    expect(progressScript(10, 100)).toBe("window.__agentesAppUpdateProgress?.(10,100)");
    expect(progressScript("reopening")).toBe(`window.__agentesAppUpdateProgress?.("reopening",null)`);
  });

  test("a new version goes to the pages once; the notification only when no window showed it", async () => {
    const scripts: string[] = [];
    let showing = true;
    const pages = async (script: string) => {
      scripts.push(script);
      return showing;
    };
    expect(await found("0.8.34", "", pages)).toBe(false);
    expect(pending()?.version).toBe("0.8.34");
    // The 6-hourly check finds the same one again: nothing said twice.
    expect(await found("0.8.34", "", pages)).toBe(false);
    expect(scripts).toHaveLength(1);
    showing = false;
    expect(await found("0.8.35", "", pages)).toBe(true);
    // Nothing newer any more (installed elsewhere, or pulled): the pages asking later get nothing.
    expect(await found(null, "", pages)).toBe(false);
    expect(pending()).toBeNull();
  });

  test("the open server windows' pages, a closed one or one that throws counting as not shown", async () => {
    const win = (destroyed: boolean, answer: () => Promise<unknown>) => ({
      window: { isDestroyed: () => destroyed, webContents: { executeJavaScript: answer } },
    });
    expect(await callServerPages(() => [win(true, async () => true), win(false, async () => false)])("x")).toBe(false);
    expect(
      await callServerPages(() => [win(false, () => Promise.reject(new Error("gone"))), win(false, async () => true)])(
        "x",
      ),
    ).toBe(true);
  });
});

describe("Update now, from a window", () => {
  test("the page asks with two words and nothing else reaches the app", () => {
    expect(checked({ kind: "appUpdate", version: "9.9.9" })).toEqual({ kind: "appUpdate" });
    expect(checked({ kind: "installAppUpdate", url: "https://evil.example/x.exe" })).toEqual({
      kind: "installAppUpdate",
    });
  });

  test("the page's questions reach the app's own actions", async () => {
    let installs = 0;
    const env = {
      servers: () => [OWN],
      isHere: () => false,
      answersWithin: async () => true,
      servedHere: async () => false,
      loopback: () => null,
      relay: () => true,
      ask: async () => true,
      now: () => 1,
      actions: {
        appUpdate: () => ({ version: "0.8.34", notes: "" }),
        installAppUpdate: async () => {
          installs += 1;
          return true;
        },
      },
    } as unknown as Parameters<typeof thisMac>[2];
    const caller: Caller = { label: "main:3", url: `${OWN}/org/o-1`, mainFrame: true, id: 3 };
    expect(await thisMac(caller, { kind: "appUpdate" }, env)).toEqual({ update: { version: "0.8.34", notes: "" } });
    expect(await thisMac(caller, { kind: "installAppUpdate" }, env)).toEqual({ installing: true });
    expect(installs).toBe(1);
  });

  test("one install at a time, its progress and its end on every page", async () => {
    const events = new EventEmitter();
    let checks = 0;
    let quits = 0;
    let release: () => void = () => {};
    provideUpdater({
      CancellationToken: class {
        cancel() {}
      },
      autoUpdater: {
        setFeedURL() {},
        on: (name: string, listener: (...args: unknown[]) => void) => events.on(name, listener),
        removeListener: (name: string, listener: (...args: unknown[]) => void) => events.off(name, listener),
        checkForUpdates: async () => {
          checks += 1;
          return { isUpdateAvailable: true };
        },
        downloadUpdate: () =>
          new Promise<void>((done) => {
            events.emit("download-progress", { transferred: 50, total: 100 });
            release = done;
          }),
        quitAndInstall: () => {
          quits += 1;
        },
      },
    } as unknown as Parameters<typeof provideUpdater>[0]);
    const scripts: string[] = [];
    const stop = followInstalls(watchUpdate, async (script) => {
      scripts.push(script);
      return true;
    });
    const first = installUpdate();
    const second = installUpdate();
    expect(second).toBe(first);
    await new Promise((done) => setTimeout(done, 0));
    release();
    expect(await first).toBe(true);
    stop();
    expect(checks).toBe(1);
    expect(quits).toBe(1);
    expect(scripts).toEqual([progressScript(50, 100), progressScript("reopening")]);
  });

  test("the feed asks for the whole build, never parts, and a failed install leaves its cause in the log", async () => {
    const feeds: unknown[] = [];
    let differential: unknown;
    const logged: unknown[][] = [];
    provideUpdater({
      CancellationToken: class {
        cancel() {}
      },
      autoUpdater: {
        setFeedURL: (options: unknown) => feeds.push(options),
        set disableDifferentialDownload(value: unknown) {
          differential = value;
        },
        on() {},
        removeListener() {},
        checkForUpdates: async () => ({ isUpdateAvailable: true }),
        downloadUpdate: async () => {
          throw new Error("HttpError: 404");
        },
        quitAndInstall() {},
      },
    } as unknown as Parameters<typeof provideUpdater>[0]);
    const error = console.error;
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      await expect(installUpdate()).rejects.toBe("HttpError: 404");
    } finally {
      console.error = error;
      provideUpdater(null);
    }
    // GitHub's storage refuses several ranges in one request: electron-updater must never ask for them.
    expect(feeds).toEqual([{ provider: "generic", url: FEED_URL, useMultipleRangeRequest: false }]);
    // Hundreds of parts through the server, and a refused one broke the install: the whole build, from the mirror.
    expect(differential).toBe(true);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.[0]).toBe("[updater] install failed:");
  });
  test("windowsInstallDirectory targets the running packaged exe's folder on Windows only", () => {
    expect(
      windowsInstallDirectory("win32", false, "C:\\Users\\Ana Silva\\AppData\\Local\\Programs\\DougBot\\DougBot.exe"),
    ).toBe("C:\\Users\\Ana Silva\\AppData\\Local\\Programs\\DougBot");
    expect(windowsInstallDirectory("win32", false, "D:\\Apps\\DougBot\\DougBot.exe")).toBe("D:\\Apps\\DougBot");
    expect(
      windowsInstallDirectory("win32", true, "C:\\repo\\node_modules\\electron\\dist\\electron.exe"),
    ).toBeUndefined();
    expect(
      windowsInstallDirectory("darwin", false, "/Applications/DougBot.app/Contents/MacOS/DougBot"),
    ).toBeUndefined();
    expect(windowsInstallDirectory("linux", false, "/opt/DougBot/dougbot")).toBeUndefined();
    expect(windowsInstallDirectory("win32", false, "")).toBeUndefined();
  });

  test("Windows NSIS installer skips wizard pages on --updated, refreshes shortcuts, and launches the installed exe directly", () => {
    const nsh = readFileSync(join(import.meta.dir, "../../build/installer/installer.nsh"), "utf8");
    // Welcome and Finish are skipped on both Tauri bridge (/UPDATE) and electron-updater (--updated).
    const skip = nsh.slice(
      nsh.indexOf("Function BridgeSkipPage"),
      nsh.indexOf("FunctionEnd", nsh.indexOf("Function BridgeSkipPage")),
    );
    expect(skip).toContain('$BridgeUpdate == "1"');
    expect(skip).toContain('$AppUpdated == "1"');
    expect(nsh).toContain('StrCpy $AppUpdated "1"');

    // electron-builder reads this file before it adds its NSIS plugins, so a function defined at the top level
    // can't call one of those (`${isUpdated}` is StdUtils): makensis stops with "Plugin not found". Macros expand later.
    const outsideMacros = nsh.replace(/!macro [\s\S]*?!macroend/g, "");
    for (const fn of outsideMacros.match(/^Function [\s\S]*?^FunctionEnd/gm) ?? []) {
      expect(fn).not.toContain("${isUpdated}");
      // NSIS's own plugins (nsExec) are there from the start, electron-builder's are not.
      expect(fn).not.toMatch(/\b(StdUtils|UAC|WinShell|nsProcess)::/);
    }

    // Existing per-machine-only installs stay per machine instead of creating a duplicate per-user copy.
    const mode = nsh.slice(
      nsh.indexOf("!macro customInstallMode"),
      nsh.indexOf("!macroend", nsh.indexOf("!macro customInstallMode")),
    );
    expect(mode).toContain('$hasPerMachineInstallation == "1"');
    expect(mode).toContain('$isForceMachineInstall "1"');
    expect(mode).toContain('$isForceCurrentInstall "1"');

    // Quoted /D=<path with spaces> from Node spawn is stripped before files are touched (both silent and GUI paths).
    expect(nsh).toContain("Function SanitizeInstDir");
    expect(nsh).toContain("Call SanitizeInstDir");
    expect(nsh).toContain("!define MUI_PAGE_CUSTOMFUNCTION_PRE InstFilesPre");

    // customInstall refreshes existing shortcuts, launches $BridgeExe directly (never stale $launchLink),
    // auto-closes on --updated, and avoids double-launching during silent /S installs.
    const install = nsh.slice(
      nsh.indexOf("!macro customInstall\n"),
      nsh.indexOf("!macroend", nsh.indexOf("!macro customInstall\n")),
    );
    expect(install).toContain('CreateShortCut "$newStartMenuLink" "$appExe"');
    expect(install).toContain('CreateShortCut "$newDesktopLink" "$appExe"');
    expect(install).toContain('StrCpy $launchLink "$BridgeExe"');
    expect(install).toMatch(/\$\{If\} \$BridgeUpdate == "1"\s+\$\{OrIf\} \$\{isUpdated\}\s+SetAutoClose true/);
    expect(install).toContain("${ElseIf} ${isUpdated}");
    expect(install).toContain("${AndIfNot} ${Silent}");
    expect(install).toContain('${StdUtils.ExecShellAsUser} $0 "$BridgeExe" "open" "--updated"');
  });
});

describe("the Mac takes the new version before anything stops", () => {
  /** electron-updater whose download is whole, with what it was asked in order. */
  const whole = (asked: string[]) =>
    ({
      CancellationToken: class {
        cancel() {}
      },
      autoUpdater: {
        setFeedURL() {},
        on() {},
        removeListener() {},
        checkForUpdates: async () => ({ isUpdateAvailable: true }),
        downloadUpdate: async () => void asked.push("download"),
        quitAndInstall: () => void asked.push("quit"),
      },
    }) as unknown as Parameters<typeof provideUpdater>[0];
  /** The Mac's own updater, answering `event` once asked. */
  const mac = (asked: string[], event: string, ...args: unknown[]) => {
    const events = new EventEmitter();
    const native = {
      on: (name: string, listener: (...a: never[]) => void) => events.on(name, listener as never),
      removeListener: (name: string, listener: (...a: never[]) => void) => events.off(name, listener as never),
      checkForUpdates: () => {
        asked.push("stage");
        queueMicrotask(() => events.emit(event, ...args));
      },
    } satisfies NativeUpdater;
    return { native, events };
  };

  test("a build the Mac refuses fails with the runners still up, never on Reopening", async () => {
    const asked: string[] = [];
    // What Squirrel says to an app signed otherwise than the release (the owner's Mac, 2026-12-21).
    const refusal = new Error("Code signature at URL did not pass validation");
    const { native, events } = mac(asked, "error", refusal);
    provideUpdater(whole(asked), native);
    setStopChildrenBeforeUpdate(async () => void asked.push("stop"));
    const stop = watchUpdate({ progress() {}, reopening: () => void asked.push("reopening") });
    const error = console.error;
    console.error = () => {};
    try {
      await expect(installUpdate()).rejects.toBe(refusal.message);
    } finally {
      console.error = error;
      stop();
      setStopChildrenBeforeUpdate(async () => {});
    }
    expect(asked).toEqual(["download", "stage"]);
    expect(events.eventNames()).toEqual([]);
  });

  test("a build it takes: only then the card says Reopening, the runners stop and the app quits", async () => {
    const asked: string[] = [];
    provideUpdater(whole(asked), mac(asked, "update-downloaded").native);
    setStopChildrenBeforeUpdate(async () => void asked.push("stop"));
    const stop = watchUpdate({ progress() {}, reopening: () => void asked.push("reopening") });
    try {
      expect(await installUpdate()).toBe(true);
    } finally {
      stop();
      setStopChildrenBeforeUpdate(async () => {});
    }
    expect(asked).toEqual(["download", "stage", "reopening", "stop", "quit"]);
  });

  test("a Mac that never answers, or answers with nothing, is a failure too", async () => {
    await expect(stageOnMac(mac([], "something-else").native, 5)).rejects.toThrow("took too long");
    await expect(stageOnMac(mac([], "update-not-available").native, 1000)).rejects.toThrow("nothing to install");
  });

  test("an app still here after it asked to quit, or told the install failed, opens again once", async () => {
    let reopened = 0;
    setReopenAfterFailedUpdate(() => {
      reopened += 1;
    });
    try {
      const events = new EventEmitter();
      const updater = { on: events.on.bind(events), quitAndInstall() {} } as unknown as Parameters<
        typeof quitForInstall
      >[0];
      quitForInstall(updater, 5);
      expect(reopened).toBe(0);
      await new Promise((done) => setTimeout(done, 30));
      expect(reopened).toBe(1);
      events.emit("error", new Error("late"));
      expect(reopened).toBe(1);
      quitForInstall(updater, 60_000);
      events.emit("error", new Error("the installer didn't start"));
      expect(reopened).toBe(2);
    } finally {
      setReopenAfterFailedUpdate(() => {});
    }
  });
});

describe("packages the main process loads", () => {
  test("never through import(): a CommonJS package's getters come back undefined there", () => {
    // The packaged app is ESM: `await import("electron-updater")` gave `autoUpdater` undefined and every install
    // failed at once. Bun reads those getters, so only the source can be held to it: `createRequire` instead.
    const root = join(import.meta.dir, "../../electron");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts"));
    const dynamic = /(?<!typeof )\bimport\(\s*["'`](?![./]|node:|electron["'`])([^"'`]+)["'`]/g;
    const found = files.flatMap((name) =>
      [...readFileSync(join(root, name), "utf8").matchAll(dynamic)].map((hit) => `${name}: ${hit[1]}`),
    );
    expect(found).toEqual([]);
  });
});
