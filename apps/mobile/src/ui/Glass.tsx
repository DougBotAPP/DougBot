import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { type ComponentRef, memo, type ReactNode, type RefObject } from "react";
import { Platform, type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { useAndroidBlurTarget } from "./android/BlurContext";
import { androidGlassIntensity, androidGlassOverlay, androidLiveBlurEnabled } from "./android/glass-android";
import { CALM } from "./calm";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

export interface GlassProps {
  style?: StyleProp<ViewStyle>;
  /** Blur strength on iOS (1–100). */
  intensity?: number;
  /** An opaque surface instead (sheets with forms, `solid`). */
  solid?: boolean;
  /** The system's Liquid Glass where iOS has it (iOS 26), like the bar's own buttons; the blur before it. */
  liquid?: boolean;
  /** iOS 26 Liquid Glass surface variant (`"regular"` by default, or `"clear"` for lighter overlays). */
  liquidStyle?: "regular" | "clear";
  /** Optional subtle tint passed to native `GlassView` only (kept separate from opaque/legacy `tint`). */
  liquidTint?: string;
  /** Liquid Glass that answers a touch (the default); off for a surface that only holds things. */
  interactive?: boolean;
  /** The tint over the blur (the theme's glass by default): a top bar takes the stage's own. */
  tint?: string;
  /** Where there is no blur (Android, `solid`): this fill instead of the theme's opaque glass. */
  opaque?: string;
  /**
   * Android 12+: the `BlurTargetView` to blur, a sibling of this glass, never an ancestor. By default the one the
   * nearest `AndroidBlurTargetProvider` gives; null for none (a frosted surface).
   */
  blurTarget?: RefObject<ComponentRef<typeof View> | null> | null;
  children?: ReactNode;
}

/** Read once: the system doesn't gain or lose Liquid Glass while the app runs. */
export const liquidHere = Platform.OS === "ios" && isLiquidGlassAvailable();

/** Android-only branch so iOS and solid surfaces never subscribe to `BlurContext`. */
function AndroidBlurGlass(props: GlassProps) {
  const contextBlurTarget = useAndroidBlurTarget();
  return <GlassSurface {...props} contextBlurTarget={contextBlurTarget} />;
}

function GlassSurface({
  style,
  intensity = 60,
  solid = false,
  liquid = false,
  liquidStyle = "regular",
  liquidTint,
  interactive = true,
  tint,
  opaque,
  blurTarget: blurTargetProp,
  contextBlurTarget = null,
  children,
}: GlassProps & { contextBlurTarget?: RefObject<ComponentRef<typeof View> | null> | null }) {
  const { colors, scheme } = useTheme();
  const simple = useSimpleMode();
  // Retain a sheet's explicit dimming layer. Every surface above it is opaque on all platforms.
  if (simple) {
    const radius = StyleSheet.flatten(style)?.borderRadius;
    return (
      <View
        style={[
          style,
          {
            backgroundColor: solid ? (opaque ?? colors.bg) : colors.glassSolid,
            borderColor: colors.glassEdge,
            ...(typeof radius === "number" ? { borderRadius: Math.min(radius, SIMPLE_LAYOUT.fieldRadius) } : {}),
          },
        ]}
      >
        {children}
      </View>
    );
  }
  // The web is only the visual board (`prancha/`): it draws the iPhone's blur with the browser's own.
  if (!solid && Platform.OS === "web")
    return (
      <View
        style={[
          {
            backgroundColor: tint ?? colors.glass,
            backdropFilter: `blur(${Math.round(intensity / 4)}px) saturate(180%)`,
          },
          style,
        ]}
      >
        {children}
      </View>
    );
  if (!solid && Platform.OS === "android") {
    const effectiveTarget = blurTargetProp === undefined ? contextBlurTarget : blurTargetProp;
    const overlay = androidGlassOverlay(scheme, liquid, tint);
    if (androidLiveBlurEnabled(Platform.OS, Platform.Version) && effectiveTarget)
      return (
        <View style={[{ overflow: "hidden" }, style]}>
          <BlurView
            blurMethod="dimezisBlurViewSdk31Plus"
            blurTarget={effectiveTarget}
            intensity={androidGlassIntensity(intensity, liquid)}
            tint={scheme === "dark" ? "dark" : "light"}
            style={StyleSheet.absoluteFill}
          />
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, overlay]} />
          {children}
        </View>
      );
    // No target to read (a Modal's window, Android before 12): frosted, with the rim. A given `opaque` (a sheet's
    // veil, a bar's own fill) keeps its fill alone, with no rim around a full-screen scrim.
    return (
      <View
        style={[
          opaque !== undefined
            ? { backgroundColor: opaque }
            : {
                backgroundColor: overlay.backgroundColor,
                borderWidth: overlay.borderWidth,
                borderTopColor: overlay.borderTopColor,
                borderLeftColor: overlay.borderLeftColor,
                borderRightColor: overlay.borderRightColor,
                borderBottomColor: overlay.borderBottomColor,
              },
          style,
        ]}
      >
        {children}
      </View>
    );
  }
  // Solid while the app keeps still (`CALM`): no blur or Liquid Glass view of our own to compose.
  if (solid || CALM || Platform.OS !== "ios")
    return (
      <View style={[{ backgroundColor: opaque ?? (solid ? colors.bg : colors.glassSolid) }, style]}>{children}</View>
    );
  if (liquid && liquidHere)
    return (
      <GlassView
        glassEffectStyle={liquidStyle}
        {...(liquidTint ? { tintColor: liquidTint } : {})}
        isInteractive={interactive}
        colorScheme={scheme}
        style={[{ overflow: "hidden" }, style]}
      >
        {children}
      </GlassView>
    );
  return (
    <View style={[{ overflow: "hidden" }, style]}>
      <BlurView
        intensity={intensity}
        tint={scheme === "dark" ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
        style={StyleSheet.absoluteFill}
      />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: tint ?? colors.glass }]} />
      {children}
    </View>
  );
}

function AndroidGlassEntry(props: GlassProps) {
  if (props.solid || props.blurTarget !== undefined) return <GlassSurface {...props} />;
  return <AndroidBlurGlass {...props} />;
}

/**
 * The design system's glass (bars, sheets, toasts): a real blur under the theme's glass tint on iOS; on Android 12+
 * the GPU's blur of a sibling `BlurTargetView` (`AndroidBlurTargetProvider`) under a translucent fill and a directional
 * rim, and where there is no target to read (inside a Modal, before Android 12) a frosted surface with that rim.
 */
export const Glass = memo(Platform.OS === "android" ? AndroidGlassEntry : GlassSurface);
