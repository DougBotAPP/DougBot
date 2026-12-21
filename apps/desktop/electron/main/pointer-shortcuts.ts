import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LEGACY_SHORTCUT_POINT,
  type PointerShortcutKind,
  type PointerShortcutSettings,
  type PointerShortcutUpdate,
  SHORTCUT_AUTO,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  SHORTCUT_STOP,
  validPointShortcut,
} from "../shared/pointer-shortcut";
import { api } from "./api";
import { appConfigDir } from "./paths";
import { writePrivate } from "./server-folder";
import { emitTo, labelOf } from "./windows";

export const pointKey = SHORTCUT_POINT;
const file = () => join(appConfigDir(), "pointer-shortcuts.json");
const FALLBACK_QUICK = "Control+Shift+E";

export class PointerShortcuts {
  private readonly owned = new Set<string>();
  private accelerator = SHORTCUT_POINT;
  private quickAccelerator = SHORTCUT_QUICK;
  private holdToPoint = false;
  private configured = false;
  private candidate: string | null = null;
  private editorTarget: "prefs" | "welcome" | null = null;
  private detach?: () => void;
  private on = true;

  constructor(
    private readonly activate: (mode: "quick" | "pointing" | "automatic") => void,
    private readonly stop?: () => void,
  ) {}

  get settings(): PointerShortcutSettings {
    return {
      ...(this.stop
        ? {
            stopRegistered: this.owned.has(SHORTCUT_STOP),
            autoRegistered:
              this.owned.has(SHORTCUT_AUTO) &&
              this.accelerator !== SHORTCUT_AUTO &&
              this.quickAccelerator !== SHORTCUT_AUTO,
          }
        : {}),
      on: this.on,
      accelerator: this.accelerator,
      quickAccelerator: this.quickAccelerator,
      holdToPoint: this.holdToPoint,
      configured: this.configured,
      registered: this.owned.has(this.accelerator),
      quickRegistered: this.owned.has(this.quickAccelerator),
    };
  }

  get editing() {
    return this.candidate !== null;
  }

  load() {
    try {
      const saved = JSON.parse(readFileSync(file(), "utf8"));
      this.on = saved?.on !== false;
      this.configured = saved?.configured === true;
      this.holdToPoint = saved?.holdToPoint === true;
      const rawPoint =
        !this.configured && saved?.accelerator === LEGACY_SHORTCUT_POINT ? SHORTCUT_POINT : saved?.accelerator;
      this.accelerator = validPointShortcut(rawPoint) ? rawPoint : SHORTCUT_POINT;
      const defaultQuick = validPointShortcut(SHORTCUT_QUICK, this.accelerator) ? SHORTCUT_QUICK : FALLBACK_QUICK;
      this.quickAccelerator = validPointShortcut(saved?.quickAccelerator, this.accelerator)
        ? saved.quickAccelerator
        : defaultQuick;
    } catch {
      this.on = true;
      this.configured = false;
      this.holdToPoint = false;
      this.accelerator = SHORTCUT_POINT;
      this.quickAccelerator = SHORTCUT_QUICK;
    }
  }

  private register(accelerator: string): boolean {
    if (this.owned.has(accelerator)) return true;
    try {
      const ok = api().globalShortcut.register(accelerator, () => {
        if (!this.owned.has(accelerator)) return;
        if (accelerator === SHORTCUT_STOP) return this.stop?.();
        if (this.editing && this.editorTarget) emitTo(this.editorTarget, "pointer://shortcut", accelerator);
        else if (this.on)
          this.activate(
            accelerator === this.quickAccelerator
              ? "quick"
              : accelerator === SHORTCUT_AUTO && accelerator !== this.accelerator
                ? "automatic"
                : "pointing",
          );
      });
      if (ok) this.owned.add(accelerator);
      return ok;
    } catch {
      return false;
    }
  }

  private release(accelerator: string) {
    if (this.owned.delete(accelerator)) api().globalShortcut.unregister(accelerator);
  }

  install() {
    if (this.on) {
      this.register(this.quickAccelerator);
      if (this.stop) this.register(SHORTCUT_AUTO);
      this.register(this.accelerator);
    }
    if (this.stop) this.register(SHORTCUT_STOP);
  }

