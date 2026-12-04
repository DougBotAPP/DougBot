import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installLauncher, type LauncherEnv, type LauncherInput, OWNERSHIP_KEY, ownershipMarker } from "./launchers";
import { buildLocalAppLink } from "./link";
import { desktopFileSlug, sanitizeLauncherName } from "./names";

/**
 * Desktop shortcut ("Adicionar à Área de Trabalho") management with strict ownership checks so unrelated user
 * Desktop files are never overwritten or deleted.
 * Adapted from OpenMausBot (`electron/app-install/desktop.mjs`, Copyright 2026 Milind Soni and OpenMausBot
 * contributors, Apache-2.0).
 */

export interface DesktopShortcutEnv extends LauncherEnv {
  desktopDir: string;
}

export function defaultDesktopDir(homeDir: string): string {
  return join(homeDir, "Desktop");
}

export function desktopShortcutPathFor(env: DesktopShortcutEnv, input: LauncherInput): string {
  const displayName = sanitizeLauncherName(input.name);
  switch (env.platform) {
    case "darwin":
      return join(env.desktopDir, `${displayName}.app`);
    case "win32":
      return join(env.desktopDir, `${displayName}.url`);
    default:
      return join(env.desktopDir, `${desktopFileSlug(input.orgId, input.appId)}.desktop`);
  }
}

export function desktopOwnedBy(env: DesktopShortcutEnv, shortcutPath: string, orgId: string, appId: string): boolean {
  const marker = ownershipMarker(orgId, appId);
  try {
    if (env.platform === "darwin") {
      if (!lstatSync(shortcutPath).isSymbolicLink()) return false;
      const plist = readFileSync(join(shortcutPath, "Contents", "Info.plist"), "utf8");
      return plist.includes(marker);
    }
    if (!existsSync(shortcutPath)) return false;
    const text = readFileSync(shortcutPath, "utf8");
    return text.includes(`${OWNERSHIP_KEY}=${marker}`);
  } catch {
    return false;
  }
}

export function addDesktopShortcut(
  env: DesktopShortcutEnv,
  input: LauncherInput,
  launcher?: { launcherPath: string; iconPath: string; displayName: string },
): string {
  const installed = launcher ?? installLauncher(env, input);
  mkdirSync(dirname(desktopShortcutPathFor(env, input)), { recursive: true });
  mkdirSync(env.desktopDir, { recursive: true });
  const targetPath = desktopShortcutPathFor(env, input);
  const marker = ownershipMarker(input.orgId, input.appId);
  const deepLink = buildLocalAppLink({ orgId: input.orgId, appId: input.appId, window: true });

  if (
    existsSync(targetPath) ||
    (env.platform === "darwin" &&
      (() => {
        try {
          lstatSync(targetPath);
          return true;
        } catch {
          return false;
        }
      })())
  ) {
    if (!desktopOwnedBy(env, targetPath, input.orgId, input.appId)) {
      throw new Error("A file with that name already exists on the Desktop");
    }
    rmSync(targetPath, { recursive: true, force: true });
  }

  if (env.platform === "darwin") {
    symlinkSync(installed.launcherPath, targetPath);
  } else if (env.platform === "win32") {
    writeFileSync(targetPath, `[InternetShortcut]\r\nURL=${deepLink}\r\n; ${OWNERSHIP_KEY}=${marker}\r\n`);
  } else {
    const escapedName = installed.displayName.replaceAll("\n", " ");
    writeFileSync(
      targetPath,
      [
        "[Desktop Entry]",
        "Type=Application",
        `Name=${escapedName}`,
        `Exec=xdg-open ${deepLink}`,
        `Icon=${installed.iconPath}`,
        "Terminal=false",
        `${OWNERSHIP_KEY}=${marker}`,
        "",
      ].join("\n"),
    );
    chmodSync(targetPath, 0o755);
  }
  return targetPath;
}

export function removeDesktopShortcut(
  env: DesktopShortcutEnv,
  shortcutPath: string | null,
  orgId: string,
  appId: string,
): boolean {
  if (!shortcutPath) return false;
  if (!desktopOwnedBy(env, shortcutPath, orgId, appId)) return false;
  rmSync(shortcutPath, { recursive: true, force: true });
  return true;
}
