/**
 * The extension's service worker (docs/adr/doug-0078-browser-extension.md): the toolbar button opens the side panel,
 * and the first install opens the options page to connect a server. Everything else happens in the panel.
 *
 * Agents in the person's tabs (docs/adr/doug-0079-person-browser.md): the panel says which tabs it holds with Chrome's
 * debugger; when the panel closes, they are let go here, so no agent keeps a tab with nobody watching.
 */
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") void chrome.runtime.openOptionsPage();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "agents") return;
  let held: number[] = [];
  port.onMessage.addListener((message) => {
    const tabs = (message as { attached?: unknown }).attached;
    if (Array.isArray(tabs)) held = tabs.filter((t): t is number => typeof t === "number");
  });
  port.onDisconnect.addListener(() => {
    for (const tabId of held) void chrome.debugger.detach({ tabId }).catch(() => {});
    held = [];
  });
});
