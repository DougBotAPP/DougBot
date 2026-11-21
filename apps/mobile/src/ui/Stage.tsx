import { memo, useId } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Svg, { Defs, Ellipse, RadialGradient, Stop } from "react-native-svg";
import { type StageBlob, stageBlobs, stageLook } from "./glass-look";
import { useTheme } from "./theme";

/**
 * The stage behind every screen of the redesign (rule 9, docs/adr/doug-0056-redesign-vidro-celular.md): near black in
 * dark, ice in light, with the mockups' four soft lights (a faint touch of lime at the top left, silver on the right and
 * at the bottom, a silver sheen across the top). One static drawing, sized once with the screen, under everything:
 * scrolling never draws it again and nothing in it moves. No dots, no texture.
 */
export const Stage = memo(function Stage() {
  const { scheme } = useTheme();
  const { width, height } = useWindowDimensions();
  const look = stageLook(scheme);
  const blobs = stageBlobs(scheme, width, height);
  // Ids of their own: two stages mounted at once (a push over another) never share a gradient.
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  return (
    <View
      pointerEvents="none"
      style={[styles.fixed, { width, height, backgroundColor: look.base }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <Svg width={width} height={height}>
        <Defs>
          {blobs.map((b, i) => (
            <Light key={b.key} id={`${id}${i}`} blob={b} />
          ))}
        </Defs>
        {blobs.map((b, i) => (
          <Ellipse key={b.key} cx={b.cx} cy={b.cy} rx={b.rx} ry={b.ry} fill={`url(#${id}${i})`} />
        ))}
      </Svg>
    </View>
  );
});

/** One soft light: its color at its heart, fading out to its edge as the mockups' 60-point blur does. */
function Light({ id, blob }: { id: string; blob: StageBlob }) {
  return (
    <RadialGradient id={id} cx="50%" cy="50%" rx="50%" ry="50%" fx="50%" fy="50%">
      <Stop offset="0" stopColor={blob.color} stopOpacity={blob.opacity} />
      <Stop offset="0.5" stopColor={blob.color} stopOpacity={blob.opacity * 0.85} />
      <Stop offset="0.7" stopColor={blob.color} stopOpacity={blob.opacity * 0.5} />
      <Stop offset="0.85" stopColor={blob.color} stopOpacity={blob.opacity * 0.2} />
      <Stop offset="1" stopColor={blob.color} stopOpacity={0} />
    </RadialGradient>
  );
}

const styles = StyleSheet.create({
  fixed: { position: "absolute", top: 0, left: 0 },
});
