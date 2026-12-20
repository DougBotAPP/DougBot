import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideApi } from "../../electron/main/api";
import { appConfigDir, configurePaths } from "../../electron/main/paths";
import { PointerShortcuts, pointKey } from "../../electron/main/pointer-shortcuts";
import { registerPage, resetPages } from "../../electron/main/windows";
import { CHANNELS } from "../../electron/shared/commands";
import {
  pointShortcutFromKey,
  SHORTCUT_AUTO,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  SHORTCUT_STOP,
  validPointShortcut,
} from "../../electron/shared/pointer-shortcut";

const stroke = { code: "KeyR", key: "®", altKey: true, shiftKey: false, ctrlKey: false, metaKey: false };

test("the Option symbol is not the physical letter, and shifted digits still use their number", () => {
  expect(pointShortcutFromKey(stroke)).toBe("Alt+R");
  expect(pointShortcutFromKey({ ...stroke, shiftKey: true, code: "Digit2", key: "@" })).toBe("Alt+Shift+2");
  expect(pointShortcutFromKey({ ...stroke, key: "Alt", code: "AltLeft" })).toBeNull();
  expect(pointShortcutFromKey({ ...stroke, code: "KeyZ", key: "y", ctrlKey: true })).toBe("Control+Alt+Y");
  expect(pointShortcutFromKey({ ...stroke, altKey: false, code: "F8", key: "F8" })).toBe("F8");
  for (const valid of ["Alt+R", "Shift+Super+8", "F8", "Control+Alt+Up", SHORTCUT_POINT]) {
    expect(validPointShortcut(valid)).toBe(true);
  }
  for (const invalid of [
    null,
    1,
    [],
    "",
    "R",
    "Alt",
    "Shift+R",
    "Shift+Space",
    "Control+Alt+Shift+Space",
    "Alt+Shift+Super+Space",
    SHORTCUT_STOP,
    "+F8",
    "F25",
    "Alt+Alt+R",
    "Alt+Control+R",
    "Alt+F4",
    "Control+C",
    "Super+Q",
    "Alt+R+X",
    "Alt+®",
    SHORTCUT_QUICK,
  ]) {
    expect(validPointShortcut(invalid)).toBe(false);
  }
});

