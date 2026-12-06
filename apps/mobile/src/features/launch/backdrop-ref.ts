import { makeImageFromView, type SkImage } from "@shopify/react-native-skia";
import type { ComponentRef, RefObject } from "react";
import { Platform, type View } from "react-native";

export type BackdropViewRef = RefObject<ComponentRef<typeof View> | null>;

let rootBackdropRef: BackdropViewRef | null = null;

/** Registers the root mounted app container ref for one-shot launch and workspace-switch backdrop captures. */
export function setAppBackdropRef(ref: BackdropViewRef | null): void {
  rootBackdropRef = ref;
}

/** Returns the active root mounted app container ref, if available. */
export function getAppBackdropRef(): BackdropViewRef | null {
  return rootBackdropRef;
}

/**
 * Captures a one-shot SkImage of `viewRef` with an upper time bound so slow UI/Metal readiness never delays launch,
 * disposing late captures if the caller already timed out.
 */
export async function captureBackdropOnce(
  viewRef: BackdropViewRef | null | undefined,
  timeoutMs = 350,
): Promise<SkImage | null> {
  if (Platform.OS === "web" || !viewRef?.current) return null;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const capturePromise = makeImageFromView(viewRef as Parameters<typeof makeImageFromView>[0])
      .then((img) => {
        if (settled && img) {
          try {
            img.dispose();
          } catch {}
          return null;
        }
        return img;
      })
      .catch(() => null);
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        settled = true;
        resolve(null);
      }, timeoutMs);
    });
    const result = await Promise.race<SkImage | null>([capturePromise, timeoutPromise]);
    settled = true;
    return result;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
