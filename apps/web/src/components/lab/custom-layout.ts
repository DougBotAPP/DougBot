import type { SidebarLayout } from "@dougbot/client";
import { usePatchSidebarLayout, useSidebarView } from "@dougbot/client/core-queries";
import { createContext, useContext, useState } from "react";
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
  const change = (patch: SidebarLayout) => {
    if (!write.isPending) {
      setSession((now) => (now?.orgId === orgId ? { orgId, draft: { ...now.draft, ...patch } } : now));
    }
  };
  const close = () => {
    setSession(null);
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>("[data-rail-more]")?.focus({ preventScroll: true }),
    );
  };
  return {
    layout,
    editing: draft !== null,
    saving: write.isPending && draft !== null,
    failed: write.isError,
    begin() {
      write.reset();
      setSession({
        orgId,
        draft: {
          rail: view.rail ?? null,
          railSide: view.railSide ?? "right",
          railLook: view.railLook ?? "icons",
          chatSide: view.chatSide ?? "left",
          chatWidth: view.chatWidth ?? currentWidth("lab"),
          avatarSize: view.avatarSize ?? "medium",
        },
      });
    },
    change,
    resize(chatWidth: number) {
      if (draft) change({ chatWidth });
      else write.mutate({ layout: { chatWidth }, resize: true });
    },
    save() {
      if (draft && !write.isPending) write.mutate({ layout: draft }, { onSuccess: close });
    },
    close,
  };
}

export const LayoutContext = createContext<ReturnType<typeof useLayoutEditor> | null>(null);
export const useCustomLayout = () => useContext(LayoutContext);
