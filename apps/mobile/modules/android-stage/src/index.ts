import type { ComponentType } from "react";
import { Platform, type ViewProps } from "react-native";

/** Props accepted by the native stage backdrop view on iOS (`StageViewModule.swift`). */
export interface IOSStageViewProps extends ViewProps {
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
 * Resolves the native iOS stage backdrop view backed by a process-wide cached 128x256 CGImage on `CALayer.contents`.
 * Returns null off iOS, under `bun test`, or in builds without the native module (such as Expo Go), allowing `Stage`
 * to fall back cleanly to its existing SVG implementation.
 */
function resolveIOSStageView(): ComponentType<IOSStageViewProps> | null {
  if (Platform.OS !== "ios") return null;
  try {
    const expo = require("expo") as typeof import("expo");
    if (!expo.requireOptionalNativeModule("AndroidStage")) return null;
    return expo.requireNativeView<IOSStageViewProps>("AndroidStage");
  } catch {
    return null;
  }
}

export const IOSStageView = resolveIOSStageView();
