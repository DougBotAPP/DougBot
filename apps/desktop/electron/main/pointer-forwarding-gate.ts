/**
 * Adaptive pointer-forwarding gate for transparent panel windows on macOS.
 * Leaving `setIgnoreMouseEvents(true, { forward: true })` permanently active installs a global macOS mouse-move
 * monitor that wakes Chromium on every cursor pixel across the entire desktop. Instead, we keep forwarding off
 * while the cursor is outside the window bounds and poll `screen.getCursorScreenPoint()` adaptively (50–250 ms)
 * while the window is visible and click-through, flipping `{ forward: true }` + injecting an entry `mouseMove`
 * only when the cursor enters the panel region.
 */

export const POLL_INTERVAL_NEAR_MS = 50;
export const POLL_INTERVAL_MID_MS = 120;
export const POLL_INTERVAL_FAR_MS = 250;
export const POLL_INTERVAL_IDLE_MS = 500;
export const STATIONARY_BACKOFF_START_MS = 500;
export const STATIONARY_IDLE_MS = 2_000;
export const NEAR_DISTANCE_PX = 60;
export const MID_DISTANCE_PX = 180;
export const ENTRY_MARGIN_PX = 2;
export const POLLS_TO_STOP = 2;

export interface GatePoint {
  x: number;
  y: number;
}

export interface GateBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type GateTimerHandle = ReturnType<typeof setTimeout>;

export interface PointerForwardingGateOptions {
  getCursorScreenPoint: () => GatePoint;
  isWindowVisible: () => boolean;
  getBounds: () => GateBounds | null;
  setForwarding: (forward: boolean) => void;
  sendMouseMove: (x: number, y: number) => void;
  sendMouseLeave?: () => void;
  setTimeout?: (cb: () => void, ms: number) => GateTimerHandle;
  clearTimeout?: (timer: GateTimerHandle) => void;
}

/** Euclidean/Chebyshev distance from `point` to `bounds` (0 when inside, expanded by `ENTRY_MARGIN_PX`). */
export function distanceToBounds(bounds: GateBounds, point: GatePoint, margin = ENTRY_MARGIN_PX): number {
  const left = bounds.x - margin;
  const top = bounds.y - margin;
  const right = bounds.x + bounds.width + margin;
  const bottom = bounds.y + bounds.height + margin;
  const dx = Math.max(left - point.x, 0, point.x - right);
  const dy = Math.max(top - point.y, 0, point.y - bottom);
  return Math.max(dx, dy);
}

/** Adaptive poll interval from distance to panel bounds: 50 ms close, 120 ms mid-screen, 250 ms far. */
export function pollIntervalForDistance(distance: number): number {
  if (distance <= NEAR_DISTANCE_PX) return POLL_INTERVAL_NEAR_MS;
  if (distance <= MID_DISTANCE_PX) return POLL_INTERVAL_MID_MS;
  return POLL_INTERVAL_FAR_MS;
}

/** Progressive backoff when the cursor stays stationary outside the panel, capped at `POLL_INTERVAL_IDLE_MS`. */
export function stationaryPollInterval(baseMs: number, stationaryMs: number): number {
  if (stationaryMs < STATIONARY_BACKOFF_START_MS || baseMs >= POLL_INTERVAL_IDLE_MS) return baseMs;
  if (stationaryMs >= STATIONARY_IDLE_MS) return POLL_INTERVAL_IDLE_MS;
  const span = STATIONARY_IDLE_MS - STATIONARY_BACKOFF_START_MS;
  const progress = (stationaryMs - STATIONARY_BACKOFF_START_MS) / span;
  return Math.min(POLL_INTERVAL_IDLE_MS, Math.round(baseMs + (POLL_INTERVAL_IDLE_MS - baseMs) * progress));
}

export class PointerForwardingGate {
  readonly #options: PointerForwardingGateOptions;
  readonly #setTimer: (cb: () => void, ms: number) => GateTimerHandle;
  readonly #clearTimer: (timer: GateTimerHandle) => void;
  #timer: GateTimerHandle | null = null;
  #forwarding = false;
  #interactive = false;
  #paused = false;
  #forceSyncOnExit = false;
  #outsidePolls = 0;
  #lastCursor: GatePoint | null = null;
  #stationaryMs = 0;
  #lastScheduledMs = 0;
  #disposed = false;

  constructor(options: PointerForwardingGateOptions) {
    this.#options = options;
    this.#setTimer = options.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
    this.#clearTimer = options.clearTimeout ?? ((timer) => clearTimeout(timer));
  }

  get forwarding(): boolean {
    return this.#forwarding;
  }

  get interactive(): boolean {
    return this.#interactive;
  }

