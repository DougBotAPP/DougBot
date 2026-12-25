import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { tabHeaderHeight } from "@/ui/motion/header-polish";
import { usePane } from "@/ui/pane";
import { TAB_ROOT_GAP, tabRootEnd, webTabBarClearance } from "./places";

/**
 * What a tab root draws around its page on this device (docs/adr/doug-0237-big-screens.md). `bare`: no top row, since an
 * iPad's rail, or the left page of an iPhone Duo open, holds the workspace, the bell and the face. `top` and `end`: the
 * room the page keeps for what floats over it.
 */
export function useTabChrome(): { bare: boolean; top: number; end: number } {
  const { form, part } = usePane();
  const safe = useSafeAreaInsets();
  const bare = form === "ipad" || (form === "duo" && part === "page");
  return {
    bare,
    top: bare ? safe.top + 8 : tabHeaderHeight(safe.top),
    end:
      form === "phone"
        ? tabRootEnd(Platform.OS, safe.bottom)
        : (bare ? safe.bottom : webTabBarClearance(safe.bottom)) + TAB_ROOT_GAP,
  };
}
