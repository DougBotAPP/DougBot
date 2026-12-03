/**
 * Electron's API, taken the first time it is used and never at import. The window layer's modules (windows, the tray,
 * the menus, the cover, the main window's bridge…) keep their rules in plain functions and reach Electron only inside
 * the functions that need it, so every rule can be read, run and tested without Electron (a test imports the module and
 * calls the rule; nothing opens). `import("electron")` can't be used here: these calls are synchronous.
 */
import { createRequire } from "node:module";

type Electron = typeof import("electron");

const requireModule = createRequire(import.meta.url);

let loaded: Electron | null = null;

/** Electron's API. Throws outside Electron (a test that reaches it has gone further than the rules). */
export function api(): Electron {
  if (loaded) return loaded;
  const module = requireModule("electron") as Electron | string;
  if (typeof module === "string") throw new Error("not running inside Electron");
  loaded = module;
  return loaded;
}

/** For tests: a stand-in for Electron's API (only the parts the module under test reaches); null takes it away. */
export function provideApi(fake: Partial<Electron> | null): void {
  loaded = fake as Electron | null;
}

/** Whether Electron's API is there (a test, or `bun run` of a script, has none). */
export function inElectron(): boolean {
  try {
    api();
    return true;
  } catch {
    return false;
  }
}
