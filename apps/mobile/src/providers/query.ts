import { notifyOncePerFrame } from "@dougbot/client";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { focusManager, notifyManager } from "@tanstack/react-query";
import { AppState, type AppStateStatus } from "react-native";

/** One query client for the app; batches notifications per frame and refetches when the app returns to foreground. */
export function createQueryClient() {
  notifyManager.setScheduler(notifyOncePerFrame());
  return new LiveQueryClient({
    defaultOptions: {
      queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: true },
      mutations: { retry: 0 },
    },
  });
}

export interface AppStateLike {
  readonly currentState: AppStateStatus | string | null | undefined;
  addEventListener: (type: "change", listener: (state: AppStateStatus) => void) => { remove: () => void };
}

/**
 * React Query's "window focus" follows real background transitions only: transient iOS `"inactive"` states
 * (Control Center, Face ID, Notification Center, alerts, share sheets) do not unfocus queries or trigger a
 * foreground refetch burst when dismissed. Returns the unsubscribe.
 */
export function bindFocusToAppState(client: LiveQueryClient, appState: AppStateLike = AppState): () => void {
  let inBackground = appState.currentState === "background";
  const onChange = (s: AppStateStatus) => {
    if (s === "background") {
      if (inBackground) return;
      inBackground = true;
    } else if (s === "active") {
      if (!inBackground) return;
      inBackground = false;
    } else {
      return;
    }
    const active = s === "active";
    focusManager.setFocused(active);
    // Ahead of the burst `setFocused` brings a moment later: Android sends few requests at a time to one server.
    if (active) client.refreshOpenChat();
  };
  const sub = appState.addEventListener("change", onChange);
  return () => sub.remove();
}
