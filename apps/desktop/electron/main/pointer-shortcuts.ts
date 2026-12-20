import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type PointerShortcutSettings,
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

// Linux has no Right Alt hold watcher. Keep the existing chord as a fallback.
export const pointKey = process.platform === "linux" ? "F8" : SHORTCUT_POINT;
const file = () => join(appConfigDir(), "pointer-shortcuts.json");

export class PointerShortcuts {
  private readonly owned = new Set<string>();
  private accelerator = pointKey;
  private candidate: string | null = null;
  private detach?: () => void;
  private on = true;

  constructor(
    private readonly activate: (mode: "quick" | "pointing" | "automatic") => void,
    private readonly stop?: () => void,
  ) {}

  get settings(): PointerShortcutSettings {
    return {
      on: this.on,
      accelerator: this.accelerator,
      registered: this.owned.has(this.accelerator),
      ...(this.on && this.accelerator !== SHORTCUT_AUTO && { autoRegistered: this.owned.has(SHORTCUT_AUTO) }),
      stopRegistered: this.owned.has(SHORTCUT_STOP),
    };
  }

  get editing() {
    return this.candidate !== null;
  }

  load() {
    try {
      const saved = JSON.parse(readFileSync(file(), "utf8"));
      this.on = saved?.on !== false;
      this.accelerator = validPointShortcut(saved?.accelerator) ? saved.accelerator : pointKey;
    } catch {
      this.on = true;
      this.accelerator = pointKey;
    }
  }

  private register(accelerator: string): boolean {
    if (this.owned.has(accelerator)) return true;
    try {
      const ok = api().globalShortcut.register(accelerator, () => {
        if (!this.owned.has(accelerator)) return;
        if (accelerator === SHORTCUT_STOP) return this.stop?.();
        if (this.editing) emitTo("prefs", "pointer://shortcut", accelerator);
        else if (this.on)
          this.activate(
            accelerator === SHORTCUT_QUICK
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
      this.register(SHORTCUT_QUICK);
      this.register(SHORTCUT_AUTO);
      this.register(this.accelerator);
      if (this.accelerator === pointKey) this.register(SHORTCUT_POINT);
    } else {
      this.release(SHORTCUT_QUICK);
      this.release(SHORTCUT_AUTO);
      this.release(this.accelerator);
      this.release(SHORTCUT_POINT);
    }
    if (this.stop) this.register(SHORTCUT_STOP);
  }

  uninstall() {
    this.endPreview();
    for (const accelerator of this.owned) this.release(accelerator);
  }

  preview(accelerator: unknown): boolean {
    if (accelerator === null) {
      this.endPreview();
      return true;
    }
    if (!this.on || (accelerator !== "" && !validPointShortcut(accelerator))) return false;
    if (accelerator === this.candidate) return true;
    if (!this.editing) {
      const prefs = api().BrowserWindow.getFocusedWindow();
      if (!prefs || labelOf(prefs.webContents) !== "prefs") return false;
      const contents = prefs.webContents;
      const stop = () => this.endPreview();
      prefs.once("blur", stop);
      prefs.once("closed", stop);
      contents.once("did-start-loading", stop);
      contents.once("render-process-gone", stop);
      contents.setIgnoreMenuShortcuts(true);
      this.detach = () => {
        prefs.off("blur", stop);
        prefs.off("closed", stop);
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
      this.candidate &&
      this.candidate !== this.accelerator &&
      this.candidate !== SHORTCUT_AUTO &&
      !(this.accelerator === pointKey && this.candidate === SHORTCUT_POINT)
    )
      this.release(this.candidate);
  }

  private endPreview() {
    this.releaseCandidate();
    this.candidate = null;
    this.detach?.();
    this.detach = undefined;
  }

  save(on: boolean, accelerator: unknown = this.accelerator) {
    if (!validPointShortcut(accelerator)) throw "invalid_shortcut";
    const previous = this.accelerator;
    const alreadyOwned = this.owned.has(accelerator);
    const changing = accelerator !== previous;
    if (on && (changing || this.on) && !this.register(accelerator)) throw "shortcut_unavailable";
    try {
      mkdirSync(appConfigDir(), { recursive: true });
      writePrivate(file(), JSON.stringify({ on, accelerator }), true);
    } catch {
      if (!alreadyOwned) this.release(accelerator);
      throw "shortcut_save_failed";
    }
    this.on = on;
    this.accelerator = accelerator;
    this.endPreview();
    if (changing && previous !== SHORTCUT_AUTO) this.release(previous);
    if (changing && previous === pointKey && accelerator !== SHORTCUT_POINT) this.release(SHORTCUT_POINT);
    this.install();
    return this.settings;
  }
}