describe("pointing shortcuts on this computer", () => {
  test("recording a new pointing key cannot take over emergency stop", () => {
    let stops = 0;
    shortcuts.uninstall();
    shortcuts = new PointerShortcuts(
      (mode) => activated.push(mode),
      () => stops++,
    );
    shortcuts.install();
    expect(shortcuts.preview("Alt+R")).toBe(true);
    callbacks.get(SHORTCUT_STOP)?.();
    expect(stops).toBe(1);
    expect(events).toHaveLength(0);
    shortcuts.save(true, "Alt+R");
    callbacks.get(SHORTCUT_STOP)?.();
    expect(stops).toBe(2);
    expect(activated).toHaveLength(0);
  });

  let home: string;
  let shortcuts: PointerShortcuts;
  let prefs: EventEmitter;
  let contents: EventEmitter;
  const callbacks = new Map<string, () => void>();
  const events: unknown[] = [];
  const activated: string[] = [];
  const ignored: boolean[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "dougbot-keys-"));
    configurePaths({ home, platform: "linux", env: {} });
    callbacks.clear();
    events.length = activated.length = ignored.length = 0;
    const page = Object.assign(new EventEmitter(), {
      id: 8,
      isDestroyed: () => false,
      send: (channel: string, value: unknown) => events.push([channel, value]),
      setIgnoreMenuShortcuts: (value: boolean) => ignored.push(value),
    });
    contents = page;
    prefs = Object.assign(new EventEmitter(), { webContents: page });
    registerPage("prefs", page);
    provideApi({
      BrowserWindow: { getFocusedWindow: () => prefs } as unknown as typeof Electron.BrowserWindow,
      globalShortcut: {
        register(accelerator: string, callback: () => void) {
          if (accelerator === "Alt+Z") throw new Error("OS rejected shortcut");
          if (accelerator === "Alt+T" || callbacks.has(accelerator)) return false;
          callbacks.set(accelerator, callback);
          return true;
        },
        unregister: (accelerator: string) => callbacks.delete(accelerator),
      } as unknown as Electron.GlobalShortcut,
    });
    shortcuts = new PointerShortcuts((mode) => activated.push(mode));
    shortcuts.install();
  });

  afterEach(() => {
    shortcuts.uninstall();
    resetPages();
    configurePaths(null);
    provideApi(null);
    rmSync(home, { force: true, recursive: true });
  });

  test("the real registered callback tests in Preferences, then activates only the saved key after a restart", () => {
    expect(shortcuts.preview("")).toBe(true);
    callbacks.get(SHORTCUT_POINT)?.();
    expect(shortcuts.preview("Alt+R")).toBe(true);
    callbacks.get("Alt+R")?.();
    expect(activated).toEqual([]);
    expect(events).toEqual(
      [SHORTCUT_POINT, "Alt+R"].map((payload) => [CHANNELS.event, { event: "pointer://shortcut", payload }]),
    );
    expect(shortcuts.save(true, "Alt+R")).toEqual({
      on: true,
      accelerator: "Alt+R",
      registered: true,
      autoRegistered: true,
      stopRegistered: false,
    });
    expect(ignored).toEqual([true, false]);
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, SHORTCUT_AUTO, "Alt+R"]);
    callbacks.get("Alt+R")?.();
    callbacks.get(SHORTCUT_QUICK)?.();
    callbacks.get(SHORTCUT_AUTO)?.();
    expect(activated).toEqual(["pointing", "quick", "automatic"]);
    shortcuts.uninstall();
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    shortcuts.install();
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, SHORTCUT_AUTO, "Alt+R"]);
    shortcuts.save(false);
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    shortcuts.install();
    expect(callbacks.size).toBe(0);
    expect(shortcuts.settings).toEqual({ on: false, accelerator: "Alt+R", registered: false, stopRegistered: false });
    shortcuts.save(true);
    expect(callbacks.has("Alt+R")).toBe(true);
    shortcuts.save(true, pointKey);
    expect([...callbacks.keys()]).toEqual([...new Set([SHORTCUT_QUICK, SHORTCUT_AUTO, pointKey, SHORTCUT_POINT])]);
  });

  test("cancel, blur, reload, crash and close leave no temporary binding or listener", () => {
    for (const end of [
      () => shortcuts.preview(null),
      () => prefs.emit("blur"),
      () => contents.emit("did-start-loading"),
      () => contents.emit("render-process-gone"),
      () => prefs.emit("closed"),
    ]) {
      shortcuts.preview("F9");
      shortcuts.preview("Alt+R");
      expect(callbacks.has("F9")).toBe(false);
      end();
      expect(shortcuts.editing).toBe(false);
      expect(prefs.listenerCount("blur")).toBe(0);
      expect(contents.listenerCount("render-process-gone")).toBe(0);
      expect([...callbacks.keys()]).toEqual([...new Set([SHORTCUT_QUICK, SHORTCUT_AUTO, pointKey, SHORTCUT_POINT])]);
    }
  });

  test("emergency stop stays registered while pointing is off, including on restart", () => {
    let stops = 0;
    const make = () =>
      new PointerShortcuts(
        (mode) => activated.push(mode),
        () => stops++,
      );
    shortcuts.uninstall();
    shortcuts = make();
    shortcuts.install();
    expect(shortcuts.save(false).stopRegistered).toBe(true);
    expect([...callbacks.keys()]).toEqual([SHORTCUT_STOP]);
    callbacks.get(SHORTCUT_STOP)?.();
    shortcuts.uninstall();
    expect(callbacks.size).toBe(0);
    shortcuts = make();
    shortcuts.load();
    shortcuts.install();
    expect([...callbacks.keys()]).toEqual([SHORTCUT_STOP]);
    callbacks.get(SHORTCUT_STOP)?.();
    expect(stops).toBe(2);
    expect(activated).toHaveLength(0);
  });

  test("a previously customized pointing key never starts a voice session", () => {
    shortcuts.save(true, SHORTCUT_AUTO);
    callbacks.get(SHORTCUT_AUTO)?.();
    expect(activated).toEqual(["pointing"]);
    shortcuts.save(true, pointKey);
    callbacks.get(pointKey)?.();
    callbacks.get(SHORTCUT_AUTO)?.();
    expect(activated).toEqual(["pointing", "pointing", "automatic"]);
  });

  test("a busy emergency key is never claimed or released by the app", () => {
    shortcuts.uninstall();
    const otherOwner = () => {};
    callbacks.set(SHORTCUT_STOP, otherOwner);
    shortcuts = new PointerShortcuts(
      () => {},
      () => {},
    );
    shortcuts.install();
    expect(shortcuts.settings.stopRegistered).toBe(false);
    expect(shortcuts.save(false).stopRegistered).toBe(false);
    shortcuts.uninstall();
    expect(callbacks.get(SHORTCUT_STOP)).toBe(otherOwner);
  });

  test("reserved, occupied or unwritable changes never take down the current shortcut", () => {
    for (const invalid of [SHORTCUT_QUICK, "R", "Alt+T", "Alt+Z"]) {
      expect(shortcuts.preview(invalid)).toBe(false);
      expect(() => shortcuts.save(true, invalid)).toThrow();
    }
    mkdirSync(appConfigDir(), { recursive: true });
    mkdirSync(join(appConfigDir(), "pointer-shortcuts.json"));
    expect(() => shortcuts.save(true, "F8")).toThrow("shortcut_save_failed");
    expect([...callbacks.keys()]).toEqual([...new Set([SHORTCUT_QUICK, SHORTCUT_AUTO, pointKey, SHORTCUT_POINT])]);
    expect(shortcuts.settings.accelerator).toBe(pointKey);
  });

  test("a saved key taken at startup can be replaced, and corrupted preferences use defaults", () => {
    mkdirSync(appConfigDir(), { recursive: true });
    for (const value of ['{"on":true,"accelerator":"Alt+T"}', '{"accelerator":"R"}', "{"]) {
      shortcuts.uninstall();
      writeFileSync(join(appConfigDir(), "pointer-shortcuts.json"), value);
      shortcuts.load();
      shortcuts.install();
      expect(shortcuts.settings.registered).toBe(!value.includes("Alt+T"));
      expect(shortcuts.save(true, "F8").registered).toBe(true);
    }
  });
});
