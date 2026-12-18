import { loadLanguage } from "./lang";
import { el, followTheme, t } from "./setup";

/*
 * The panel for the moment between a click on an agent's "open it in my browser" card and the new tab
 * (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18): Chrome opens a side panel only inside the click, before
 * the tab exists, so the window's panel shows this until the tab's own panel takes its place.
 */

await loadLanguage();
followTheme();
document.documentElement.lang = chrome.i18n.getUILanguage();
const root = document.getElementById("root") as HTMLElement;
root.replaceChildren(
  el(
    "div",
    { className: "connecting", role: "status" },
    el(
      "span",
      { className: "connecting__face" },
      el("img", { src: "icons/icon-128.png", alt: "", width: 72, height: 72, decoding: "async" }),
    ),
    el(
      "p",
      { className: "connecting__text" },
      t("panelOpening"),
      el("span", { className: "connecting__dots", ariaHidden: "true" }, el("i"), el("i"), el("i")),
    ),
  ),
);
