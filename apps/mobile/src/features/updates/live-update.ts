import * as Updates from "expo-updates";
import { useEffect } from "react";
import { AppState } from "react-native";
import { subscribeAppActive } from "@/lib/useAppActive";
import { shouldAutoCheck } from "./android-update-logic";

/**
 * Updates over the air (docs/adr/doug-0247-updates-over-the-air.md): expo-updates looks for one as the app opens; this
 * looks again when the app comes back to the front, since a phone keeps an app open for days. What was downloaded is
 * used the next time the app starts, or at once from Você › Sobre: never by itself under someone's hands.
 */

// The one made as the app opened is expo-updates' own.
let checkedAt = Date.now();

async function fetchLiveUpdate(): Promise<void> {
  if (!Updates.isEnabled || !Updates.channel || !shouldAutoCheck(checkedAt, Date.now())) return;
  checkedAt = Date.now();
  try {
    const found = await Updates.checkForUpdateAsync();
    if (found.isAvailable) await Updates.fetchUpdateAsync();
  } catch {
    // Offline, or the update service away: the next return to the app asks again.
  }
}

/** Mounted once, inside Conversas. */
export function useLiveUpdateWatcher(): void {
  useEffect(() => {
    if (!Updates.isEnabled || !Updates.channel) return;
    if (AppState.currentState === "active") void fetchLiveUpdate();
    return subscribeAppActive((active) => {
      if (active) void fetchLiveUpdate();
    });
  }, []);
}

/** Whether a downloaded update waits for the app to start again, and the way to do it now. */
export function useLiveUpdate(): { ready: boolean; restart: () => void } {
  const { isUpdatePending } = Updates.useUpdates();
  return { ready: isUpdatePending, restart: () => void Updates.reloadAsync().catch(() => {}) };
}
