import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { goodId } from "../ids";
import { appDataDir, homeDir } from "../paths";
import { addDesktopShortcut, type DesktopShortcutEnv, defaultDesktopDir, removeDesktopShortcut } from "./desktop";
import { installLauncher, uninstallLauncher } from "./launchers";
import { LOCAL_APP_ID } from "./link";

/**
 * Atomic registry and lifecycle manager for OS-installed Mini-Apps and Desktop shortcuts.
 * Adapted from OpenMausBot (`electron/app-install/installer.mjs`, Copyright 2026 Milind Soni and OpenMausBot
 * contributors, Apache-2.0).
 */

export interface InstalledLocalAppRecord {
  orgId: string;
  appId: string;
  name: string;
  launcherPath: string;
  iconPath: string | null;
  desktopPath: string | null;
  bundleId: string;
  installedAt: string;
  updatedAt: string;
}

export interface InstallerEnv extends DesktopShortcutEnv {}

export function defaultInstallerEnv(): InstallerEnv {
  const home = homeDir();
  return {
    platform: process.platform,
    homeDir: home,
    dataDir: appDataDir(),
    desktopDir: defaultDesktopDir(home),
    env: process.env,
  };
}

function registryPath(env: InstallerEnv): string {
  return join(env.dataDir, "local-apps-installed.json");
}

function readRegistry(env: InstallerEnv): InstalledLocalAppRecord[] {
  const file = registryPath(env);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((r): r is InstalledLocalAppRecord =>
      Boolean(r && typeof r === "object" && typeof (r as InstalledLocalAppRecord).appId === "string"),
    );
  } catch {
    return [];
  }
}

function writeRegistry(env: InstallerEnv, rows: InstalledLocalAppRecord[]): void {
  const file = registryPath(env);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows, null, 2));
  renameSync(tmp, file);
}

function validateIds(orgId: string, appId: string) {
  if (!goodId(orgId)) throw new Error("bad organization id");
  if (!LOCAL_APP_ID.test(appId)) throw new Error("bad app id");
}

export function listInstalledApps(
  orgId?: string,
  env: InstallerEnv = defaultInstallerEnv(),
): InstalledLocalAppRecord[] {
  const all = readRegistry(env);
  return orgId ? all.filter((r) => r.orgId === orgId) : all;
}

function installAppRecord(
  input: { orgId: string; appId: string; name: string },
  env: InstallerEnv,
  ensureDesktopShortcut: boolean,
): InstalledLocalAppRecord {
  validateIds(input.orgId, input.appId);
  const rows = readRegistry(env);
  const idx = rows.findIndex((r) => r.orgId === input.orgId && r.appId === input.appId);
  const existing = idx >= 0 ? rows[idx] : undefined;

  if (existing && existing.name !== input.name) {
    uninstallLauncher(env, existing.launcherPath, null, input.orgId, input.appId);
  }

  const installed = installLauncher(env, input);
  let desktopPath = existing?.desktopPath ?? null;
  if (desktopPath && existing && existing.name !== input.name) {
    removeDesktopShortcut(env, desktopPath, input.orgId, input.appId);
    desktopPath = addDesktopShortcut(env, input, installed);
  } else if (ensureDesktopShortcut) {
    desktopPath = addDesktopShortcut(env, input, installed);
  }

  const now = new Date().toISOString();
  const next: InstalledLocalAppRecord = {
    orgId: input.orgId,
    appId: input.appId,
    name: installed.displayName,
    launcherPath: installed.launcherPath,
    iconPath: installed.iconPath,
    desktopPath,
    bundleId: installed.bundleId,
    installedAt: existing?.installedAt ?? now,
    updatedAt: now,
  };
  if (idx >= 0) rows[idx] = next;
  else rows.push(next);
  writeRegistry(env, rows);
  return next;
}

export function installLocalApp(
  input: { orgId: string; appId: string; name: string },
  env: InstallerEnv = defaultInstallerEnv(),
): InstalledLocalAppRecord {
  return installAppRecord(input, env, false);
}

export function addLocalAppToDesktop(
  input: { orgId: string; appId: string; name: string },
  env: InstallerEnv = defaultInstallerEnv(),
): InstalledLocalAppRecord {
  return installAppRecord(input, env, true);
}

export function removeLocalAppFromDesktop(
  orgId: string,
  appId: string,
  env: InstallerEnv = defaultInstallerEnv(),
): InstalledLocalAppRecord | null {
  validateIds(orgId, appId);
  const rows = readRegistry(env);
  const idx = rows.findIndex((r) => r.orgId === orgId && r.appId === appId);
  const existing = idx >= 0 ? rows[idx] : undefined;
  if (!existing) return null;
  if (existing.desktopPath) {
    removeDesktopShortcut(env, existing.desktopPath, orgId, appId);
  }
  const updated: InstalledLocalAppRecord = {
    ...existing,
    desktopPath: null,
    updatedAt: new Date().toISOString(),
  };
  rows[idx] = updated;
  writeRegistry(env, rows);
  return updated;
}

export function uninstallLocalApp(
  orgId: string,
  appId: string,
  env: InstallerEnv = defaultInstallerEnv(),
): { removed: boolean } {
  validateIds(orgId, appId);
  const rows = readRegistry(env);
  const idx = rows.findIndex((r) => r.orgId === orgId && r.appId === appId);
  const existing = idx >= 0 ? rows[idx] : undefined;
  if (!existing) return { removed: false };
  if (existing.desktopPath) {
    removeDesktopShortcut(env, existing.desktopPath, orgId, appId);
  }
  uninstallLauncher(env, existing.launcherPath, existing.iconPath, orgId, appId);
  rows.splice(idx, 1);
  writeRegistry(env, rows);
  return { removed: true };
}

export function cleanupInstalledLocalApps(
  orgId: string,
  keepAppIds: readonly string[],
  env: InstallerEnv = defaultInstallerEnv(),
): number {
  if (!goodId(orgId)) throw new Error("bad organization id");
  const keep = new Set(keepAppIds);
  const rows = readRegistry(env);
  const kept: InstalledLocalAppRecord[] = [];
  let removed = 0;
  for (const item of rows) {
    if (item.orgId === orgId && !keep.has(item.appId)) {
      if (!LOCAL_APP_ID.test(item.appId)) throw new Error("bad app id");
      if (item.desktopPath) {
        removeDesktopShortcut(env, item.desktopPath, orgId, item.appId);
      }
      uninstallLauncher(env, item.launcherPath, item.iconPath, orgId, item.appId);
      removed += 1;
    } else {
      kept.push(item);
    }
  }
  if (removed > 0) writeRegistry(env, kept);
  return removed;
}
