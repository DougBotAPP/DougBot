import type { ApiClient } from "@dougbot/client";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { placeAccounts, placeKey, signedInServers } from "@/lib/server";
import { dismissPresented } from "./stale-logic";

export { countsDropped } from "./stale-logic";

const tray = {
  placeKey,
  placeAccounts,
  signedInServers,
  shown: Notifications.getPresentedNotificationsAsync,
  dismiss: Notifications.dismissNotificationAsync,
};

export async function clearPresentedPushes(ids: readonly string[]) {
  if (Platform.OS !== "web") await dismissPresented(tray, { ids });
}

export async function sweepStalePushes(api: Pick<ApiClient, "push">) {
  if (Platform.OS !== "web") await dismissPresented(tray, { lookup: (ids) => api.push.stale(ids) });
}
