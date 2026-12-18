/**
 * On the DougBot server this extension is set to (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18): says to
 * the app that the extension is here (`data-dougbot-extension` on `<html>` and a `dougbot-extension` event), so an
 * agent's "open it in my browser" card offers its button; and hands that button's click (a person's own, `isTrusted`)
 * to the service worker, which opens the site in a new tab with the panel beside it. It reads nothing else on the page.
 *
 * Bundled as a classic script (`scripts/build.ts`), so it imports only what the bundler inlines.
 */
import { openAskOf } from "../open-ask";

(() => {
  const g = window as unknown as { __dougbotSiteInstalled?: boolean };
  if (g.__dougbotSiteInstalled) return;
  g.__dougbotSiteInstalled = true;

  document.documentElement.dataset.dougbotExtension = chrome.runtime.getManifest().version;
  // Said again once the page's own scripts have run: at document_start nobody on the page listens yet.
  const say = () => window.dispatchEvent(new Event("dougbot-extension"));
  say();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", say, { once: true });

  document.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      const button = event.target.closest("[data-dougbot-open]");
      if (!button) return;
      const ask = openAskOf(button);
      if (!ask) return;
      // At once, inside the click: Chrome opens a side panel only in answer to the person's gesture.
      void chrome.runtime.sendMessage({ __dougbotOpenAsk: 1, ...ask }).catch(() => undefined);
    },
    true,
  );
})();
