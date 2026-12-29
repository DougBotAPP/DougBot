import type { ApiClient } from "@dougbot/client";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { readPushData } from "@/lib/push-payload";
import { placeAccounts, placeKey, signedInServers } from "@/lib/server";
import { pushPlace } from "@/lib/server-choice";
import { countsDropped, matchingPresentedIds, stalePushBatches } from "./stale-logic";

export { countsDropped };

/**
 * Dismisses delivered push notifications on this phone whose server notification id is in `ids` (e.g. right after
 * "Marcar tudo como lido" or "Concluir todas"). Quiet on web and on any system error.
 */
export async function clearPresentedPushes(ids: readonly string[]): Promise<void> {
  if (Platform.OS === "web" || ids.length === 0) return;
  try {
    const stale = new Set(ids.filter((id) => id.length > 0));
    if (stale.size === 0) return;
    const shown = await Notifications.getPresentedNotificationsAsync();
    const targets = matchingPresentedIds(
      shown.map((n) => ({
        identifier: n.request.identifier,
        notificationId: readPushData(n.request.content.data).notificationId,
      })),
      stale,
    );
    await Promise.all(targets.map((id) => Notifications.dismissNotificationAsync(id).catch(() => {})));
  } catch {
    // Quiet: the next foreground sweep tries again.
  }
}

/**
 * Asks the server (`POST /api/app/push/stale`, `stalePushNotifications`) which delivered push notifications on this
 * phone for the current account/server are already read, done, snoozed or gone, and dismisses those. Never throws.
 */
export async function sweepStalePushes(api: Pick<ApiClient, "push">): Promise<void> {
  if (Platform.OS === "web") return;
  try {
    const shown = await Notifications.getPresentedNotificationsAsync();
    if (shown.length === 0) return;
    const currentPlace = placeKey();
    const servers = signedInServers();
    const accounts = placeAccounts();
    const here: { identifier: string; notificationId: string }[] = [];
    for (let i = 0; i < shown.length; i++) {
      const n = shown[i];
      if (!n) continue;
      const data = readPushData(n.request.content.data);
      if (!data.notificationId) continue;
      const place = pushPlace(data.server, currentPlace, servers, { user: data.user, accounts });
      if (place.kind === "here") here.push({ identifier: n.request.identifier, notificationId: data.notificationId });
    }
    if (here.length === 0) return;
    const batches = stalePushBatches(here.map((h) => h.notificationId));
    const results = await Promise.all(batches.map((batch) => api.push.stale(batch)));
    const stale = new Set<string>();
    for (const ids of results) {
      for (const id of ids) stale.add(id);
    }
    if (stale.size === 0) return;
    const targets = matchingPresentedIds(here, stale);
    await Promise.all(targets.map((id) => Notifications.dismissNotificationAsync(id).catch(() => {})));
  } catch {
    // Quiet: the next sweep tries again.
  }
}
