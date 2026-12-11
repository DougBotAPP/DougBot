import { spyOn } from "bun:test";
import { DOCK_PANELS_QUERY } from "@/hooks/useDockPanels";

/**
 * A window too narrow for a side pane to stand beside the conversation (`useDockPanels`): panes float over a scrim
 * there. `narrower` names queries that match on that window too (a DM's sidebar too narrow for its column). Every
 * other media query answers as before. Returns the restore.
 */
export function narrowForDock(narrower: string[] = []): () => void {
  const real = window.matchMedia.bind(window);
  const spy = spyOn(window, "matchMedia").mockImplementation((q: string) =>
    q === DOCK_PANELS_QUERY || narrower.includes(q)
      ? ({
          matches: narrower.includes(q),
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        } as unknown as MediaQueryList)
      : real(q),
  );
  return () => spy.mockRestore();
}
