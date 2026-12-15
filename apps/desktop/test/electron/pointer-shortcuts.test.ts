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
    expect(shortcuts.save(true, "Alt+R")).toEqual({ on: true, accelerator: "Alt+R", registered: true });
    expect(ignored).toEqual([true, false]);
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, "Alt+R"]);
    callbacks.get("Alt+R")?.();
    callbacks.get(SHORTCUT_QUICK)?.();
    expect(activated).toEqual(["pointing", "quick"]);
    shortcuts.uninstall();
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    shortcuts.install();
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, "Alt+R"]);
    shortcuts.save(false);
    shortcuts = new PointerShortcuts(() => {});
    shortcuts.load();
    shortcuts.install();
    expect(callbacks.size).toBe(0);
    expect(shortcuts.settings).toEqual({ on: false, accelerator: "Alt+R", registered: false });
    shortcuts.save(true);
    expect(callbacks.has("Alt+R")).toBe(true);
    shortcuts.save(true, SHORTCUT_POINT);
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, SHORTCUT_POINT]);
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

  test("reserved, occupied or unwritable changes never take down the current shortcut", () => {
    for (const invalid of [SHORTCUT_QUICK, "R", "Alt+T", "Alt+Z"]) {
      expect(shortcuts.preview(invalid)).toBe(false);
      expect(() => shortcuts.save(true, invalid)).toThrow();
    }
    mkdirSync(appConfigDir(), { recursive: true });
    mkdirSync(join(appConfigDir(), "pointer-shortcuts.json"));
    expect(() => shortcuts.save(true, "F8")).toThrow("shortcut_save_failed");
    expect([...callbacks.keys()]).toEqual([SHORTCUT_QUICK, SHORTCUT_POINT]);
    expect(shortcuts.settings.accelerator).toBe(SHORTCUT_POINT);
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
