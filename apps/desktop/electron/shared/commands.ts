/**
 * What each of the app's pages may ask of the main process. One list for the three preloads (which refuse anything
 * else before it leaves the page), the main process (which checks the caller's window again, never trusting the
 * preload) and the tests. It is the app's own permission table: a command a window isn't listed for does nothing there.
 */

/** The app's own windows, by the label the main process gives each one. */
export type WindowLabel = "popover" | "welcome" | "prefs" | "notch" | "pointer";

/** The windows that load the app's own pages (`index.html`) and carry the `app` preload. */
export const APP_WINDOWS: readonly WindowLabel[] = ["popover", "welcome", "prefs", "notch", "pointer"];

/** The main window (the server's own page, remote) and its cover (the app's page over it while it loads). */
export const MAIN_LABEL = "main";
export const COVER_LABEL = "main-cover";

/**
 * A server window of several open side by side (docs/adr/doug-0156-desktop-multi-server-windows.md): each is
 * `main:<id>` and its cover `main-cover:<id>`, by the server window's own web contents id, so no window's page
 * replaces another's in the registry. The bare `main` and `main-cover` stay labels of the same kind.
 */
export type ServerWindowLabel = typeof MAIN_LABEL | `${typeof MAIN_LABEL}:${number}`;
export type CoverLabel = typeof COVER_LABEL | `${typeof COVER_LABEL}:${number}`;

/** Every label a page may be in. */
export type PageLabel = WindowLabel | ServerWindowLabel | CoverLabel;

/** The label of the server window whose web contents is `id`. */
export const mainLabelFor = (id: number): ServerWindowLabel => `${MAIN_LABEL}:${id}`;
/** The label of the cover over the server window whose web contents is `id`. */
export const coverLabelFor = (id: number): CoverLabel => `${COVER_LABEL}:${id}`;

