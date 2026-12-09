import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface EdgeSwipeNative {
  keepRightEdge(top: number, height: number, width: number): void;
}

// Android only (modules/edge-swipe); missing from a build made before it, where the edge stays the system's back.
const native = Platform.OS === "android" ? requireOptionalNativeModule<EdgeSwipeNative>("EdgeSwipe") : null;

/**
 * Keeps a strip of the right edge from Android's back gesture (in dp from the window's top), so the agent picker's
 * pull opens it (docs/adr/doug-0163-edge-agent-picker.md). A height of 0 gives the edge back.
 */
export function keepRightEdge(top: number, height: number, width: number): void {
  try {
    native?.keepRightEdge(top, height, width);
  } catch {
    // An activity gone between frames: nothing to keep.
  }
}
