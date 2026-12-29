import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import { NO_WATCH, type WatchStatusInfo } from "./logic";

/**
 * The phone's side of the Apple Watch (modules/watch-bridge). Absent on Android, on the web and in a build made before
 * it: every call then does nothing, and `available()` is false.
 */
interface WatchBridgeModule {
  /** Whether this iPhone can pair with a watch at all. */
  available(): boolean;
  status(): WatchStatusInfo;
  /** The whole state as JSON (`WatchSyncPayload`); false: no watch with the app to send it to. */
  syncContext(json: string): boolean;
  /** An agent's face, a PNG in base64. */
  transferFace(agentId: string, pngBase64: string): Promise<boolean>;
  addListener(event: "onWatchMessage", listener: (message: Record<string, unknown>) => void): EventSubscription;
  addListener(event: "onReachabilityChange", listener: (e: { reachable: boolean }) => void): EventSubscription;
}

const native = Platform.OS === "ios" ? requireOptionalNativeModule<WatchBridgeModule>("WatchBridge") : null;

export const watchBridge = {
  /** Whether this build on this phone carries the watch at all. */
  available(): boolean {
    try {
      return native?.available() === true;
    } catch {
      return false;
    }
  },
  status(): WatchStatusInfo {
    try {
      return native ? { ...NO_WATCH, ...native.status() } : NO_WATCH;
    } catch {
      return NO_WATCH;
    }
  },
  syncContext(json: string): boolean {
    try {
      return native?.syncContext(json) === true;
    } catch {
      return false;
    }
  },
  transferFace(agentId: string, pngBase64: string): Promise<boolean> {
    try {
      return (
        native?.transferFace(agentId, pngBase64).then(
          (ok) => ok === true,
          () => false,
        ) ?? Promise.resolve(false)
      );
    } catch {
      return Promise.resolve(false);
    }
  },
  onMessage: (listener: (message: Record<string, unknown>) => void) =>
    native?.addListener("onWatchMessage", listener) ?? null,
  onReachability: (listener: (e: { reachable: boolean }) => void) =>
    native?.addListener("onReachabilityChange", listener) ?? null,
};
