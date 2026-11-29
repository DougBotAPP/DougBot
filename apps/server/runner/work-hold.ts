/**
 * Bounded hold tracker for idle CLI sessions with background work (`docs/adr/doug-0095-idle-cli-sessions-and-process-cleanup.md` §2).
 * A missed task-end event or forgotten background terminal cannot pin a CLI process in memory forever:
 * - `WORK_HOLD_QUIET_MS` (30 min): max idle time without any change in held-work state;
 * - `WORK_HOLD_MAX_MS` (4 h): absolute ceiling from when the hold started, even if tasks keep changing;
 * - `WORK_HOLD_LOW_MEM_QUIET_MS` (10 min): quiet ceiling applied under `low` or `critical` memory pressure.
 */
export const WORK_HOLD_QUIET_MS = 30 * 60_000;
export const WORK_HOLD_MAX_MS = 4 * 3600_000;
export const WORK_HOLD_LOW_MEM_QUIET_MS = 10 * 60_000;

export class WorkHoldTracker {
  private state: { since: number; changedAt: number; key: string } | null = null;

  update(active: boolean, now: number, changedOrKey?: boolean | string): void {
    if (!active) {
      this.state = null;
      return;
    }
    const key = typeof changedOrKey === "string" ? changedOrKey : "";
    if (!this.state) {
      this.state = { since: now, changedAt: now, key };
      return;
    }
    if (changedOrKey === true || (typeof changedOrKey === "string" && this.state.key !== key)) {
      this.state.changedAt = now;
      if (typeof changedOrKey === "string") this.state.key = key;
    }
  }

  touch(now: number): void {
    if (this.state) this.state.changedAt = now;
  }

  isHeld(now: number, quietLimitMs = WORK_HOLD_QUIET_MS): boolean {
    if (!this.state) return false;
    if (now - this.state.since >= WORK_HOLD_MAX_MS) return false;
    if (now - this.state.changedAt >= quietLimitMs) return false;
    return true;
  }

  get active(): boolean {
    return this.state !== null;
  }

  clear(): void {
    this.state = null;
  }
}