function numbered(label: string, base: string): boolean {
  const baseLen = base.length;
  const len = label.length;
  if (len === baseLen) return label === base;
  if (len <= baseLen + 1 || label.charCodeAt(baseLen) !== 58 || !label.startsWith(base)) return false;
  for (let i = baseLen + 1; i < len; i++) {
    const code = label.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** Whether `label` is a server window's (any of the ones open). */
export const isMainLabel = (label: string | null | undefined): label is ServerWindowLabel =>
  typeof label === "string" && numbered(label, MAIN_LABEL);
/** Whether `label` is a cover's (over any server window). */
export const isCoverLabel = (label: string | null | undefined): label is CoverLabel =>
  typeof label === "string" && numbered(label, COVER_LABEL);

/** The kind a label is of, for the tables: a server window's or a cover's numbered label reads as the bare one. */
export function baseLabel(label: PageLabel): WindowLabel | typeof MAIN_LABEL | typeof COVER_LABEL {
  if (label.charCodeAt(0) === 109) {
    if (numbered(label, MAIN_LABEL)) return MAIN_LABEL;
    if (numbered(label, COVER_LABEL)) return COVER_LABEL;
  }
  return label as WindowLabel;
}

/** The server window a numbered label (`main:<id>`, `main-cover:<id>`) names; null for a bare one or any other. */
export function windowIdOf(label: string | null | undefined): number | null {
  if (typeof label !== "string") return null;
  const at = label.indexOf(":");
  if (at < 0) return null;
  const id = Number(label.slice(at + 1));
  return Number.isInteger(id) && id >= 0 ? id : null;
}

/** The commands each app window may call. */
export const WINDOW_COMMANDS: Readonly<Record<WindowLabel, readonly string[]>> = {
  notch: [
    "runners_list",
    "runner_send",
    "open_external",
    "notch_info",
    "notch_place",
    "notch_haptic",
    "notch_interactive",
    "notch_open_app",
    "notch_reply",
    "notch_answer",
    "notch_stop_run",
    "notch_open",
    "notch_decide",
  ],
  pointer: [
    "runners_list",
    "runner_send",
    "pointer_hit",
    "pointer_hide",
    "pointer_locked",
    "pointer_targets",
    "pointer_ask",
    "pointer_transcribe",
    "pointer_handoff_notch",
    "pointer_paste_reply",
    "pointer_create_task",
    "pointer_poll",
    "pointer_open_chat",
    "pointer_open",
  ],
  popover: [
    "runners_list",
    "runner_send",
    "runner_add",
    "open_external",
    "reveal_folder",
    "set_tray_state",
    "tray_visible",
    "servers_get",
    // "New window" on the server in front (docs/adr/doug-0156-desktop-multi-server-windows.md).
    "server_choose",
    "workspaces_get",
    "autostart_set",
    "show_window",
    "hide_window",
    "quit_app",
    "app_info",
    "notch_set",
    "notify",
    "notify_site_set",
    "this_mac_reply",
    "app_menu_set",
    "this_mac_listening",
    "local_server_status",
    "local_server_start",
    "local_server_stop",
    "local_server_restart",
    "local_server_diagnostics",
    "local_server_sync",
    "screen_access",
    "accessibility_access",
    "disk_access",
    "privacy_open",
    "update_install",
    "update_quiet",
    "app_update_found",
    "pointer_open",
  ],
  prefs: [
    "runners_list",
    "runner_send",
    "runner_remove",
    "runner_add",
    "open_external",
    "reveal_folder",
    "pick_folder",
    "servers_get",
    "workspaces_get",
    "site_fetch",
    "server_choose",
    "server_remove",
    "server_sign_out",
    "tray_visible",
    "notify_site_set",
    "show_window",
    "hide_window",
    "app_info",
    "app_reopen",
    "compat_get",
    "compat_set",
    "notch_set",
    "notch_info",
    "doug_command_get",
    "doug_command_set",
    "autostart_get",
    "autostart_set",
    "background_service_get",
    "background_service_set",
    "update_install",
    "update_cancel",
    "local_server_status",
    "local_server_start",
    "local_server_stop",
    "local_server_restart",
    "local_server_reach",
    "local_server_reach_stop",
    "local_server_usage",
    "local_server_backup",
    "local_server_backups_set",
    "local_server_restore",
    "local_server_erase",
    "keep_running",
    "open_system_settings",
    "welcome_add",
    "local_server_diagnostics",
    "tailscale_status",
    "tailscale_open",
    "pair_ask",
    "screen_access",
    "screen_request",
    "accessibility_access",
    "disk_access",
    "network_ask",
    "privacy_open",
    "setup_state_get",
    "setup_state_set",
    "pointer_open",
    "pointer_shortcuts_set",
    "pointer_shortcuts_get",
    "pointer_shortcut_preview",
  ],
  welcome: [
    "runners_list",
    "runner_send",
    "runner_add",
    "open_external",
    "servers_get",
    "workspaces_get",
    "server_choose",
    "discover",
    "link_take",
    "welcome_mode_take",
    "show_window",
    "hide_window",
    "app_info",
    "local_server_status",
    "local_server_install",
    "local_server_other_build",
    "local_server_cancel",
    "local_server_reach_stop",
    "local_server_start",
    "local_server_diagnostics",
    "tailscale_status",
    "tailscale_open",
    "autostart_set",
    "site_fetch",
    "pair_link_info",
    "screen_access",
    "screen_request",
    "accessibility_access",
    "disk_access",
    "network_ask",
    "privacy_open",
    "setup_state_get",
    "setup_state_set",
    "pointer_open",
    "pointer_shortcuts_set",
    "pointer_shortcuts_get",
    "pointer_shortcut_preview",
    "pointer_setup_take",
  ],
};

/** The main window's cover: the commands it may call. */
export const COVER_COMMANDS: readonly string[] = [
  "cover_server",
  "cover_retry",
  "cover_hide",
  "cover_check_page",
  "cover_details",
  "servers_get",
  "server_choose",
  "local_server_status",
  "local_server_start",
  "local_server_reach",
  "local_server_tunnel_retry",
  "local_server_diagnostics",
  "show_window",
  "tailscale_status",
  "tailscale_open",
];

/**
 * What the main window's page (the server's own site, a remote page) may ask: six calls, by the name the site already
 * uses (`__TAURI_INTERNALS__.invoke`), each mapped to the channel the main process answers on. Nothing else.
 */
export const MAIN_COMMANDS: Readonly<Record<string, string>> = {
  this_mac: "main:this_mac",
  page_ready: "main:page_ready",
  context_menu: "main:context_menu",
  "plugin:window|minimize": "main:window_minimize",
  "plugin:window|toggle_maximize": "main:window_toggle_maximize",
  "plugin:window|close": "main:window_close",
};

/** The events the main process sends the app's windows (`emit`/`emitTo`), by the names the pages listen for. */
export const APP_EVENTS: readonly string[] = [
  "runner://line",
  "runner://state",
  "window://shown",
  "workspaces://changed",
  "link://pending",
  "update://progress",
  "notch://screen",
  "notch://hover-reset",
  "notch-message",
  "notch-message-read",
  "notch-working",
  "notch-agents",
  "this-mac://request",
  "menu://action",
  "badge://counts",
  "local-server://status",
  "local-server://step",
  "local-server://reach",
  "host://new",
  "pointer://open",
  "pointer://shortcut",
];

/** Channels the preloads and the main process agree on. */
export const CHANNELS = {
  bootInfo: "desktop:boot-info",
  windowLabel: "app:window-label",
  invoke: "app:invoke",
  event: "app:event",
  resize: "app:resize",
  coverInvoke: "cover:invoke",
  /** The main pages hear that a widget on the desktop changed (the page reloads it at once). */
  homeWidgetsChanged: "main:home-widgets-changed",
} as const;
