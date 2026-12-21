/**
 * The app's way out and back in: the children finish their work (every runner gets `shutdown` and a few seconds, the
 * server here drains, at most 25 s, side by side), then the app exits or opens anew. When quitting (not reopening) on
 * macOS with the background service on, the paired homes are handed to LaunchAgents so this Mac stays available.
 */
import { api } from "./api";
import { hooks } from "./hooks";
import { shutdown as shutdownServer } from "./local-server";
import { runners } from "./runners";
import { setReopenAfterFailedUpdate, setStopChildrenBeforeUpdate } from "./updater";

/** Set by a person's Reopen: the reopened app keeps the arguments it started with, `--autostart` too, and opens its windows all the same. */
export const REOPENED_VAR = "DOUGBOT_DESKTOP_REOPENED";

/** The children finish their work (the runners and the server here, side by side). */
export async function stopChildren(handoffBackground: boolean): Promise<void> {
  const server = shutdownServer();
  await runners.shutdownAll();
  if (handoffBackground) runners.handoffToBackground();
  await server;
}

/**
 * What an update does before `quitAndInstall`: the windows are let go (`prepareToLeave`, which makes their close really
 * close) and then the children stop. Installing is a quit: if the windows still held their close, their guards would
 * veto it with the runners and the server here already gone.
 */
export const updateStopper = (stop: (handoffBackground: boolean) => Promise<void>) => async (): Promise<void> => {
  hooks.prepareToLeave();
  await stop(false);
};

setStopChildrenBeforeUpdate(updateStopper(stopChildren));

/** An install that never took the app down: its children are gone already, so it only opens again, as it was. */
export function reopenAsWas(app: AppExit): void {
  process.env[REOPENED_VAR] = "1";
  app.relaunch({ args: process.argv.slice(1) });
  app.exit(0);
}

setReopenAfterFailedUpdate(() => reopenAsWas(api().app));

let leaving = false;

/** What `leave` needs of Electron. */
export interface AppExit {
  exit(code: number): void;
  relaunch(options?: { args?: string[] }): void;
}

/** Quitting, or (`again`) reopening: once, the windows go at once, the children stop, then the app exits or opens anew. */
export async function leave(app: AppExit, again: boolean): Promise<void> {
  if (leaving || runners.isQuitting()) return;
  leaving = true;
  hooks.prepareToLeave();
  await stopChildren(!again);
  if (again) return reopenAsWas(app);
  app.exit(0);
}

/** Graceful quit: the children stop, then the app exits. */
export const beginQuit = (app: AppExit): Promise<void> => leave(app, false);

/** A person's Reopen: the runners and the server here finish their work first, as when quitting; then the app opens again, its windows shown. */
export const reopen = (app: AppExit): Promise<void> => leave(app, true);

/**
 * The app is asked to quit (⌘Q, the Dock, the system, an update's `quitAndInstall`). Not stopped yet: the quit waits for
 * the children (`beginQuit`). Already stopped (an update stopped them before it asked): nothing waits, and the windows
 * are let go all the same so none of them holds the quit back.
 */
export function beforeQuit(
  event: { preventDefault(): void },
  app: AppExit,
  childrenGone: () => boolean = () => runners.isShutDown(),
  quit: (app: AppExit) => Promise<void> = beginQuit,
): void {
  if (!childrenGone()) {
    event.preventDefault();
    void quit(app);
    return;
  }
  hooks.prepareToLeave();
}

/** Taken once at start: a later reopen for an update keeps a start at login in the background. */
export function takeReopened(): boolean {
  const reopened = process.env[REOPENED_VAR] !== undefined;
  delete process.env[REOPENED_VAR];
  return reopened;
}

/** For tests. */
export function resetLifecycle(): void {
  leaving = false;
}
