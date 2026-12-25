import * as ScreenOrientation from "expo-screen-orientation";
import { DUO, PAD } from "@/ui/device";

const { OrientationLock } = ScreenOrientation;

/**
 * How the app stands at rest: a phone upright, an iPad and an iPhone Duo however they are held
 * (docs/adr/doug-0237-big-screens.md). A Duo is never held upright, closed either: iOS goes on with that lock after the
 * unfolding, and the book would not turn. `ALL` is the iPad's alone: an iPhone has no upside down and refuses it whole.
 */
const REST = PAD ? OrientationLock.ALL : DUO ? OrientationLock.DEFAULT : OrientationLock.PORTRAIT_UP;

const lock = (to: ScreenOrientation.OrientationLock) => {
  ScreenOrientation.lockAsync(to).catch((error) => {
    if (__DEV__) console.warn("orientation lock refused", to, error);
  });
};

export const orientation = {
  rest: () => lock(REST),
  /** Turns with the device. */
  free: () => lock(PAD ? OrientationLock.ALL : OrientationLock.DEFAULT),
  wide: () => lock(OrientationLock.LANDSCAPE),
  tall: () => lock(OrientationLock.PORTRAIT_UP),
};
