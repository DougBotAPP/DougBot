import {
  APP_ICONS,
  type AppIconId,
  DEFAULT_APP_ICON,
  type MadeIcon,
  madeIconId,
  madeIconOf,
  madeIcons,
} from "@dougbot/client/lib/app-icons";

/** An icon the phone can show: one of the ready ones, or one the person made. */
export type PhoneIcon = AppIconId | MadeIcon;

const idOf = (icon: PhoneIcon) => (typeof icon === "string" ? icon : madeIconId(icon));
export const samePhoneIcon = (a: PhoneIcon, b: PhoneIcon) => idOf(a) === idOf(b);

const IOS_PREFIX = "AppIcon-";
const MAX_ANDROID_ALIAS_CACHE = 512;
const androidAliasById = new Map<string, string>();

function formatAndroidAlias(id: string): string {
  const cached = androidAliasById.get(id);
  if (cached !== undefined) return cached;
  let out = "AppIcon";
  let upperNext = true;
  for (let i = 0; i < id.length; i++) {
    const ch = id.charAt(i);
    if (ch === "-") {
      upperNext = true;
      continue;
    }
    out += upperNext ? ch.toUpperCase() : ch;
    upperNext = false;
  }
  if (androidAliasById.size >= MAX_ANDROID_ALIAS_CACHE) {
    const oldest = androidAliasById.keys().next();
    if (!oldest.done) androidAliasById.delete(oldest.value);
  }
  androidAliasById.set(id, out);
  return out;
}

/**
 * Each app icon's name on the phone's side (ADR 0179), as plugins/with-app-icons.js names it: iOS's asset catalog set
 * (the shipped one is the app's own, `null` to UIKit) and Android's launcher alias. Apart from app-icon.ts so a test
 * reads it without React Native.
 */
export function nativeIconName(icon: PhoneIcon, os: string): string | null {
  const id = idOf(icon);
  if (os === "ios") return id === DEFAULT_APP_ICON ? null : `${IOS_PREFIX}${id}`;
  return formatAndroidAlias(id);
}

/** Every icon, the ready ones first: Android's module is given all their names. */
export const phoneIcons = (): PhoneIcon[] => [...APP_ICONS, ...madeIcons()];

let iosReadyByName: Map<string, AppIconId> | null = null;
let androidByAlias: Map<string, PhoneIcon> | null = null;

function getIosReadyMap(): Map<string, AppIconId> {
  if (!iosReadyByName) {
    iosReadyByName = new Map();
    for (const id of APP_ICONS) {
      if (id !== DEFAULT_APP_ICON) iosReadyByName.set(`${IOS_PREFIX}${id}`, id);
    }
  }
  return iosReadyByName;
}

function getAndroidAliasMap(): Map<string, PhoneIcon> {
  if (!androidByAlias) {
    androidByAlias = new Map();
    for (const id of APP_ICONS) androidByAlias.set(formatAndroidAlias(id), id);
    for (const icon of madeIcons()) androidByAlias.set(formatAndroidAlias(madeIconId(icon)), icon);
  }
  return androidByAlias;
}

/** The icon a native name stands for (an unknown name is the shipped one). */
export function iconOfNativeName(name: string | null, os: string): PhoneIcon {
  if (!name) return DEFAULT_APP_ICON;
  if (os === "ios") {
    const ready = getIosReadyMap().get(name);
    if (ready) return ready;
    return (name.startsWith(IOS_PREFIX) ? madeIconOf(name.slice(IOS_PREFIX.length)) : null) ?? DEFAULT_APP_ICON;
  }
  return getAndroidAliasMap().get(name) ?? DEFAULT_APP_ICON;
}