  setInteractive(next: boolean): void {
    if (this.#disposed) return;
    const wasInteractive = this.#interactive;
    this.#interactive = next;
    this.#outsidePolls = 0;
    this.#resetStationary();
    if (next) {
      this.#cancelTimer();
      this.#forwarding = false;
      this.#forceSyncOnExit = false;
      return;
    }
    if (wasInteractive) this.#forceSyncOnExit = true;
    this.sync();
  }

  setPaused(paused: boolean): void {
    if (this.#disposed || this.#paused === paused) return;
    this.#paused = paused;
    this.#resetStationary();
    if (paused) {
      this.#outsidePolls = 0;
      this.#cancelTimer();
      if (this.#forwarding) {
        this.#forwarding = false;
        this.#forceSyncOnExit = true;
        this.#options.sendMouseLeave?.();
        this.#options.setForwarding(false);
      }
      return;
    }
    this.sync();
  }

  sync(): void {
    this.#cancelTimer();
    if (this.#disposed || this.#interactive || this.#paused) return;

    if (!this.#options.isWindowVisible()) {
      this.#resetStationary();
      if (this.#forwarding || this.#forceSyncOnExit) {
        this.#outsidePolls = 0;
        this.#forwarding = false;
        this.#forceSyncOnExit = false;
        this.#options.sendMouseLeave?.();
        this.#options.setForwarding(false);
      }
      return;
    }

    const bounds = this.#options.getBounds();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
      this.#resetStationary();
      if (this.#forwarding || this.#forceSyncOnExit) {
        this.#outsidePolls = 0;
        this.#forwarding = false;
        this.#forceSyncOnExit = false;
        this.#options.sendMouseLeave?.();
        this.#options.setForwarding(false);
      }
      this.#schedule(POLL_INTERVAL_FAR_MS);
      return;
    }

    const cursor = this.#options.getCursorScreenPoint();
    const distance = distanceToBounds(bounds, cursor);
    const inside = distance === 0;

    if (inside) {
      this.#outsidePolls = 0;
      this.#resetStationary();
      const entered = !this.#forwarding;
      if (entered || this.#forceSyncOnExit) {
        this.#forwarding = true;
        this.#forceSyncOnExit = false;
        this.#options.setForwarding(true);
      }
      if (entered) {
        this.#options.sendMouseMove(Math.round(cursor.x - bounds.x), Math.round(cursor.y - bounds.y));
      }
      this.#schedule(POLL_INTERVAL_NEAR_MS);
      return;
    }

    if (this.#forwarding) {
      if (this.#forceSyncOnExit) {
        this.#forwarding = false;
        this.#forceSyncOnExit = false;
        this.#outsidePolls = 0;
        this.#options.sendMouseLeave?.();
        this.#options.setForwarding(false);
      } else {
        this.#outsidePolls += 1;
        if (this.#outsidePolls < POLLS_TO_STOP) {
          this.#resetStationary();
          this.#schedule(POLL_INTERVAL_NEAR_MS);
          return;
        }
        this.#forwarding = false;
        this.#outsidePolls = 0;
        this.#options.sendMouseLeave?.();
        this.#options.setForwarding(false);
      }
    } else if (this.#forceSyncOnExit) {
      this.#forceSyncOnExit = false;
      this.#outsidePolls = 0;
      this.#options.sendMouseLeave?.();
      this.#options.setForwarding(false);
    }

    const baseInterval = pollIntervalForDistance(distance);
    const moved = this.#lastCursor === null || this.#lastCursor.x !== cursor.x || this.#lastCursor.y !== cursor.y;
    this.#lastCursor = { x: cursor.x, y: cursor.y };
    if (moved) {
      this.#stationaryMs = 0;
      this.#schedule(baseInterval);
    } else {
      this.#stationaryMs += this.#lastScheduledMs;
      this.#schedule(stationaryPollInterval(baseInterval, this.#stationaryMs));
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#outsidePolls = 0;
    this.#resetStationary();
    this.#cancelTimer();
    if (this.#forwarding) {
      this.#forwarding = false;
      this.#options.sendMouseLeave?.();
      this.#options.setForwarding(false);
    }
  }

  #resetStationary(): void {
    this.#lastCursor = null;
    this.#stationaryMs = 0;
    this.#lastScheduledMs = 0;
  }

  #schedule(delayMs: number): void {
    if (this.#disposed || this.#interactive || this.#paused) return;
    this.#lastScheduledMs = delayMs;
    const handle = this.#setTimer(() => {
      this.#timer = null;
      this.sync();
    }, delayMs);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    this.#timer = handle;
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    this.#clearTimer(this.#timer);
    this.#timer = null;
  }
}
