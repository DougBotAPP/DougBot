import type { SidebarLayout } from "@dougbot/client";
import { usePatchSidebarLayout, useSidebarView } from "@dougbot/client/core-queries";
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { currentWidth, widthLimits } from "@/lib/sidebar-width";

export const DEFAULT_LAYOUT = {
  rail: null,
  railLook: "icons",
  railSide: "right",
  chatSide: "left",
  avatarSize: "medium",
  chatWidth: widthLimits("lab", 1280).def,
} satisfies SidebarLayout;

export function useLayoutEditor(orgId: string) {
  const view = useSidebarView(orgId);
  const [session, setSession] = useState<{ orgId: string; draft: SidebarLayout } | null>(null);
  // Discard only the editor's draft on a workspace switch, keeping the sidebar and work area mounted.
  if (session && session.orgId !== orgId) setSession(null);
  const draft = session?.orgId === orgId ? session.draft : null;
  const write = usePatchSidebarLayout(orgId);
  const layout = draft ?? view;

  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const viewRef = useRef(view);
  viewRef.current = view;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const writeRef = useRef(write);
  writeRef.current = write;

  const change = useCallback((patch: SidebarLayout) => {
    const currentOrgId = orgIdRef.current;
    if (!writeRef.current.isPending) {
      setSession((now) =>
        now?.orgId === currentOrgId ? { orgId: currentOrgId, draft: { ...now.draft, ...patch } } : now,
      );
    }
  }, []);

  const close = useCallback(() => {
    setSession(null);
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>("[data-rail-more]")?.focus({ preventScroll: true }),
    );
  }, []);

  const begin = useCallback(() => {
    const currentView = viewRef.current;
    writeRef.current.reset();
    setSession({
      orgId: orgIdRef.current,
      draft: {
        rail: currentView.rail ?? null,
        railSide: currentView.railSide ?? "right",
        railLook: currentView.railLook ?? "icons",
        chatSide: currentView.chatSide ?? "left",
        chatWidth: currentView.chatWidth ?? currentWidth("lab"),
        avatarSize: currentView.avatarSize ?? "medium",
      },
    });
  }, []);

  const resize = useCallback(
    (chatWidth: number) => {
      if (draftRef.current) change({ chatWidth });
      else writeRef.current.mutate({ layout: { chatWidth }, resize: true });
    },
    [change],
  );

  const save = useCallback(() => {
    const currentDraft = draftRef.current;
    if (currentDraft && !writeRef.current.isPending) {
      writeRef.current.mutate({ layout: currentDraft }, { onSuccess: close });
    }
  }, [close]);

  const editing = draft !== null;
  const saving = write.isPending && editing;
  const failed = write.isError;

  return useMemo(
    () => ({
      layout,
      editing,
      saving,
      failed,
      begin,
      change,
      resize,
      save,
      close,
    }),
    [layout, editing, saving, failed, begin, change, resize, save, close],
  );
}

export const LayoutContext = createContext<ReturnType<typeof useLayoutEditor> | null>(null);
export const useCustomLayout = () => useContext(LayoutContext);
