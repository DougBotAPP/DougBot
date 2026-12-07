import type { MenuAction } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { FloatingMenuGroup, FloatingMenuItem } from "./FloatingMenu";
import type { HeaderMenuItem, SFSymbolName } from "./headerActions";
import type { IconName } from "./icons.data";

/**
 * Our line icons by the SF Symbol iOS draws in its own menus (docs/adr/doug-0070-native-chrome.md, addendum
 * 2026-12-07). One without a symbol here shows its words alone.
 */
export const MENU_SF: Partial<Record<IconName, SFSymbolName>> = {
  image: "photo.on.rectangle",
  camera: "camera",
  file: "doc",
  sticker: "face.smiling",
  target: "target",
  clock: "clock",
  sparkle: "sparkles",
  grid: "square.grid.2x2",
  chat: "bubble.left",
  plus: "plus",
  info: "info.circle",
  agent: "person.crop.circle",
  search: "magnifyingglass",
  members: "person.2",
  pin: "pin",
  waveform: "waveform",
  handset: "phone",
  copy: "doc.on.doc",
  trash: "trash",
  bell: "bell",
  link: "link",
  share: "square.and.arrow.up",
  check: "checkmark",
};

/**
 * Time for the system's menu to finish leaving before what was picked runs: the photo library, the camera, the files
 * picker or a sheet presented while it still animated out were taken away with it.
 */
export const MENU_GONE_MS = 250;

/** A menu's groups as the system's menu takes them: each group a section without a title, divided by a line. */
export function menuActions(groups: readonly FloatingMenuGroup[], ios: boolean): MenuAction[] {
  const item = (it: FloatingMenuItem): MenuAction => {
    const sf = ios && it.icon ? MENU_SF[it.icon] : undefined;
    return {
      id: it.key,
      title: it.badge ? `${it.label} (${it.badge})` : it.label,
      ...(sf ? { image: sf } : {}),
      ...(it.checked ? { state: "on" as const } : {}),
      attributes: { disabled: Boolean(it.disabled), destructive: Boolean(it.danger) },
    };
  };
  const shown = groups.filter((g) => g.items.length > 0);
  // One group needs no section: its items are the menu.
  if (shown.length === 1) return (shown[0]?.items ?? []).map(item);
  return shown.map((g) => ({ id: `group:${g.key}`, title: "", displayInline: true, subactions: g.items.map(item) }));
}

/**
 * A menu's groups as a native bar button's menu (`HeaderAction.menu`): UIMenu from the bar button on iOS; Android's
 * bar calls the button's own `onPress`, which keeps the app's menu there.
 */
export function headerMenuOf(groups: readonly FloatingMenuGroup[]): HeaderMenuItem[] {
  return groups.flatMap((g) =>
    g.items
      .filter((it) => !it.disabled)
      .map((it) => ({
        label: it.badge ? `${it.label} (${it.badge})` : it.label,
        icon: it.icon ?? "more",
        sf: (it.icon && MENU_SF[it.icon]) || "ellipsis.circle",
        onPress: () => setTimeout(it.onPress, MENU_GONE_MS),
        ...(it.danger ? { destructive: true } : {}),
      })),
  );
}

/** The item a press of the system's menu names. */
export function pickedItem(groups: readonly FloatingMenuGroup[], id: string): FloatingMenuItem | undefined {
  for (const g of groups) for (const it of g.items) if (it.key === id) return it;
  return undefined;
}

/** What `SystemMenu` takes, on every platform. */
export interface SystemMenuProps {
  groups: readonly FloatingMenuGroup[];
  /** The trigger, drawn by us, never pressable itself. */
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Where the system's menu isn't used (Android, the board): what a tap on the trigger does instead. */
  fallback?: () => void;
  /** What a screen reader calls the trigger. */
  label: string;
}
