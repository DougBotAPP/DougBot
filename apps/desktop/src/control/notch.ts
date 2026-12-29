import type { ActivitySaid, ControlBrowser, ControlJob } from "@dougbot/adapters/runner-control";
import type { Home } from "./store";

/** Preference: show the agents in the MacBook's notch (Preferências → Geral). */
export const NOTCH_PREF = "notch";

/** On by default on a Mac, where the notch is (the window only exists while it's on); off elsewhere. */
export const notchDefault = (platform: string) => platform === "mac";

/** Preference: where the island goes on a screen without a notch ("bar" until chosen). */
export const ISLAND_SPOT_PREF = "islandSpot";

/** What the notch reads of a home. */
export type NotchHome = Pick<Home, "homeId" | "status" | "jobs">;

/** Something an agent is doing on this Mac now: a job, or its browser. */
export interface NotchWork {
  key: string;
  homeId: string;
  agent?: { id: string; name: string };
  summary: string;
  /** What it is, in words the app says (`saidText`); absent: `summary` as it came. */
  said?: ActivitySaid;
  where?: string;
  command?: string;
  startedAt?: string;
  browser?: boolean;
  /** Native macOS Computer Use session active on this Mac (shows Stop button in Notch). */
  macDesktop?: boolean;
  /** The agent is using this Mac itself (its screen, mouse and keys) or a browser now. */
  use?: NotchUse;
}

export type NotchUse = "computer" | "browser";

/** An agent waiting for a person in its browser (a sign-in, a code…). */
export interface NotchHelp {
  key: string;
  homeId: string;
  agentId: string;
  request?: string;
  link?: string;
  host?: string;
}

/**
 * What the notch shows: a person needed wins, even paused (as the tray's
 * dot); then paused, while work still goes on; then work. Nothing going on
 * hides it, paused or not: the island takes room in the menu bar only for
 * activity.
 */
export interface NotchState {
  kind: "idle" | "working" | "needs" | "paused";
  work: NotchWork[];
  help: NotchHelp[];
}

/** A brain job's `using` counts this long after its last tool that used the computer or a browser. */
export const USING_MS = 60_000;

const ISO_CACHE_MAX = 512;
const isoMsCache = new Map<string, number>();

function parseIsoMs(iso: string): number {
  const cached = isoMsCache.get(iso);
  if (cached !== undefined) return cached;
  const parsed = Date.parse(iso);
  if (isoMsCache.size >= ISO_CACHE_MAX) isoMsCache.clear();
  isoMsCache.set(iso, parsed);
  return parsed;
}

const usingNow = (j: ControlJob, now: number): NotchUse | null => {
  if (!j.using || !j.usingAt) return null;
  const at = parseIsoMs(j.usingAt);
  return Number.isFinite(at) && now - at < USING_MS ? j.using : null;
};

const jobWork = (h: NotchHome, j: ControlJob, now: number): NotchWork => {
  const item: NotchWork = {
    key: `${h.homeId}:${j.id}`,
    homeId: h.homeId,
    summary: j.summary,
    startedAt: j.startedAt,
  };
  if (j.agent) item.agent = j.agent;
  if (j.said) item.said = j.said;
  if (j.where) item.where = j.where;
  if (j.command) item.command = j.command;
  const use = usingNow(j, now);
  if (use) item.use = use;
  return item;
};

/**
 * A browser counts as work this long after the agent's last command (it thinks between steps). Open
 * alone isn't work: the runner keeps it up 15 min idle, and the notch stayed on after the run.
 */
export const BROWSER_BUSY_MS = 90_000;

const browserBusy = (b: ControlBrowser, now: number) => {
  if (b.handoff || b.mode === "control" || !b.actedAt) return true;
  const at = parseIsoMs(b.actedAt);
  return !Number.isFinite(at) || now - at < BROWSER_BUSY_MS;
};

const AGENT_MAP_THRESHOLD = 16;

