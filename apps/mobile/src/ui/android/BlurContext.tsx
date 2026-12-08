import { BlurTargetView } from "expo-blur";
import {
  type ComponentRef,
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { Platform, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { androidGpuBlurSupported } from "./glass-android";

/** What an Android `BlurView` blurs: a `BlurTargetView` beside it, never one it sits inside (that draws itself). */
export type BlurTargetRef = RefObject<ComponentRef<typeof View> | null>;

/**
 * The `BlurTargetView` the glass here may blur. Null inside the target itself (a glass in the content would blur its
 * own parent) and across a `<Modal>`, which is another window the target can't be read from: there `Glass` stays a
 * frosted surface.
 */
export const AndroidBlurTargetContext = createContext<BlurTargetRef | null>(null);

export const AndroidBlurTargetProvider = AndroidBlurTargetContext.Provider;

export function useAndroidBlurTarget(): BlurTargetRef | null {
  return useContext(AndroidBlurTargetContext);
}

/*
 * The focused tab's target, for chrome drawn outside the tab (the bottom bar): one value and its listeners, so a tab
 * that registers doesn't re-render itself or the others, and only the bar that reads it follows.
 */
let activeTarget: BlurTargetRef | null = null;
const listeners = new Set<() => void>();

function setActiveTarget(next: BlurTargetRef | null) {
  if (activeTarget === next) return;
  activeTarget = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const readActive = () => activeTarget;
const readNone = () => null;

/** The focused tab's target (null before any registers, or off Android). */
export function useActiveTabBlurTarget(): BlurTargetRef | null {
  return useSyncExternalStore(subscribe, readActive, readNone);
}

/**
 * A tab gives its `BlurTargetView` to the chrome outside it while it is focused, and takes it back when it leaves
 * (only if it is still its own: the next tab may have registered first).
 */
export function useRegisterActiveTabBlurTarget(ref: BlurTargetRef | null, active: boolean) {
  useEffect(() => {
    if (!ref || !active) return;
    setActiveTarget(ref);
    return () => {
      if (activeTarget === ref) setActiveTarget(null);
    };
  }, [ref, active]);
}

/** Chrome drawn beside the tabs (the bottom tab bar): its glass blurs the focused tab's content. */
export function ActiveTabBlurHost({ children }: { children?: ReactNode }) {
  const target = useActiveTabBlurTarget();
  return <AndroidBlurTargetProvider value={target}>{children}</AndroidBlurTargetProvider>;
}

/**
 * Content and the glass over it, as siblings: the content inside a `BlurTargetView`, the overlay after it, reading it.
 * Where there is no GPU blur (iOS, the web, Android before 12, `enabled` off) the two are plain children of one view.
 */
export function AndroidBlurScope({
  enabled = true,
  style,
  overlay,
  children,
}: {
  enabled?: boolean;
  style?: StyleProp<ViewStyle>;
  overlay?: ReactNode;
  children?: ReactNode;
}) {
  const targetRef = useRef<ComponentRef<typeof View> | null>(null);
  if (Platform.OS === "android" && enabled && androidGpuBlurSupported(Platform.OS, Platform.Version))
    return (
      <View style={style}>
        <BlurTargetView ref={targetRef} style={styles.fill}>
          <AndroidBlurTargetProvider value={null}>{children}</AndroidBlurTargetProvider>
        </BlurTargetView>
        <AndroidBlurTargetProvider value={targetRef}>{overlay}</AndroidBlurTargetProvider>
      </View>
    );
  return (
    <View style={style}>
      {children}
      {overlay}
    </View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
