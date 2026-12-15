import type { BaseWindow, BrowserWindow, WebContentsView } from "electron";
import { api } from "./api";
import type { ScreenHitRect } from "./screen-hit";

export function callBounds(display: ScreenHitRect, panel: ScreenHitRect | null) {
  const { width, height } = display;
  const left = panel ? Math.max(0, Math.min(width - 1, Math.floor(panel.x) - 24)) : 0;
  const top = panel ? Math.max(0, Math.min(height - 1, Math.floor(panel.y) - 24)) : 0;
  const right = panel ? Math.min(width, Math.ceil(panel.x + panel.width) + 24) : width;
  const bottom = panel ? Math.min(height, Math.ceil(panel.y + panel.height) + 24) : height;
  return {
    frame: {
      x: display.x + left,
      y: display.y + top,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    },
    view: { x: -left, y: -top, width, height },
  };
}

export class LinuxCall {
  private awaitingFocus: ReturnType<typeof setTimeout> | null = null;
  private suspended = false;
  private sidebar: { display: ScreenHitRect; panel: ScreenHitRect } | null = null;
  private passive: BaseWindow | null = null;
  private floating: BaseWindow | null = null;
  private waylandSidebar = false;
  private compact: ReturnType<typeof callBounds> | null = null;
  constructor(
    private readonly main: BrowserWindow,
    private readonly view: WebContentsView,
    readonly wayland = false,
  ) {
    this.attach();
    if (wayland) main.on("resize", () => this.resize());
    else {
      main.on("focus", () => this.endActivation());
      main.on("blur", () => {
        if (!this.floating) this.showSidebar();
      });
    }
  }

  get window() {
    return this.floating && !this.floating.isDestroyed() ? this.floating : this.main;
  }

  focus() {
    this.view.webContents.focus();
  }

  private attach() {
    this.main.contentView.addChildView(this.view);
    this.resize();
  }

  resize() {
    const { width, height } = this.main.getContentBounds();
    if (this.compact) {
      const { frame, view } = this.compact;
      this.view.setBounds({
        ...view,
        x: width >= view.width ? 0 : view.x + Math.round((width - frame.width) / 2),
        y: height >= view.height ? 0 : view.y + Math.round((height - frame.height) / 2),
      });
      return;
    }
    this.view.setBounds({ x: 0, y: 0, width, height });
  }

  fitWayland(display: ScreenHitRect, panel: ScreenHitRect | null, sidebar = false) {
    if (!this.wayland || this.main.isDestroyed() || (!panel && !this.compact)) return;
    const restorePosition = this.waylandSidebar && !panel && this.main.isVisible();
    this.waylandSidebar = sidebar && !!panel;
    this.compact = panel ? callBounds(display, panel) : null;
    const { width, height } = this.compact?.frame ?? display;
    this.main.setContentSize(width, height, false);
    this.resize();
    if (restorePosition) {
      const active = this.main.isFocused();
      this.main.hide();
      if (active) {
        this.main.show();
        this.focus();
      } else this.main.showInactive();
    }
  }

  dock(display: ScreenHitRect, panel: ScreenHitRect | null) {
    if (this.wayland) return;
    if (!panel) {
      this.endActivation();
      this.sidebar = null;
      if (this.passive && this.floating === this.passive) this.restore("active");
      if (this.passive && !this.passive.isDestroyed()) this.passive.destroy();
      this.passive = null;
      return;
    }
    this.sidebar = { display, panel };
    const frame = { ...panel, x: display.x + panel.x, y: display.y + panel.y };
    if (!this.passive || this.passive.isDestroyed()) this.passive = this.makeWindow(frame);
    else this.passive.setBounds(frame, false);
    if (this.floating && this.floating !== this.passive) this.restore("active");
    this.showSidebar();
  }

  private endActivation() {
    if (this.awaitingFocus) clearTimeout(this.awaitingFocus);
    this.awaitingFocus = null;
  }

  activateSidebar() {
    if (
      !this.sidebar ||
      !this.passive ||
      this.floating !== this.passive ||
      this.passive.isDestroyed() ||
      !this.passive.isVisible()
    )
      return;
    this.awaitingFocus = setTimeout(() => {
      this.awaitingFocus = null;
      this.showSidebar();
    }, 250);
    this.restore("active");
  }

  suspendSidebar(active: boolean) {
    this.suspended = active;
    if (!active) this.showSidebar();
  }

  private showSidebar() {
    if (this.awaitingFocus || this.suspended || !this.sidebar || this.main.isDestroyed() || this.main.isFocused())
      return;
    if (!this.floating && !this.main.isVisible()) return;
    const { display, panel } = this.sidebar;
    const passive = this.passive;
    if (!passive || passive.isDestroyed()) return;
    if (!this.floating) {
      this.floating = passive;
      passive.showInactive();
      this.main.contentView.removeChildView(this.view);
      passive.contentView.addChildView(this.view);
    }
    this.view.setBounds({ x: -panel.x, y: -panel.y, width: display.width, height: display.height });
    this.main.hide();
  }

  private makeWindow(frame: ScreenHitRect) {
    const { BaseWindow } = api();
    return new BaseWindow({
      ...frame,
      show: false,
      frame: false,
      transparent: true,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      enableLargerThanScreen: true,
    });
  }

  float(display: ScreenHitRect, panel: ScreenHitRect) {
    if (this.floating) return;
    const floating = this.makeWindow(callBounds(display, panel).frame);
    this.floating = floating;
    this.main.contentView.removeChildView(this.view);
    floating.contentView.addChildView(this.view);
    this.fit(display, panel);
    floating.showInactive();
    this.main.hide();
  }

  fit(display: ScreenHitRect, panel: ScreenHitRect | null) {
    if (!this.floating || this.floating.isDestroyed()) return;
    const bounds = callBounds(display, panel);
    this.floating.setBounds(bounds.frame, false);
    this.view.setBounds(bounds.view);
  }

  restore(mode: "active" | "inactive" | "hidden") {
    const floating = this.floating;
    if (!floating || this.main.isDestroyed()) return false;
    this.floating = null;
    if (!floating.isDestroyed()) floating.contentView.removeChildView(this.view);
    this.attach();
    if (mode === "active") {
      this.main.show();
      this.view.webContents.focus();
    } else if (mode === "inactive") this.main.showInactive();
    if (!floating.isDestroyed()) {
      if (floating === this.passive) floating.hide();
      else floating.destroy();
    }
    return true;
  }

  dispose() {
    this.endActivation();
    this.sidebar = null;
    if (this.passive && !this.passive.isDestroyed()) this.passive.destroy();
    this.passive = null;
    if (this.floating && !this.floating.isDestroyed()) this.floating.destroy();
    this.floating = null;
    const contents = this.view.webContents;
    if (contents && !contents.isDestroyed()) contents.close();
  }
}
