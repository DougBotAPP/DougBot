import { PressScale } from "./PressScale";
import type { SystemMenuProps } from "./system-menu";

/**
 * Android and the board keep the app's own menu (`FloatingMenu`, opened by `fallback`): SwiftUI's menu is iOS's alone,
 * and the native module isn't built for Android (`expo.autolinking.android.exclude`).
 */
export function SystemMenu({ children, style, fallback, label }: SystemMenuProps) {
  return (
    <PressScale
      to={0.9}
      onPress={fallback}
      disabled={!fallback}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
      {...(style ? { style } : {})}
    >
      {children}
    </PressScale>
  );
}
