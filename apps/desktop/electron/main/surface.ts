/**
 * What the window layer (windows, tray, menus, the notch, the main window's bridge and its cover) takes from the
 * computer's side, and gives to it, in one place:
 *
 *  - `registerHooks` — how to open, show, hide and tell the windows what the modules ask of them (`hooks.ts`);
 *  - `registerPage` / `unregisterPage` — each window's page when it is made, so its calls are answered as that window's;
 *  - `emit` / `emitTo` — what the app's windows hear (`APP_EVENTS`);
 *  - `register` / `respond` — commands the window layer answers itself (`ipc.ts`; the main window's own channels, `main:*`, answer through `respond`);
 *  - the modules whose state the windows show: servers, workspaces, the server here, runners, prepare, deep links, the lifecycle.
 */

export * as deepLink from "./deep-link";
export { type AppHooks, type BootResult, registerHooks, type WindowName } from "./hooks";
export * as hostSync from "./host-sync";
export { register, respond } from "./ipc";
export { beginQuit, leave, reopen } from "./lifecycle";
export * as localServer from "./local-server";
export * as prepare from "./prepare";
export * as runnersModule from "./runners";
export * as serversModule from "./servers";
export { emit, emitTo, labelOf, pageOf, registerPage, unregisterPage } from "./windows";
export * as workspacesModule from "./workspaces";
