import type { ApiClient } from "@dougbot/client";
import {
  base64UrlToBytes,
  canOfferWebPush,
  deriveWebPushState,
  isNotificationTag,
  PUSH_CLEAR_MESSAGE,
  PUSH_SHOWN_MESSAGE,
  type PushEnvironment,
  readPushEnvironment,
  SHOWN_WAIT_MS,
  SIGN_OUT_WAIT_MS,
  sameKey,
  shownTagsOf,
  staleBatches,
  subscriptionBody,
  type WebPushState,
} from "./web-push";

const SW_URL = "/sw.js";

const permissionNow = (): NotificationPermission =>
  typeof Notification === "undefined" ? "default" : Notification.permission;

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return registration ? registration.pushManager.getSubscription() : null;
}

/** How notifications stand in this browser, given the server's key (`null`: Web Push off on the server). */
export async function readWebPushStateImpl(
  publicKey: string | null,
  env: PushEnvironment = readPushEnvironment(),
): Promise<WebPushState> {
  const offered = canOfferWebPush(env);
  const permission = offered ? permissionNow() : "default";
  const subscribed =
    offered && publicKey !== null && permission === "granted" && Boolean(await currentSubscription().catch(() => null));
  return deriveWebPushState({ offered, publicKey, permission, subscribed });
}

async function forgetSubscription(api: ApiClient, subscription: PushSubscription) {
  const endpoint = subscription.endpoint;
  await subscription.unsubscribe().catch(() => false);
  await api.push.unregister(endpoint).catch(() => {});
}

/**
 * Subscribes with the server's key (anew when the key changed) and tells the server. `undo`: a registration the
 * server refused unsubscribes here too, for a click turning it on (the switch then says what is true). The quiet
 * refresh keeps the subscription instead, so a server restarting, a rate limit or a moment offline never turns
 * someone's notifications off; the next page load sends it again.
 */
async function subscribeAndSend(
  api: ApiClient,
  registration: ServiceWorkerRegistration,
  publicKey: string,
  locale: string,
  undo: boolean,
): Promise<void> {
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameKey(subscription.options.applicationServerKey, publicKey)) {
    await forgetSubscription(api, subscription);
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlToBytes(publicKey),
  });
  const body = subscriptionBody(subscription.toJSON(), locale);
  if (!body) {
    await subscription.unsubscribe().catch(() => false);
    throw new Error("The browser's subscription has no keys");
  }
  try {
    await api.push.register(body);
  } catch (error) {
    if (undo) await subscription.unsubscribe().catch(() => false);
    throw error;
  }
}

/** Completes enabling web push after `Notification.requestPermission()` has been granted in the user gesture. */
export async function finishEnableWebPush(api: ApiClient, publicKey: string, locale: string): Promise<WebPushState> {
  await navigator.serviceWorker.register(SW_URL, { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  await subscribeAndSend(api, registration, publicKey, locale, true);
  return "subscribed";
}

export async function disableWebPushImpl(api: ApiClient): Promise<WebPushState> {
  const subscription = await currentSubscription().catch(() => null);
  if (subscription) await forgetSubscription(api, subscription);
  return "default";
}

export async function refreshWebPushImpl(
  api: ApiClient,
  locale: string,
  env: PushEnvironment = readPushEnvironment(),
): Promise<void> {
  try {
    if (!canOfferWebPush(env) || permissionNow() !== "granted") return;
    const registration = await navigator.serviceWorker.getRegistration("/");
    if (!registration || !(await registration.pushManager.getSubscription())) return;
    const publicKey = await api.push.webKey();
    // Off on the server for now: the subscription stays, for when it is on again.
    if (!publicKey) return;
    await subscribeAndSend(api, registration, publicKey, locale, false);
  } catch {
    // Quiet, and the subscription stays: the next opening tries again.
  }
}

/** Read once per page load: what the browser offers doesn't change while it is open. */
let offeredHere: boolean | undefined;

/** The worker showing this site's notifications, when they are on in this browser (never the desktop app). */
async function pushWorker(): Promise<ServiceWorker | null> {
  offeredHere ??= canOfferWebPush(readPushEnvironment());
  if (!offeredHere || permissionNow() !== "granted") return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return registration?.active ?? null;
}

function askShownTags(worker: ServiceWorker): Promise<string[]> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (tags: string[]) => {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      resolve(tags);
    };
    timer = setTimeout(() => done([]), SHOWN_WAIT_MS);
    channel.port1.onmessage = (event) => done(shownTagsOf(event.data));
    try {
      worker.postMessage({ type: PUSH_SHOWN_MESSAGE }, [channel.port2]);
    } catch {
      done([]);
    }
  });
}

export async function clearShownPushTags(tags: readonly string[]): Promise<void> {
  try {
    (await pushWorker())?.postMessage({ type: PUSH_CLEAR_MESSAGE, tags });
  } catch {
    // Quiet: the next sweep tries again.
  }
}

export async function sweepStalePushesImpl(api: ApiClient): Promise<void> {
  try {
    const worker = await pushWorker();
    if (!worker) return;
    const batches = staleBatches(await askShownTags(worker));
    const stale: string[] = [];
    for (const batch of batches) stale.push(...(await api.push.stale(batch)));
    const tags = [...new Set(stale.filter(isNotificationTag))];
    if (tags.length > 0) worker.postMessage({ type: PUSH_CLEAR_MESSAGE, tags });
  } catch {
    // Quiet: the next sweep tries again.
  }
}

async function clearAllShownPushes(): Promise<void> {
  try {
    const worker = await pushWorker();
    if (!worker) return;
    const tags = await askShownTags(worker);
    if (tags.length > 0) worker.postMessage({ type: PUSH_CLEAR_MESSAGE, tags });
  } catch {
    // Quiet: signing out goes on.
  }
}

export async function forgetWebPushImpl(api: ApiClient): Promise<void> {
  if (!canOfferWebPush(readPushEnvironment())) return;
  await Promise.race([
    Promise.all([clearAllShownPushes(), disableWebPushImpl(api)]).catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, SIGN_OUT_WAIT_MS)),
  ]);
}

export async function unregisterCurrentWebPush(api: ApiClient): Promise<void> {
  const endpoint = (await currentSubscription().catch(() => null))?.endpoint;
  if (endpoint) await api.push.unregister(endpoint).catch(() => {});
}
