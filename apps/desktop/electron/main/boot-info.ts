/**
 * What the main window's page reads of the app as it starts (`window.__agentesDesktop`): nothing of the computer but
 * how it draws. Kept in memory, made once (`precompute`) before the window is: the preload asks synchronously
 * (`sendSync`), so answering it must touch no disk and start no program. How it draws is told by `graphics.ts`
 * (`setSystemFacts`), which decides it before the app is ready.
 */

import type { BootInfo } from "./ipc";
import { sitePlatform } from "./paths";
import { appVersion } from "./version";

let system: Record<string, string> | null = null;
let drawing: "gpu" | "cpu" = "gpu";
let ready: BootInfo | null = null;

/** How the window draws (`renderer`) and, on Linux, the graphics facts for the page's error reports. */
export function setSystemFacts(facts: Record<string, string> | null, renderer: "gpu" | "cpu" = "gpu"): void {
  system = facts;
  drawing = renderer;
  ready = null;
}

/** Builds the answer now, in memory: the window layer does it once, before the first window. */
export function precompute(): BootInfo {
  ready = { version: appVersion(), platform: sitePlatform(), renderer: drawing, system };
  return ready;
}

/** The facts as the page reads them. Never reads a file or runs a program. */
export function bootInfo(): BootInfo {
  return ready ?? precompute();
}
