import {
  COMPUTER_USE_RECENT_MS,
  COMPUTER_USE_STOP_MS,
  COMPUTER_USE_STOPPED,
  type ComputerUseAgent,
} from "@dougbot/adapters/machine-protocol";
import type { ControlJob } from "@dougbot/adapters/runner-control";
import { RunnerError } from "./errors";
import { requestUseOf } from "./tool-use";

/**
 * The tray's per-agent Stop on Computer Use (`COMPUTER_USE_STOP_PROTOCOL`): which agents use this computer's screen or
 * a browser now, and which one the person stopped. A stopped agent's screen, browser and person's-apps commands are
 * refused for `COMPUTER_USE_STOP_MS` with `not_allowed`; nothing is killed: its process and turn go on (the refusal is
 * an answer it reads, `COMPUTER_USE_STOPPED`), and every other agent keeps working.
 */
export class ComputerUseStops {
  private readonly stopped = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Stops `agentId` from here on, pruning expired entries first so the map stays bounded. */
  stop(agentId: string): void {
    const now = this.now();
    for (const [id, until] of this.stopped) {
      if (now >= until) this.stopped.delete(id);
    }
    this.stopped.set(agentId, now + COMPUTER_USE_STOP_MS);
  }

  /** Whether `agentId` is stopped now (a stop past its time is forgotten). */
  isStopped(agentId: string): boolean {
    const until = this.stopped.get(agentId);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.stopped.delete(agentId);
    return false;
  }

  /** Throws the clean refusal when `op` uses the screen, a browser or the person's apps for a stopped agent. */
  check(op: string, agentId: string | undefined): void {
    if (!agentId || !gated(op)) return;
    if (this.isStopped(agentId)) throw new RunnerError("not_allowed", COMPUTER_USE_STOPPED);
  }
}

/** The ops a stopped agent no longer gets: what drives or reads the screen or a browser, and the person's apps. */
export function gated(op: string): boolean {
  return requestUseOf(op) !== null || op === "apps.run" || op === "desktop.apps";
}

/**
 * The agents using the screen or a browser lately, from the jobs the runner tells the app about (`ControlJob.using`):
 * one row per agent, its most recent use first, none stopped.
 */
export function computerUseOf(
  jobs: Iterable<ControlJob>,
  now: number,
  isStopped: (agentId: string) => boolean = () => false,
): ComputerUseAgent[] {
  const byAgent = new Map<string, { name?: string; computer?: number; browser?: number }>();
  for (const job of jobs) {
    const id = job.agent?.id;
    const use = job.using;
    if (!id || !use || !job.usingAt || isStopped(id)) continue;
    const at = Date.parse(job.usingAt);
    if (!Number.isFinite(at) || now - at >= COMPUTER_USE_RECENT_MS) continue;
    let row = byAgent.get(id);
    if (!row) {
      row = job.agent?.name ? { name: job.agent.name } : {};
      byAgent.set(id, row);
    }
    const prev = row[use];
    if (prev === undefined || at > prev) row[use] = at;
  }
  const ranked: { agent: ComputerUseAgent; latestAt: number }[] = [];
  for (const [agentId, row] of byAgent) {
    let using: ("computer" | "browser")[];
    let latestAt: number;
    if (row.computer !== undefined && row.browser !== undefined) {
      if (row.computer >= row.browser) {
        using = ["computer", "browser"];
        latestAt = row.computer;
      } else {
        using = ["browser", "computer"];
        latestAt = row.browser;
      }
    } else if (row.computer !== undefined) {
      using = ["computer"];
      latestAt = row.computer;
    } else {
      using = ["browser"];
      latestAt = row.browser ?? now;
    }
    ranked.push({
      latestAt,
      agent: {
        agentId,
        ...(row.name ? { agentName: row.name } : {}),
        using,
        usingAt: new Date(latestAt).toISOString(),
      },
    });
  }
  ranked.sort((a, b) => b.latestAt - a.latestAt);
  return ranked.map((r) => r.agent);
}
