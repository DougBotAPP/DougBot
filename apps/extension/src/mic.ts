import { el, followTheme, t } from "./setup";

/*
 * The microphone's permission (docs/adr/doug-0079-person-browser.md, addendum 2026-12-09): Chrome shows no prompt in
 * a side panel, so the panel opens this page once; allowed here, the extension's grant holds for the panel too.
 */

followTheme();
document.documentElement.lang = chrome.i18n.getUILanguage();
const root = document.getElementById("root") as HTMLElement;
const note = el("p", { className: "lead" });
const ask = el("button", { type: "button", className: "primary" }, t("micAllow"));

let pending = false;

async function request() {
  if (pending) return;
  pending = true;
  ask.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    note.textContent = t("micAllowed");
    ask.hidden = true;
    const tab = await chrome.tabs.getCurrent().catch(() => undefined);
    setTimeout(() => (tab?.id !== undefined ? void chrome.tabs.remove(tab.id) : window.close()), 1200);
  } catch {
    pending = false;
    ask.disabled = false;
    note.textContent = t("micDenied");
  }
}

ask.onclick = () => void request();
root.replaceChildren(
  el(
    "div",
    { className: "view" },
    el("h1", {}, t("micTitle")),
    el("p", { className: "lead" }, t("micLead")),
    ask,
    note,
  ),
);
void request();
