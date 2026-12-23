/**
 * The app opens from this computer (docs/adr/doug-0224-reopen-from-this-computer.md): the service worker (public/sw.js)
 * keeps the workspace's page and its built files, so the next opening draws the last conversation before the server has
 * answered anything. Registering it asks nothing of the person; notifications (web-push.ts) use the same worker.
 */
import { checkAppVersion } from "./app-version";
import { inExtension } from "./extension-env";

/** What the worker posts once a newer build is kept here (`NEW_BUILD_MESSAGE` in public/sw.js). */
export const PAGE_MESSAGE = "dougbot.page.new";

/** Registers the worker, has it keep this page for the next opening, and hears of a newer build. */
export function keepPageHere(
  container: ServiceWorkerContainer | undefined = navigator.serviceWorker,
  options: { framed?: boolean; askServer?: () => Promise<void> } = {},
): void {
  // Missing where the page isn't served securely. In a frame (the extension's panel) the storage isn't the site's.
  if (!container || (options.framed ?? (inExtension() || window.parent !== window))) return;
  const askServer = options.askServer ?? (() => checkAppVersion(true));
  container.addEventListener("message", (event) => {
    // The page in hand is the previous build's: the next page the person opens loads the new one, with no notice.
    if ((event.data as { type?: unknown } | null)?.type === PAGE_MESSAGE) void askServer();
  });
  const first = !container.controller;
  // The first time, the page loaded before there was a worker: asking the server for it again passes through it.
  if (first) container.addEventListener("controllerchange", () => void askServer(), { once: true });
  void container.register("/sw.js", { scope: "/" }).catch(() => {});
}
