import { spyOn } from "bun:test";
import { DOCK_PANELS_QUERY } from "@/hooks/useDockPanels";

/**
 * A window too narrow for a side pane to stand beside the conversation (`useDockPanels`): panes float over a scrim
 * there. Every other media query answers as before. Returns the restore.
 */
export function narrowForDock(): () => void {
  const real = window.matchMedia.bind(window);
  const spy = spyOn(window, "matchMedia").mockImplementation((q: string) =>
    q === DOCK_PANELS_QUERY
      ? ({
          matches: false,
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        } as unknown as MediaQueryList)
      : real(q),
  );
  return () => spy.mockRestore();
}
