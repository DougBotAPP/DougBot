import { MenuView } from "@expo/ui/community/menu";
import { memo, useCallback, useMemo, useRef } from "react";
import { MENU_GONE_MS, menuActions, pickedItem, type SystemMenuProps } from "./system-menu";
import { useTheme } from "./theme";

/**
 * The system's own menu opened from `children` (docs/adr/doug-0070-native-chrome.md, addendum 2026-12-07): UIMenu,
 * Liquid Glass on iOS 26. Each press runs once the menu is gone.
 */
export const SystemMenu = memo(function SystemMenu({ groups, children, style }: SystemMenuProps) {
  const { scheme } = useTheme();
  const actions = useMemo(() => menuActions(groups, true), [groups]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const handlePressAction = useCallback(({ nativeEvent }: { nativeEvent: { event: string } }) => {
    const it = pickedItem(groupsRef.current, nativeEvent.event);
    if (!it || it.disabled) return;
    setTimeout(it.onPress, MENU_GONE_MS);
  }, []);
  return (
    <MenuView actions={actions} colorScheme={scheme} {...(style ? { style } : {})} onPressAction={handlePressAction}>
      {children}
    </MenuView>
  );
});
