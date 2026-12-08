import type { ComponentType } from "react";
import { Platform, type ViewProps } from "react-native";

/** The props of `AndroidStageView` (modules/android-stage): the stage's base and its two lights from `stageLook`. */
export interface NativeStageViewProps extends ViewProps {
  baseColor: string;
  topLeftColor: string;
  topLeftAlpha: number;
  topLeftRx: number;
  topLeftRy: number;
  bottomRightColor: string;
  bottomRightAlpha: number;
  bottomRightRx: number;
  bottomRightRy: number;
}

/**
 * The stage drawn by Android's canvas, or null where it isn't there: off Android, under `bun test`, and in a build
 * made before the module (then `Stage` falls back to the plain base color). The view is asked for only once the
 * module is known to be linked, so a missing one never throws at render.
 */
function resolve(): ComponentType<NativeStageViewProps> | null {
  if (Platform.OS !== "android") return null;
  try {
    const expo = require("expo") as typeof import("expo");
    if (!expo.requireOptionalNativeModule("AndroidStage")) return null;
    return expo.requireNativeView<NativeStageViewProps>("AndroidStage");
  } catch {
    return null;
  }
}

export const NativeStageView = resolve();
