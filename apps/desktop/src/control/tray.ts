import type { ControlJob, ControlStatus } from "@dougbot/adapters/runner-control";
import { browserBadgeOf } from "./browser";

/**
 * The menu bar icon's states (one template image each, resources/icons/tray). `browsing`: a ring
 * on the symbol while an agent is in its browser; `needs`: a filled dot when one needs a person.
 */
export type TrayState = "idle" | "working" | "paused" | "offline" | "update" | "browsing" | "needs";

export interface TrayInput {
  running: boolean;
  status?: ControlStatus | null;
  jobs: readonly ControlJob[];
}

/** A home that is signed in to an organization (unpaired homes are a sign-in in progress). */
export const isPaired = (h: TrayInput) => h.status?.paired === true;

/** Connected and listening for work. */
export const isOnline = (h: TrayInput) => h.running && h.status?.connection === "online";

/** This Mac's portrait: any organization paused → paused; any online → online. */
export function macStateOf(homes: readonly TrayInput[]): "online" | "paused" | "offline" {
  let anyOnline = false;
  for (const h of homes) {
    if (!isPaired(h)) continue;
    if (h.status?.paused.paused) return "paused";
    if (!anyOnline && isOnline(h)) anyOnline = true;
  }
  return anyOnline ? "online" : "offline";
}

/**
 * One icon for the whole computer: an agent needs a person in its browser → needs (the dot wins,
 * even paused); any organization paused → paused; an agent in its browser → browsing; anything
 * running → working; every organization offline → offline; a newer app → update; else idle.
 */
export function trayStateOf(homes: readonly TrayInput[], updateAvailable: boolean): TrayState {
  let pairedCount = 0;
  let anyPaused = false;
  let anyWorking = false;
  let anyOnline = false;
  let candidateStatuses: ControlStatus[] | null = null;

  for (const h of homes) {
    if (!isPaired(h)) continue;
    const st = h.status;
    pairedCount += 1;
    if (st?.paused.paused) anyPaused = true;
    if (!anyWorking && h.jobs.length > 0) anyWorking = true;
    if (h.running && st) {
      if (!anyOnline && isOnline(h)) anyOnline = true;
      if ((st.browsers && st.browsers.length > 0) || (st.apps && st.apps.length > 0)) {
        if (!candidateStatuses) candidateStatuses = [st];
        else candidateStatuses.push(st);
      }
    }
  }

  const badge = candidateStatuses ? browserBadgeOf(candidateStatuses) : null;
  if (badge === "needs") return "needs";
  if (anyPaused) return "paused";
  if (badge === "browsing") return "browsing";
  if (anyWorking) return "working";
  if (pairedCount > 0 && !anyOnline) return "offline";
  if (updateAvailable) return "update";
  return "idle";
}
