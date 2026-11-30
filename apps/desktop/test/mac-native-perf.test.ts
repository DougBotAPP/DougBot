import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WALK } from "@dougbot/ui/motion/doug-walk";

const ROOT = path.join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("native macOS shell performance & vibrancy guards", () => {
  test("main_window.rs enables NSVisualEffectView Sidebar, trackpad back/forward gestures, and coalesced layout sync", () => {
    const rs = readSrc("src-tauri/src/main_window.rs");
    expect(rs).toContain("Effect::Sidebar");
    expect(rs).toContain("EffectState::FollowsWindowActiveState");
    expect(rs).toContain("setAllowsBackForwardNavigationGestures: true");
    expect(rs).toContain("LIGHTS_PENDING");
    expect(rs).toContain("LAST_FIT");
  });

  test("lib.rs applies native Popover vibrancy effect on macOS", () => {
    const rs = readSrc("src-tauri/src/lib.rs");
    expect(rs).toContain("Effect::Popover");
    expect(rs).toContain("EffectState::Active");
  });

  test("cover.rs closes cover webview after fade to free RAM and syncs fade duration with doug-walk.ts", () => {
    const rs = readSrc("src-tauri/src/cover.rs");
    expect(rs).toContain(`const FADE: Duration = Duration::from_millis(${WALK.exit});`);
    expect(rs).toContain("cover.close()");
    const coverTs = readSrc("src/cover/main.ts");
    expect(coverTs).toContain("stopTimers()");
    expect(coverTs).toContain("startTimers()");
  });

  test("window_state.rs caches window geometry and flushes disk writes asynchronously", () => {
    const rs = readSrc("src-tauri/src/window_state.rs");
    expect(rs).toContain("CACHED");
    expect(rs).toContain("std::thread::spawn");
    expect(rs).toContain("WRITE_GEN");
  });

  test("notch and popover avoid idle polling timers", () => {
    const notchRs = readSrc("src-tauri/src/notch.rs");
    expect(notchRs).toContain("NSApplicationDidChangeScreenParametersNotification");
    expect(notchRs).toContain("native::find().is_some()");

    const notchTsx = readSrc("src/windows/Notch.tsx");
    expect(notchTsx).toContain("onNotchScreen");
    expect(notchTsx).not.toContain("setInterval(ask, 10_000)");

    const popoverTsx = readSrc("src/windows/Popover.tsx");
    expect(popoverTsx).toContain('document.visibilityState === "visible"');
  });

  test("backend helpers reuse HTTP agent, cache served_here & tray icons, and avoid /bin/date spawns", () => {
    const workspacesRs = readSrc("src-tauri/src/workspaces.rs");
    expect(workspacesRs).toContain("fn http_agent()");
    expect(workspacesRs).toContain("OnceLock<ureq::Agent>");

    const discoverRs = readSrc("src-tauri/src/discover.rs");
    expect(discoverRs).toContain("SERVED_HERE_TTL");

    const serverRs = readSrc("src-tauri/src/local_server.rs");
    expect(serverRs).toContain("libc::localtime_r");
    expect(serverRs).not.toContain('Command::new("date")');

    const trayRs = readSrc("src-tauri/src/tray.rs");
    expect(trayRs).toContain("ICON_CACHE");
    expect(trayRs).toContain("LAST_STATE");
  });
});
