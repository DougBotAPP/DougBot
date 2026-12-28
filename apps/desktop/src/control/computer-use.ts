/**
 * Agents using this computer's screen or a browser, on the menu bar's popover (the Mac's parity with the tray of
 * Windows and Linux, `electron/main/computer-use.ts`): a runner on protocol `COMPUTER_USE_STOP_PROTOCOL` or later
 * lists them (`computerUse.list`) and lets go of one (`computerUse.stop`) while every other agent and its own
 * turn go on. An older runner is never asked: its rows stay as they were (the person's apps with `apps.stop`,
 * the browser with its own Parar) and the general pause still stops everyone.
 */
import { COMPUTER_USE_STOP_PROTOCOL, type ComputerUseAgent } from "@dougbot/adapters/machine-protocol";
import type { ControlAppUse, ControlBrowser } from "@dougbot/adapters/runner-control";
import type { Home } from "./store";

/** How often the open popover looks again (the runner says nothing when an agent stops using the screen). */
export const COMPUTER_USE_POLL_MS = 15_000;

/** Whether this home's runner lists and stops agents one by one. */
export const speaksComputerUse = (home: Pick<Home, "hello" | "status">): boolean =>
  home.status?.paired === true && (home.hello?.protocol ?? 0) >= COMPUTER_USE_STOP_PROTOCOL;

/** What the popover shows for one home: the computer-use rows, and the app uses and browsers left as they were. */
export interface ComputerUseView {
  agents: ComputerUseAgent[];
  uses: ControlAppUse[];
  browsers: ControlBrowser[];
}

/**
 * One row per agent the runner lists, except an agent only in its browser that already has a browser row (that
 * row has Ver and its own Parar). An agent with a row here drops its person's-apps row: this Stop covers them.
 */
export function computerUseView(
  listed: readonly ComputerUseAgent[] | undefined,
  uses: readonly ControlAppUse[],
  browsers: readonly ControlBrowser[],
): ComputerUseView {
  if (!listed || listed.length === 0) return { agents: [], uses: [...uses], browsers: [...browsers] };
  let inBrowser: Set<string> | null = null;
  if (browsers.length > 0) {
    inBrowser = new Set<string>();
    for (const b of browsers) inBrowser.add(b.agentId);
  }
  const agents: ComputerUseAgent[] = [];
  let shown: Set<string> | null = null;
  for (const a of listed) {
    if (inBrowser?.has(a.agentId) && a.using.every((u) => u === "browser")) continue;
    agents.push(a);
    if (uses.length > 0) {
      if (!shown) shown = new Set<string>();
      shown.add(a.agentId);
    }
  }
  const filteredUses = shown ? uses.filter((u) => !shown.has(u.agentId)) : [...uses];
  return { agents, uses: filteredUses, browsers: [...browsers] };
}

/** The same lists, compared by what a row shows (so a poll that found nothing new renders nothing). */
export function sameComputerUse(a: readonly ComputerUseAgent[], b: readonly ComputerUseAgent[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.agentId !== y.agentId || x.agentName !== y.agentName) return false;
    if (x.using.length !== y.using.length) return false;
    for (let j = 0; j < x.using.length; j++) {
      if (x.using[j] !== y.using[j]) return false;
    }
  }
  return true;
}
