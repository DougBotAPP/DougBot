import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideApi } from "../../electron/main/api";
import { appConfigDir, configurePaths } from "../../electron/main/paths";
import { PointerShortcuts } from "../../electron/main/pointer-shortcuts";
import { registerPage, resetPages } from "../../electron/main/windows";
import { CHANNELS } from "../../electron/shared/commands";
import {
  LEGACY_SHORTCUT_POINT,
  LEGACY_SHORTCUT_QUICK,
  pointShortcutFromKey,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  validPointShortcut,
} from "../../electron/shared/pointer-shortcut";

const stroke = { code: "KeyR", key: "®", altKey: true, shiftKey: false, ctrlKey: false, metaKey: false };

test("the Option symbol is not the physical letter, and shifted digits still use their number", () => {
  expect(pointShortcutFromKey(stroke)).toBe("Alt+R");
  expect(pointShortcutFromKey({ ...stroke, shiftKey: true, code: "Digit2", key: "@" })).toBe("Alt+Shift+2");
  expect(pointShortcutFromKey({ ...stroke, key: "Alt", code: "AltLeft" })).toBeNull();
  expect(pointShortcutFromKey({ ...stroke, code: "KeyZ", key: "y", ctrlKey: true })).toBe("Control+Alt+Y");
  expect(pointShortcutFromKey({ ...stroke, altKey: false, code: "F8", key: "F8" })).toBe("F8");
  for (const valid of ["Alt+R", "Shift+Super+8", "F8", "Control+Alt+Up", SHORTCUT_POINT, SHORTCUT_QUICK]) {
    expect(validPointShortcut(valid)).toBe(true);
  }
  expect(validPointShortcut(SHORTCUT_QUICK, SHORTCUT_QUICK)).toBe(false);
  expect(validPointShortcut(SHORTCUT_POINT, SHORTCUT_QUICK)).toBe(true);
  for (const invalid of [
    null,
    1,
    [],
    "",
    "R",
    "Alt",
    "Shift+R",
    "Shift+Space",
    "+F8",
    "F25",
    "Alt+Alt+R",
    "Alt+Control+R",
    "Alt+F4",
    "Control+C",
    "Super+Q",
    "Alt+R+X",
    "Alt+®",
  ]) {
    expect(validPointShortcut(invalid)).toBe(false);
  }
});

