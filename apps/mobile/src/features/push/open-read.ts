import type { AppNotification } from "@dougbot/client";
import type { PushData } from "../../lib/push-payload";

/**
 * A tapped push reads the notification it said, by its id, as the web does (`useOpenPushed`) and the inbox's "Abrir":
 * opening it is the person's reaction to that notification, which the notice gatekeeper counts, so a push opened on
 * the phone is never one of three ignored (docs/adr/doug-0204-notice-gatekeeper.md §5). A push without a workspace or a
 * notification reads nothing; a failed read changes nothing of where the tap goes.
 */
export function pushToRead(data: PushData): { orgId: string; notificationId: string } | null {
  return data.orgId && data.notificationId ? { orgId: data.orgId, notificationId: data.notificationId } : null;
}

export async function readTappedPush(
  read: (orgId: string, id: string, read: boolean) => Promise<AppNotification>,
  data: PushData,
  cache: (orgId: string, n: AppNotification) => void,
): Promise<void> {
  const target = pushToRead(data);
  if (!target) return;
  try {
    cache(target.orgId, await read(target.orgId, target.notificationId, true));
  } catch {
    // Gone, or the network: the screen it opens says so on its own.
  }
}
