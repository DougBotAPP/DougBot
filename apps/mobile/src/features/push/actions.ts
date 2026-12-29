import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { Platform } from "react-native";
import { createApi } from "@/lib/api";
import { readPushData } from "@/lib/push-payload";
import { placeAccounts, placeKey, signedInServers } from "@/lib/server";
import { pushPlace } from "@/lib/server-choice";
import {
  BLOCK_ACTION_PREFIX,
  blockPressOf,
  categoryActions,
  isBlockCategory,
  type PushAction,
  pressClientId,
  readPushActions,
  sameButtons,
} from "./block-actions";

/**
 * A live block's buttons on the lock screen (docs/adr/doug-0021-lock-screen.md), the phone's side: a press runs on the
 * server with this phone's session, without opening the app where the system lets it (an iPhone asks to be unlocked
 * first); a failed one leaves the notification where it was. Android registers a push's buttons in a background task
 * (the iPhone's notification service extension does it there).
 */

const PUSH_TASK = "doug.push.buttons";

/** Upper bound for remembered lock-screen presses so long sessions never leak unboundedly. */
export const MAX_PRESSED_CACHE = 256;

/** Upper bound for in-memory notification category signatures so repeated pushes skip native IPC round-trips. */
export const MAX_CATEGORY_CACHE = 128;

/** Presses already sent, by notification and button: one handed over twice runs once. */
const pressed = new Set<string>();

/** Registered block notification category signatures, by category id. */
const registeredCategories = new Map<string, string>();

function rememberPressed(key: string) {
  pressed.add(key);
  while (pressed.size > MAX_PRESSED_CACHE) {
    const oldest = pressed.values().next();
    if (oldest.done) break;
    pressed.delete(oldest.value);
  }
}

function actionsSignature(actions: readonly PushAction[]): string {
  let out = "";
  let first = true;
  for (const a of actions) {
    if (!first) out += "\u0001";
    first = false;
    out += `${a.id}\u0000${a.title}\u0000${a.background === true ? "1" : "0"}`;
  }
  return out;
}

function rememberCategory(category: string, signature: string) {
  if (registeredCategories.has(category)) registeredCategories.delete(category);
  registeredCategories.set(category, signature);
  while (registeredCategories.size > MAX_CATEGORY_CACHE) {
    const oldest = registeredCategories.keys().next();
    if (oldest.done) break;
    registeredCategories.delete(oldest.value);
  }
}

/** Clears in-memory press deduplication and category caches (for tests or sign-out resets). */
export function clearPushActionCaches() {
  pressed.clear();
  registeredCategories.clear();
}

/** Whether this response is a press of a block's button (it never opens a screen). */
export const isBlockPress = (actionId: string) => actionId.startsWith(BLOCK_ACTION_PREFIX);

/** Runs a block button pressed on a notification; true when it was one (sent, or sent before). */
export async function runBlockPress(response: Notifications.NotificationResponse): Promise<boolean> {
  const request = response.notification.request;
  const data = readPushData(request.content.data);
  const press = blockPressOf(data, response.actionIdentifier);
  if (!press) return false;
  const notificationId = data.notificationId ?? request.identifier;
  const once = `${notificationId}|${response.actionIdentifier}`;
  if (pressed.has(once)) return true;
  rememberPressed(once);
  const place = pushPlace(data.server, placeKey(), signedInServers(), { user: data.user, accounts: placeAccounts() });
  if (place.kind === "gone") return true;
  const api = createApi(place.kind === "here" ? placeKey() : place.server);
  try {
    await api.artifacts.pressBlock(press.orgId, press.blockId, {
      version: press.version,
      key: press.key,
      clientId: pressClientId(notificationId, press.key),
    });
    await Notifications.dismissNotificationAsync(request.identifier).catch(() => {});
  } catch {
    // Not sent (offline, signed out, the block changed): the notification stays, to open or press again.
    pressed.delete(once);
  }
  return true;
}

/** Registers a push's buttons as its category; true when they weren't there yet. */
export async function ensureButtons(category: string, actions: readonly PushAction[]): Promise<boolean> {
  if (!isBlockCategory(category) || actions.length === 0) return false;
  const signature = actionsSignature(actions);
  if (registeredCategories.get(category) === signature) return false;
  const known = await Notifications.getNotificationCategoriesAsync().catch(() => []);
  const same = known.find((c) => c.identifier === category);
  if (same && sameButtons(same.actions, actions)) {
    rememberCategory(category, signature);
    return false;
  }
  let registered = true;
  await Notifications.setNotificationCategoryAsync(category, categoryActions(actions)).catch(() => {
    registered = false;
    return null;
  });
  if (registered) rememberCategory(category, signature);
  return true;
}

/**
 * Android: a push came with buttons not registered yet. Registered now; the notification the system already showed
 * without them is shown again with them (only when it is found, so it never shows twice).
 */
async function showWithButtons(raw: Record<string, unknown>) {
  const category = raw.categoryId;
  const actions = readPushActions(raw.actions);
  if (!isBlockCategory(category) || !(await ensureButtons(category, actions))) return;
  let body: Record<string, unknown> = {};
  try {
    body = typeof raw.body === "string" ? (JSON.parse(raw.body) as Record<string, unknown>) : {};
  } catch {
    return;
  }
  const id = body.notificationId;
  if (typeof id !== "string") return;
  const shown = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  const old = shown.find((n) => readPushData(n.request.content.data).notificationId === id);
  if (!old) return;
  await Notifications.dismissNotificationAsync(old.request.identifier).catch(() => {});
  await Notifications.scheduleNotificationAsync({
    content: {
      title: old.request.content.title ?? (typeof raw.title === "string" ? raw.title : ""),
      body: old.request.content.body ?? (typeof raw.message === "string" ? raw.message : ""),
      data: body,
      categoryIdentifier: category,
      sound: "default",
    },
    trigger: { channelId: "default" },
  }).catch(() => {});
}

TaskManager.defineTask<Notifications.NotificationTaskPayload>(PUSH_TASK, async ({ data }) => {
  if (!data) return Notifications.BackgroundNotificationTaskResult.NoData;
  if ("actionIdentifier" in data) {
    await runBlockPress(data);
    return Notifications.BackgroundNotificationTaskResult.NewData;
  }
  if (Platform.OS === "android" && data.data && typeof data.data === "object") await showWithButtons(data.data);
  return Notifications.BackgroundNotificationTaskResult.NoData;
});

let started = false;

/**
 * At launch, before any screen: Android's background task, and presses handed to the app while it runs or as it
 * starts in the background for one (an iPhone's press that doesn't open the app).
 */
export function startPushButtons() {
  if (started || Platform.OS === "web") return;
  started = true;
  if (Platform.OS === "android") void Notifications.registerTaskAsync(PUSH_TASK).catch(() => {});
  Notifications.addNotificationResponseReceivedListener((response) => {
    if (isBlockPress(response.actionIdentifier)) void runBlockPress(response);
  });
  try {
    const last = Notifications.getLastNotificationResponse();
    if (last && isBlockPress(last.actionIdentifier)) void runBlockPress(last);
  } catch {
    // None.
  }
}