export function notchStateOf(homes: readonly NotchHome[], now = Date.now()): NotchState {
  const work: NotchWork[] = [];
  const help: NotchHelp[] = [];
  let paused = false;
  for (let hi = 0; hi < homes.length; hi += 1) {
    const h = homes[hi];
    if (!h) continue;
    const status = h.status;
    if (status?.paused.paused) paused = true;
    const macDesktop = status?.macDesktop;
    if (macDesktop?.active) {
      work.push({
        key: `${h.homeId}:macDesktop:${macDesktop.agentId}`,
        homeId: h.homeId,
        agent: { id: macDesktop.agentId, name: macDesktop.agentName },
        summary: "",
        startedAt: macDesktop.startedAt,
        macDesktop: true,
        use: "computer",
      });
    }
    const rawBrowsers = status?.browsers;
    let inBrowser: Set<string> | null = null;
    let singleBrowserAgentId: string | null = null;
    if (rawBrowsers && rawBrowsers.length > 0) {
      const agents = status?.agents;
      let agentNames: Map<string, string> | null = null;
      for (let bi = 0; bi < rawBrowsers.length; bi += 1) {
        const b = rawBrowsers[bi];
        if (!b || (!b.open && !b.handoff)) continue;
        if (!browserBusy(b, now)) continue;
        if (singleBrowserAgentId === null) {
          singleBrowserAgentId = b.agentId;
        } else if (singleBrowserAgentId !== b.agentId) {
          if (inBrowser === null) {
            inBrowser = new Set<string>();
            inBrowser.add(singleBrowserAgentId);
          }
          inBrowser.add(b.agentId);
        }
        const key = `${h.homeId}:browser:${b.agentId}`;
        const handoff = b.handoff;
        if (handoff?.status === "pending") {
          const link = handoff.link ?? b.link;
          const item: NotchHelp = {
            key: `${key}:${handoff.request ?? ""}`,
            homeId: h.homeId,
            agentId: b.agentId,
          };
          if (handoff.request) item.request = handoff.request;
          if (link) item.link = link;
          if (b.host) item.host = b.host;
          help.push(item);
        } else {
          let name = "";
          if (agents && agents.length > 0) {
            if (agents.length >= AGENT_MAP_THRESHOLD) {
              if (agentNames === null) {
                agentNames = new Map<string, string>();
                for (let ai = 0; ai < agents.length; ai += 1) {
                  const a = agents[ai];
                  if (a && !agentNames.has(a.id)) agentNames.set(a.id, a.name);
                }
              }
              name = agentNames.get(b.agentId) ?? "";
            } else {
              for (let ai = 0; ai < agents.length; ai += 1) {
                const a = agents[ai];
                if (a && a.id === b.agentId) {
                  name = a.name;
                  break;
                }
              }
            }
          }
          const item: NotchWork = {
            key,
            homeId: h.homeId,
            agent: { id: b.agentId, name },
            summary: "",
            browser: true,
            use: "browser",
          };
          if (b.host) item.where = b.host;
          work.push(item);
        }
      }
    }
    // An agent in its browser shows once, as its browser (its thinking is what drives it), as in the popover.
    const jobs = h.jobs;
    for (let ji = 0; ji < jobs.length; ji += 1) {
      const j = jobs[ji];
      if (!j) continue;
      if (
        j.kind === "brain" &&
        j.agent &&
        (inBrowser !== null ? inBrowser.has(j.agent.id) : singleBrowserAgentId === j.agent.id)
      ) {
        continue;
      }
      work.push(jobWork(h, j, now));
    }
  }
  const kind = help.length > 0 ? "needs" : work.length === 0 ? "idle" : paused ? "paused" : "working";
  return { kind, work, help };
}

/** Work shorter than this ending doesn't announce itself (reading a file, a quick command). */
export const DONE_MIN_MS = 20_000;

/**
 * "Dev terminou": when the last work on this Mac ends, the longest of what just ended, if it ran long
 * enough to be worth saying. Null while something is still going on.
 */
export function finishedOf(
  before: readonly NotchWork[],
  after: readonly NotchWork[],
  now: number,
): { work: NotchWork; ms: number } | null {
  if (after.length > 0 || before.length === 0) return null;
  let best: { work: NotchWork; ms: number } | null = null;
  for (const w of before) {
    if (!w.agent || !w.startedAt) continue;
    const ms = now - parseIsoMs(w.startedAt);
    if (Number.isFinite(ms) && ms >= DONE_MIN_MS && (!best || ms > best.ms)) best = { work: w, ms };
  }
  return best;
}

/** The oldest work's start, for the wing's clock. */
export function oldestStart(work: readonly NotchWork[]): number | null {
  let oldest: number | null = null;
  for (const w of work) {
    const at = w.startedAt ? parseIsoMs(w.startedAt) : Number.NaN;
    if (Number.isFinite(at) && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest;
}
