import { Button, brandName, Icon, subscribeBrand } from "@dougbot/ui";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { desktopPlatform } from "@/lib/desktop";
import { AgoraButton } from "./Agora";
import { WindowButtons } from "./DesktopWindow";
import { useNavDrawer } from "./NavDrawer";
import { openPalette, useSidebarCollapsed } from "./shell-events";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

/**
 * The desktop app's title bar (ADR 0036, in the glass of docs/adr/doug-0055-redesign-vidro.md): one strip of the
 * page's own ground, no hairline, with glass pills on it. On the left the sidebar toggle, back, forward and Agora in one
 * pill, then the workspace switcher; "Search or ask" with ⌘K centred on the window; nothing at the end, where a lone
 * round button would read as a fourth window button on Windows. Both start at the Mac's inset, so the pills sit at the
 * same place on every system. On a Mac the
 * window's three buttons float over its left end (main-window.ts places them); on Windows the window has no frame and
 * the bar draws the minimize, maximize and close buttons at its right end (`WindowButtons`). Anywhere that isn't a
 * button drags the window (`data-tauri-drag-region`), and a double click there maximizes it. In the workspace only;
 * elsewhere `DesktopDragStrip` (DesktopWindow.tsx) keeps the top draggable, with Windows' buttons.
 */
export function DesktopTitleBar() {
  const { t } = useTranslation();
  const router = useRouter();
  const brand = useSyncExternalStore(subscribeBrand, brandName, brandName);
  const [collapsed, toggleSidebar] = useSidebarCollapsed();
  // A window narrow enough for the drawer (the app's minimum is under it): the same button opens and closes it.
  const drawer = useNavDrawer();
  const inDrawer = !!drawer?.compact;
  const shown = inDrawer ? drawer.open : !collapsed;
  const navLabel = inDrawer
    ? t(drawer.open ? "shell.closeNav" : "shell.openNav")
    : t(collapsed ? "shell.expandNav" : "shell.collapseNav");
  const platform = desktopPlatform();
  const windows = platform === "windows";
  const mod = windows ? "Alt" : "⌘";
  // The search's keys as the window's own system says them: ⌘K on a Mac, Ctrl K elsewhere (the page's own guess reads
  // the engine, which can say Linux inside the Mac app's web view).
  const searchKeys = platform === "mac" ? "⌘K" : "Ctrl K";

  // Back and forward: ⌘[ and ⌘] as in every Mac app, Alt+← and Alt+→ on Windows.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const back = windows ? e.altKey && e.key === "ArrowLeft" : e.metaKey && e.key === "[";
      const forward = windows ? e.altKey && e.key === "ArrowRight" : e.metaKey && e.key === "]";
      if (windows ? e.metaKey || e.ctrlKey || e.shiftKey : e.altKey || e.ctrlKey || e.shiftKey) return;
      if (back) router.history.back();
      else if (forward) router.history.forward();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, windows]);

  return (
    <header className="titlebar" data-tauri-drag-region="deep">
      <div className="titlebar__start" data-tauri-drag-region="deep">
        <div className="titlebar__nav">
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="sidebar"
            data-sidebar-toggle=""
            aria-label={navLabel}
            title={navLabel}
            aria-expanded={shown}
            onClick={inDrawer ? drawer.toggle : toggleSidebar}
          />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="chevronLeft"
            aria-label={t("shell.titleBar.back")}
            title={`${t("shell.titleBar.back")} (${mod}${windows ? "+←" : "["})`}
            onClick={() => router.history.back()}
          />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="chevronRight"
            aria-label={t("shell.titleBar.forward")}
            title={`${t("shell.titleBar.forward")} (${mod}${windows ? "+→" : "]"})`}
            onClick={() => router.history.forward()}
          />
          <AgoraButton below size="sm" className="titlebar__agora" />
        </div>
        <div className="titlebar__workspace">
          <WorkspaceSwitcher brand={brand} bar />
        </div>
      </div>
      <button type="button" className="titlebar__search" onClick={openPalette}>
        <Icon name="search" />
        <span className="titlebar__search-label">{t("places.search")}</span>{" "}
        <span className="titlebar__search-keys" aria-hidden="true">
          {searchKeys}
        </span>
      </button>
      <div className="titlebar__end" data-tauri-drag-region="deep">
        {windows && <WindowButtons />}
      </div>
    </header>
  );
}
