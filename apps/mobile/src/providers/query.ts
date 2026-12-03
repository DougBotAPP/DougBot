import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { focusManager } from "@tanstack/react-query";
import { AppState, type AppStateStatus } from "react-native";

/** One query client for the app; refetches when the app comes back to the foreground. */
export function createQueryClient() {
  return new LiveQueryClient({
    defaultOptions: {
      queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: true },
      mutations: { retry: 0 },
    },
  });
}

/** React Query's "window focus" is the app being active. Returns the unsubscribe. */
export function bindFocusToAppState(client: LiveQueryClient): () => void {
  const onChange = (s: AppStateStatus) => {
    const active = s === "active";
    focusManager.setFocused(active);
    // Ahead of the burst `setFocused` brings a moment later: Android sends few requests at a time to one server.
    if (active) client.refreshOpenChat();
  };
  const sub = AppState.addEventListener("change", onChange);
  return () => sub.remove();
}