describe("pointing shortcuts on this computer", () => {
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

  test("a side button survives restart without changing the two global shortcuts", () => {
    const holdControl = { key: "Mouse4", delay: 400, toggle: true } as const;
    shortcuts.save({ holdToPoint: true, holdControl });
    shortcuts.uninstall();
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    expect(shortcuts.settings.holdControl).toEqual(holdControl);
    expect(shortcuts.settings.accelerator).toBe(SHORTCUT_POINT);
    expect(shortcuts.settings.quickAccelerator).toBe(SHORTCUT_QUICK);
    expect(() => shortcuts.save({ holdControl: { ...holdControl, delay: 0 as 400 } })).toThrow();
    expect(shortcuts.settings.holdControl).toEqual(holdControl);
  });
  test("a hold cannot also be a shortcut in either editor", () => {
    const holdControl = { key: "F9", delay: 140, toggle: false } as const;
    shortcuts.save({ holdToPoint: true, holdControl });
    expect(shortcuts.preview("F9", "point")).toBe(false);
    expect(shortcuts.preview("Control+F9", "quick")).toBe(false);
    expect(() => shortcuts.save({ accelerator: "F9" })).toThrow();
    expect(() => shortcuts.save({ quickAccelerator: "F9" })).toThrow();
    shortcuts.save({ holdToPoint: false, quickAccelerator: "F9" });
    expect(() => shortcuts.save({ holdToPoint: true })).toThrow();
  });
  test("defaults avoid Alt and keep Right Alt hold off until opted in", () => {
    expect(SHORTCUT_POINT).not.toContain("Alt");
    expect(SHORTCUT_QUICK).not.toContain("Alt");
    expect(shortcuts.settings).toEqual({
      on: true,
      accelerator: SHORTCUT_POINT,
      quickAccelerator: SHORTCUT_QUICK,
      holdToPoint: false,
      configured: false,
      registered: true,
      quickRegistered: true,
    });
  });

  test("the real registered callback tests both shortcuts in Preferences, then activates only saved keys after restart", () => {
    expect(shortcuts.preview("")).toBe(true);
    callbacks.get(SHORTCUT_POINT)?.();
    expect(shortcuts.preview("Alt+R")).toBe(true);
    callbacks.get("Alt+R")?.();
    expect(activated).toEqual([]);
    expect(events).toEqual(
      [SHORTCUT_POINT, "Alt+R"].map((payload) => [CHANNELS.event, { event: "pointer://shortcut", payload }]),
    );
    expect(shortcuts.save({ on: true, accelerator: "Alt+R" })).toEqual({
      on: true,
      accelerator: "Alt+R",
      quickAccelerator: SHORTCUT_QUICK,
      holdToPoint: false,
      configured: true,
      registered: true,
      quickRegistered: true,
    });
    expect(ignored).toEqual([true, false]);
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, "Alt+R"]);

    // Quick ask shortcut is also independently customizable.
    expect(shortcuts.preview("F9", "quick")).toBe(true);
    expect(shortcuts.save({ on: true, quickAccelerator: "F9", holdToPoint: true })).toEqual({
      on: true,
      accelerator: "Alt+R",
      quickAccelerator: "F9",
      holdToPoint: true,
      configured: true,
      registered: true,
      quickRegistered: true,
    });
    expect([...callbacks.keys()]).toEqual(["Alt+R", "F9"]);

    callbacks.get("Alt+R")?.();
    callbacks.get("F9")?.();
    expect(activated).toEqual(["pointing", "quick"]);

    shortcuts.uninstall();
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    shortcuts.install();
    expect([...callbacks.keys()]).toEqual(["F9", "Alt+R"]);
    expect(shortcuts.settings.holdToPoint).toBe(true);
    expect(shortcuts.settings.configured).toBe(true);

    shortcuts.save({ on: false });
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    shortcuts.install();
    expect(callbacks.size).toBe(0);
    expect(shortcuts.settings).toEqual({
      on: false,
      accelerator: "Alt+R",
      quickAccelerator: "F9",
      holdToPoint: true,
      configured: true,
      registered: false,
      quickRegistered: false,
    });

    shortcuts.save({ on: true });
    expect(callbacks.has("Alt+R")).toBe(true);
    expect(callbacks.has("F9")).toBe(true);
    shortcuts.save({ on: true, accelerator: SHORTCUT_POINT, quickAccelerator: SHORTCUT_QUICK });
    expect([...callbacks.keys()]).toEqual([SHORTCUT_POINT, SHORTCUT_QUICK]);
  });

  test("cancel, blur, reload, crash and close leave no temporary binding or listener", () => {
    for (const end of [
      () => shortcuts.preview(null),
      () => prefs.emit("blur"),
      () => contents.emit("did-start-loading"),
      () => contents.emit("render-process-gone"),
      () => prefs.emit("closed"),
    ]) {
      shortcuts.preview("F8");
      shortcuts.preview("Alt+R");
      expect(callbacks.has("F8")).toBe(false);
      end();
      expect(shortcuts.editing).toBe(false);
      expect(prefs.listenerCount("blur")).toBe(0);
      expect(contents.listenerCount("render-process-gone")).toBe(0);
      expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, SHORTCUT_POINT]);
    }
  });

  test("reserved, colliding, occupied or unwritable changes never take down the current shortcuts", () => {
    for (const invalid of [SHORTCUT_QUICK, "R", "Alt+T", "Alt+Z"]) {
      expect(shortcuts.preview(invalid, "point")).toBe(false);
      expect(() => shortcuts.save({ on: true, accelerator: invalid })).toThrow();
    }
    expect(shortcuts.preview(SHORTCUT_POINT, "quick")).toBe(false);
    expect(() => shortcuts.save({ on: true, quickAccelerator: SHORTCUT_POINT })).toThrow();

    mkdirSync(appConfigDir(), { recursive: true });
    mkdirSync(join(appConfigDir(), "pointer-shortcuts.json"));
    expect(() => shortcuts.save({ on: true, accelerator: "F8" })).toThrow("shortcut_save_failed");
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, SHORTCUT_POINT]);
    expect(shortcuts.settings.accelerator).toBe(SHORTCUT_POINT);
  });

  test("e8aa3790b6: migrate both old defaults only before setup and preserve deliberate Alt choices", () => {
    mkdirSync(appConfigDir(), { recursive: true });
    shortcuts.uninstall();
    for (const configured of [false, true]) {
      for (const accelerator of [LEGACY_SHORTCUT_POINT, "F8", SHORTCUT_QUICK]) {
        for (const quickAccelerator of [LEGACY_SHORTCUT_QUICK, "Alt+R", undefined]) {
          writeFileSync(
            join(appConfigDir(), "pointer-shortcuts.json"),
            JSON.stringify({ configured, accelerator, quickAccelerator }),
          );
          shortcuts.load();
          const saved = shortcuts.settings;
          expect(saved.configured).toBe(configured);
          expect(saved.accelerator).toBe(
            !configured && accelerator === LEGACY_SHORTCUT_POINT ? SHORTCUT_POINT : accelerator,
          );
          expect(validPointShortcut(saved.quickAccelerator, saved.accelerator)).toBe(true);
          if (quickAccelerator && (configured || quickAccelerator !== LEGACY_SHORTCUT_QUICK)) {
            expect(saved.quickAccelerator).toBe(quickAccelerator);
          } else {
            expect(saved.quickAccelerator).not.toContain("Alt");
          }
        }
      }
    }
  });

  test("legacy Alt+Shift+Space migrates to new default while custom keys stay, and corrupted preferences use defaults", () => {
    mkdirSync(appConfigDir(), { recursive: true });
    shortcuts.uninstall();
    writeFileSync(
      join(appConfigDir(), "pointer-shortcuts.json"),
      JSON.stringify({ on: true, accelerator: LEGACY_SHORTCUT_POINT }),
    );
    shortcuts.load();
    expect(shortcuts.settings.accelerator).toBe(SHORTCUT_POINT);
    expect(shortcuts.settings.quickAccelerator).toBe(SHORTCUT_QUICK);
    expect(shortcuts.settings.holdToPoint).toBe(false);
    expect(shortcuts.settings.configured).toBe(false);

    writeFileSync(join(appConfigDir(), "pointer-shortcuts.json"), JSON.stringify({ on: true, accelerator: "F8" }));
    shortcuts.load();
    expect(shortcuts.settings.accelerator).toBe("F8");
    expect(shortcuts.settings.configured).toBe(false);

    for (const value of ['{"on":true,"accelerator":"Alt+T"}', '{"accelerator":"R"}', "{"]) {
      shortcuts.uninstall();
      writeFileSync(join(appConfigDir(), "pointer-shortcuts.json"), value);
      shortcuts.load();
      shortcuts.install();
      expect(shortcuts.settings.registered).toBe(!value.includes("Alt+T"));
      expect(shortcuts.save({ on: true, accelerator: "F8" }).registered).toBe(true);
    }
  });
});