  uninstall() {
    this.endPreview();
    for (const accelerator of [...this.owned]) this.release(accelerator);
  }

  preview(accelerator: unknown, kind: PointerShortcutKind = "point"): boolean {
    if (accelerator === null) {
      this.endPreview();
      return true;
    }
    const other = kind === "quick" ? this.accelerator : this.quickAccelerator;
    if (accelerator !== "" && !validPointShortcut(accelerator, other)) return false;
    if (accelerator === this.candidate && this.editing) return true;
    if (!this.editing) {
      const focused = api().BrowserWindow.getFocusedWindow();
      const target = focused ? labelOf(focused.webContents) : null;
      if (!focused || (target !== "prefs" && target !== "welcome")) return false;
      if (!this.on && target !== "welcome") return false;
      const contents = focused.webContents;
      const stop = () => this.endPreview();
      focused.once("blur", stop);
      focused.once("closed", stop);
      contents.once("did-start-loading", stop);
      contents.once("render-process-gone", stop);
      contents.setIgnoreMenuShortcuts(true);
      this.editorTarget = target;
      this.detach = () => {
        focused.off("blur", stop);
        focused.off("closed", stop);
        contents.off("did-start-loading", stop);
        contents.off("render-process-gone", stop);
        if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(false);
      };
    }
    this.releaseCandidate();
    this.candidate = "";
    if (accelerator && !this.register(accelerator)) return false;
    this.candidate = accelerator;
    return true;
  }

  private releaseCandidate() {
    if (
      !(this.stop && this.on && this.candidate === SHORTCUT_AUTO) &&
      this.candidate &&
      this.candidate !== this.accelerator &&
      this.candidate !== this.quickAccelerator
    ) {
      this.release(this.candidate);
    }
  }

  private endPreview() {
    this.releaseCandidate();
    this.candidate = null;
    this.editorTarget = null;
    this.detach?.();
    this.detach = undefined;
  }

  save(update: PointerShortcutUpdate): PointerShortcutSettings {
    const nextOn = update.on ?? this.on;
    const nextAccelerator = update.accelerator !== undefined ? update.accelerator : this.accelerator;
    const nextQuick = update.quickAccelerator !== undefined ? update.quickAccelerator : this.quickAccelerator;
    const nextHold = update.holdToPoint ?? this.holdToPoint;
    const nextConfigured = update.configured ?? true;

    if (!validPointShortcut(nextAccelerator, nextQuick) || !validPointShortcut(nextQuick, nextAccelerator)) {
      throw "invalid_shortcut";
    }

    const prevAccelerator = this.accelerator;
    const prevQuick = this.quickAccelerator;
    const newlyOwned: string[] = [];
    const changingPoint = nextAccelerator !== prevAccelerator;
    const changingQuick = nextQuick !== prevQuick;

    if (nextOn) {
      if ((changingPoint || this.on) && !this.owned.has(nextAccelerator)) {
        if (!this.register(nextAccelerator)) throw "shortcut_unavailable";
        newlyOwned.push(nextAccelerator);
      }
      if ((changingQuick || this.on) && !this.owned.has(nextQuick)) {
        if (!this.register(nextQuick)) {
          for (const key of newlyOwned) this.release(key);
          throw "shortcut_unavailable";
        }
        newlyOwned.push(nextQuick);
      }
    }

    try {
      mkdirSync(appConfigDir(), { recursive: true });
      writePrivate(
        file(),
        JSON.stringify({
          on: nextOn,
          accelerator: nextAccelerator,
          quickAccelerator: nextQuick,
          holdToPoint: nextHold,
          configured: nextConfigured,
        }),
        true,
      );
    } catch {
      for (const key of newlyOwned) this.release(key);
      throw "shortcut_save_failed";
    }

    this.on = nextOn;
    this.accelerator = nextAccelerator;
    this.quickAccelerator = nextQuick;
    this.holdToPoint = nextHold;
    this.configured = nextConfigured;
    this.endPreview();
    if (changingPoint && prevAccelerator !== nextQuick) this.release(prevAccelerator);
    if (changingQuick && prevQuick !== nextAccelerator) this.release(prevQuick);
    if (nextOn) this.install();
    else for (const key of [...this.owned]) if (key !== SHORTCUT_STOP) this.release(key);
    return this.settings;
  }
}
