import {
  AGENT_GROUP_COLLAPSE_KEY,
  AGENT_GROUPING_KEY,
  formatGroupTitle,
  parseAgentGroupCollapse,
  parseAgentGrouping,
  readStorageKey,
} from "../settings";
import { recordEvent } from "./diagnostics";

/**
 * Manages Chrome tab groups owned by DougBot agents:
 * - Configurable mode: `shared` ("DougBot · N"), `agent` ("DougBot · <Nome>"), or `none`.
 * - Keeps agent groups right after pinned tabs at the start of the tab strip.
 * - Auto-collapses agent groups when the user focuses another tab (unless `collapseMode === "off"`
 *   or a tab in the group is waiting for user approval).
 * - Always expands the group when a handoff / approval needs the user's attention.
 */

const STORAGE_KEY = "dougbotAgentGroups";
const groups = new Set<number>();
const agentGroups = new Map<string, number>();
let sharedGroupId: number | undefined;
let restored: Promise<void> | undefined;
const keepers: ((tabId: number) => boolean)[] = [];

export function keepGroupOpenWhile(check: (tabId: number) => boolean) {
  keepers.push(check);
}

async function isGroupNeeded(groupId: number): Promise<boolean> {
  if (!keepers.length) return false;
  const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
  return tabs.some((tab) => tab.id !== undefined && keepers.some((check) => check(tab.id as number)));
}

async function groupingMode() {
  return parseAgentGrouping(await readStorageKey(AGENT_GROUPING_KEY));
}

async function collapseMode() {
  return parseAgentGroupCollapse(await readStorageKey(AGENT_GROUP_COLLAPSE_KEY));
}

function save() {
  void chrome.storage.local.set({ [STORAGE_KEY]: Array.from(groups) }).catch(() => undefined);
}

function forget(groupId: number) {
  if (sharedGroupId === groupId) sharedGroupId = undefined;
  for (const [k, v] of agentGroups) {
    if (v === groupId) agentGroups.delete(k);
  }
  if (groups.delete(groupId)) save();
}

function restore(): Promise<void> {
  restored ??= chrome.storage.local
    .get(STORAGE_KEY)
    .then((stored) => {
      const list = stored[STORAGE_KEY];
      if (Array.isArray(list)) {
        for (const id of list) if (typeof id === "number") groups.add(id);
      }
    })
    .catch(() => undefined);
  return restored;
}

async function keepFirst(windowId: number) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => [] as chrome.tabs.Tab[]);
  const pinned = tabs.filter((tab) => tab.pinned).length;
  const order: number[] = [];
  for (const tab of tabs) {
    if (tab.groupId !== undefined && groups.has(tab.groupId) && !order.includes(tab.groupId)) {
      order.push(tab.groupId);
    }
  }
  if (!order.length) return;
  const agentTabs = tabs.filter((tab) => tab.groupId !== undefined && groups.has(tab.groupId)).length;
  if (tabs.slice(pinned, pinned + agentTabs).every((tab) => tab.groupId !== undefined && groups.has(tab.groupId))) {
    return;
  }
  let index = pinned;
  for (const groupId of order) {
    await chrome.tabGroups.move(groupId, { index }).catch(() => undefined);
    index += tabs.filter((tab) => tab.groupId === groupId).length;
  }
}

const pendingReorder = new Map<number, ReturnType<typeof setTimeout>>();
function scheduleKeepFirst(windowId: number) {
  const prev = pendingReorder.get(windowId);
  if (prev) clearTimeout(prev);
  pendingReorder.set(
    windowId,
    setTimeout(() => {
      pendingReorder.delete(windowId);
      void restore().then(() => keepFirst(windowId));
    }, 150),
  );
}

async function collapseUnlessActive(groupId: number) {
  if ((await collapseMode()) === "off") return;
  const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
  if (!group) {
    forget(groupId);
    return;
  }
  if (group.collapsed) return;
  const [active] = await chrome.tabs.query({ active: true, windowId: group.windowId }).catch(() => []);
  if (active?.groupId === groupId || (await isGroupNeeded(groupId))) return;
  await chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
}

