import type { MissionFileName } from "@dougbot/client";
import { useNow as useSightNow } from "@dougbot/ui";
import { createContext, lazy, type ReactNode, Suspense, useCallback, useContext, useMemo, useState } from "react";

const LazyMissionFilesPanel = lazy(() => import("./MissionFiles").then((m) => ({ default: m.MissionFilesPanel })));

/** Re-renders every `ms` while `active` (live durations), pausing when hidden/away (ADR 0228). */
export function useNow(active: boolean, ms = 1000) {
  return useSightNow(active ? ms : false);
}

interface PanelApi {
  openFiles: (missionId: string, tab?: MissionFileName, options?: { diff?: boolean }) => void;
}
const PanelContext = createContext<PanelApi | null>(null);

/** Wraps a conversation: "Arquivos", "Ver plano", "Ver no arquivo" open the same panel. */
export function MissionPanelProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<{ missionId: string; tab: MissionFileName; diff: boolean } | null>(null);
  const api = useMemo<PanelApi>(
    () => ({
      openFiles: (missionId, tab = "mission.md", options = {}) =>
        setOpen({ missionId, tab, diff: Boolean(options.diff) }),
    }),
    [],
  );
  const onTab = useCallback((tab: MissionFileName) => setOpen((o) => (o ? { ...o, tab, diff: false } : o)), []);
  const onClose = useCallback(() => setOpen(null), []);
  return (
    <PanelContext.Provider value={api}>
      {children}
      {open && (
        <Suspense fallback={null}>
          <LazyMissionFilesPanel
            missionId={open.missionId}
            tab={open.tab}
            diff={open.diff}
            onTab={onTab}
            onClose={onClose}
          />
        </Suspense>
      )}
    </PanelContext.Provider>
  );
}

export const useMissionPanel = () => useContext(PanelContext);
