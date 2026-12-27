import { createContext, type ReactNode, useContext } from "react";
import { PixelRatio, useWindowDimensions } from "react-native";
import { APP_TEXT_SCALE, type AppTextSize } from "./type-scale";

/**
 * The person's text size for the whole app (`APP_TEXT_SCALE`): `Text` grows its variant by it, and whatever lines an
 * icon up with a text line (`textLineOf`) reads `useFontScale`, so both move together. 1 outside the provider.
 */
const TextScaleContext = createContext(1);
/**
 * System `fontScale` and combined `fontScale * appScale` hoisted once at the root as primitive numbers so React's
 * `Object.is` comparison skips every consumer when only window width/height changes (rotation, split-screen, keyboard)
 * and individual rows/chips register zero `Dimensions` listeners.
 */
const SystemFontScaleContext = createContext<number | null>(null);
const CombinedFontScaleContext = createContext<number | null>(null);

function fallbackSystemFontScale(): number {
  const scale = PixelRatio?.getFontScale?.();
  return typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : 1;
}

export function TextScaleProvider({ size, children }: { size: AppTextSize; children: ReactNode }) {
  const { fontScale } = useWindowDimensions();
  const appScale = APP_TEXT_SCALE[size] ?? 1;
  const combined = fontScale * appScale;
  return (
    <TextScaleContext.Provider value={appScale}>
      <SystemFontScaleContext.Provider value={fontScale}>
        <CombinedFontScaleContext.Provider value={combined}>{children}</CombinedFontScaleContext.Provider>
      </SystemFontScaleContext.Provider>
    </TextScaleContext.Provider>
  );
}

/** The app's own text multiplier (1 at the default size). */
export const useTextScale = () => useContext(TextScaleContext);

/** The system's text multiplier alone (without the app's own text scale), read from `TextScaleProvider`. */
export function useSystemFontScale(): number {
  const provided = useContext(SystemFontScaleContext);
  return provided ?? fallbackSystemFontScale();
}

/** The system's text size times the app's: what a line of `Text` grows by, for `textLineOf`. */
export function useFontScale(): number {
  const provided = useContext(CombinedFontScaleContext);
  return provided ?? fallbackSystemFontScale();
}
