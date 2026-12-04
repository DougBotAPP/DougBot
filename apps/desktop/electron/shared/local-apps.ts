/**
 * IPC channel constants for standalone Mini-App windows (adapted from OpenMausBot, Apache-2.0).
 */

export const LOCAL_APP_CHANNELS = {
  openChat: "local-apps:open-chat",
  install: "local-apps:install",
  uninstall: "local-apps:uninstall",
  addToDesktop: "local-apps:add-desktop",
  removeFromDesktop: "local-apps:remove-desktop",
  listInstalled: "local-apps:list-installed",
} as const;

export const LOCAL_APP_ALLOWED_CHANNELS = new Set<string>(Object.values(LOCAL_APP_CHANNELS));