async function refreshSharedTitle(groupId: number) {
  const tabs = await chrome.tabs.query({ groupId }).catch(() => []);
  if (tabs.length === 0) return;
  const title = formatGroupTitle("shared", null, tabs.length);
  await chrome.tabGroups.update(groupId, { title, color: "purple" }).catch(() => undefined);
}

/**
 * Places `tabId` into the appropriate DougBot tab group according to user settings.
 * Returns the assigned groupId or `TAB_GROUP_ID_NONE` when grouping is `"none"`.
 */
export async function groupAgentTab(
  tabId: number,
  windowId: number,
  agent: { id: string; name: string },
): Promise<number> {
  await restore();
  const mode = await groupingMode();
  if (mode === "none") return chrome.tabGroups.TAB_GROUP_ID_NONE;

  try {
    let targetGroupId: number | undefined;
    if (mode === "shared") {
      if (sharedGroupId !== undefined) {
        const g = await chrome.tabGroups.get(sharedGroupId).catch(() => undefined);
        if (g && g.windowId === windowId) targetGroupId = sharedGroupId;
        else sharedGroupId = undefined;
      }
      const groupId = await chrome.tabs.group({
        tabIds: [tabId],
        ...(targetGroupId !== undefined ? { groupId: targetGroupId } : { createProperties: { windowId } }),
      });
      sharedGroupId = groupId;
      groups.add(groupId);
      save();
      await refreshSharedTitle(groupId);
      await keepFirst(windowId);
      await collapseUnlessActive(groupId);
      return groupId;
    }

    // Per-agent grouping ("agent")
    const known = agentGroups.get(agent.id);
    if (known !== undefined) {
      const g = await chrome.tabGroups.get(known).catch(() => undefined);
      if (g && g.windowId === windowId) targetGroupId = known;
      else agentGroups.delete(agent.id);
    }
    const groupId = await chrome.tabs.group({
      tabIds: [tabId],
      ...(targetGroupId !== undefined ? { groupId: targetGroupId } : { createProperties: { windowId } }),
    });
    agentGroups.set(agent.id, groupId);
    groups.add(groupId);
    save();
    await chrome.tabGroups
      .update(groupId, { title: formatGroupTitle("agent", agent.name, 1), color: "purple" })
      .catch(() => undefined);
    await keepFirst(windowId);
    await collapseUnlessActive(groupId);
    return groupId;
  } catch (error) {
    recordEvent("groups.error", { tabId, error: error instanceof Error ? error.message : String(error) });
    return chrome.tabGroups.TAB_GROUP_ID_NONE;
  }
}

/** Always expands the group holding `tabId` (used on handoff / approval so the user sees it immediately). */
export async function expandTabGroup(tabId: number): Promise<void> {
  await restore();
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab?.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && groups.has(tab.groupId)) {
    await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => undefined);
  }
}

/** Folds the tab's group back up once approval finishes (unless active or auto-collapse is off). */
export async function settleTabGroup(tabId: number): Promise<void> {
  await restore();
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab?.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && groups.has(tab.groupId)) {
    await collapseUnlessActive(tab.groupId);
  }
}

export function installGroupingListeners() {
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    void restore().then(async () => {
      if ((await collapseMode()) === "off") return;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      for (const groupId of groups) {
        if (tab?.groupId === groupId) continue;
        const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
        if (!group) forget(groupId);
        else if (group.windowId === windowId && !group.collapsed && !(await isGroupNeeded(groupId))) {
          await chrome.tabGroups.update(groupId, { collapsed: true }).catch(() => undefined);
        }
      }
    });
  });

  chrome.tabs.onRemoved.addListener(() => {
    if (sharedGroupId !== undefined) void refreshSharedTitle(sharedGroupId);
  });

  chrome.tabGroups.onRemoved.addListener((group) => forget(group.id));

  chrome.tabs.onCreated.addListener((tab) => {
    if (groups.size > 0 && tab.windowId !== undefined) scheduleKeepFirst(tab.windowId);
  });

  chrome.tabs.onAttached.addListener((_tabId, info) => {
    if (groups.size > 0) scheduleKeepFirst(info.newWindowId);
  });

  chrome.runtime.onStartup.addListener(() => {
    groups.clear();
    agentGroups.clear();
    sharedGroupId = undefined;
    void chrome.storage.local.remove(STORAGE_KEY).catch(() => undefined);
  });

  void restore();
}
