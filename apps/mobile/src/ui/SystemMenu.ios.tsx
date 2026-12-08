import { MenuView } from "@expo/ui/community/menu";
import { MENU_GONE_MS, menuActions, pickedItem, type SystemMenuProps } from "./system-menu";
import { useTheme } from "./theme";

/**
 * The system's own menu opened from `children` (docs/adr/doug-0070-native-chrome.md, addendum 2026-12-07): UIMenu,
 * Liquid Glass on iOS 26. Each press runs once the menu is gone.
 */
export function SystemMenu({ groups, children, style }: SystemMenuProps) {
  const { scheme } = useTheme();
  return (
    <MenuView
      actions={menuActions(groups, true)}
      colorScheme={scheme}
      {...(style ? { style } : {})}
      onPressAction={({ nativeEvent }) => {
        const it = pickedItem(groups, nativeEvent.event);
        if (!it || it.disabled) return;
        setTimeout(it.onPress, MENU_GONE_MS);
      }}
    >
      {children}
    </MenuView>
  );
}
