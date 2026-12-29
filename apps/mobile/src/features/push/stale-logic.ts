import { stalePushBatches } from "@dougbot/client/lib/notifications";
import { readPushData } from "../../lib/push-payload";
import { type PlaceAccount, pushPlace } from "../../lib/server-choice";

export { countsDropped, STALE_PUSH_BATCH, stalePushBatches } from "@dougbot/client/lib/notifications";

/** Both a direct removal and a sweep must leave other accounts' delivered pushes alone. */
export function presentedHere(
  shown: readonly { request: { identifier: string; content: { data?: unknown } } }[],
  current: string,
  signedIn: readonly string[],
  accounts: Readonly<Record<string, PlaceAccount>>,
) {
  return shown.flatMap(({ request }) => {
    const { notificationId, server, user } = readPushData(request.content.data);
    if (!notificationId || (user && accounts[current] && accounts[current].id !== user)) return [];
    return pushPlace(server, current, signedIn, { user, accounts }).kind === "here"
      ? [{ identifier: request.identifier, notificationId }]
      : [];
  });
}

/** Presented notification identifiers whose `notificationId` is in `staleIds`. */
export function matchingPresentedIds(
  presented: readonly { identifier: string; notificationId?: string }[],
  staleIds: ReadonlySet<string>,
): string[] {
  return presented
    .filter((item) => item.notificationId !== undefined && staleIds.has(item.notificationId))
    .map((item) => item.identifier);
}

interface Tray {
  placeKey(): string;
  placeAccounts(): Readonly<Record<string, PlaceAccount>>;
  signedInServers(): readonly string[];
  shown(): Promise<Parameters<typeof presentedHere>[0]>;
  dismiss(id: string): Promise<void>;
}

/** A live change names the stale IDs directly. A foreground sweep asks the server about the same set of pushes. */
export async function dismissPresented(
  tray: Tray,
  source: { ids: readonly string[] } | { lookup: (ids: string[]) => Promise<string[]> },
) {
  if ("ids" in source && !source.ids.length) return;
  try {
    const current = tray.placeKey();
    const user = tray.placeAccounts()[current]?.id;
    const changed = () => tray.placeKey() !== current || tray.placeAccounts()[current]?.id !== user;
    const shown = await tray.shown();
    if (changed()) return;
    const here = presentedHere(shown, current, tray.signedInServers(), tray.placeAccounts());
    const stale = new Set("ids" in source ? source.ids : []);
    if ("lookup" in source) {
      for (const batch of stalePushBatches(here.map((h) => h.notificationId))) {
        for (const id of await source.lookup(batch)) stale.add(id);
        if (changed()) return;
      }
    }
    const targets = matchingPresentedIds(here, stale);
    await Promise.all(targets.map((id) => tray.dismiss(id).catch(() => {})));
  } catch {
    // Quiet: the next foreground sweep tries again.
  }
}
