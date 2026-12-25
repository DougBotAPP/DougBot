import { requireOptionalNativeModule } from "expo";
import { useLayoutEffect } from "react";
import { Platform } from "react-native";

const fold =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{ levelBars?: (level: boolean) => Promise<void> }>("DougFold")
    : null;

/**
 * Lying, an iPhone Duo keeps the clock and a page's buttons along the top (docs/adr/doug-0237-big-screens.md). Left
 * alone, iOS stands them in a column: over the book's right page open, over the list closed. Closed and upright, that
 * column is the phone's own and stays (`ClearSide`).
 */
export function useLevelBars(level: boolean) {
  useLayoutEffect(() => {
    void fold?.levelBars?.(level).catch(() => {});
  }, [level]);
}
