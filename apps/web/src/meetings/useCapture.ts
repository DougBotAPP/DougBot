import { useSyncExternalStore } from "react";
import { captureNow, onCapture } from "./capture";

/** The recording this browser has going, if any. */
export const useCapture = () => useSyncExternalStore(onCapture, captureNow, () => null);
