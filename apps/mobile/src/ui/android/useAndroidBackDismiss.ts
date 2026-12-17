import { useIsFocused } from "expo-router";
import { useEffect, useRef } from "react";
import { BackHandler, Platform } from "react-native";
import { hintBack } from "../hints";
import { androidBackStep } from "./back-dismiss";

/**
 * Intercepts Android's hardware/system Back button while this screen is focused (e.g. `transparentModal` or
 * `fullScreenModal` media viewers where edge swipe-back is disabled), closing open hints first and otherwise running
 * `onBack` so Back returns to the previous screen instead of leaving the app.
 */
export function useAndroidBackDismiss(onBack: () => void, enabled = true): void {
  const focused = useIsFocused();
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (Platform.OS !== "android" || !focused || !enabled) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () =>
      androidBackStep({ focused: true, closeHint: hintBack, onBack: () => onBackRef.current() }),
    );
    return () => sub.remove();
  }, [focused, enabled]);
}
