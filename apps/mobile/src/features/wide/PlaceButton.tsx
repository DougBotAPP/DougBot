import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { TAB_BADGE } from "@/lib/nav";
import { Count, useTheme } from "@/ui";
import { SIMPLE_LAYOUT, useSimpleMode } from "@/ui/simple-mode";
import { TabGlyphSvg } from "@/ui/TabGlyphSvg";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { type ResolvedPlace, TAB_INDICATOR, TAB_LIME } from "../shell/places";

/** A place in the rail (`down`: under one another) or in the book's bar: its glyph, what waits there and its word. */
export function PlaceButton({
  place,
  word,
  size,
  selected,
  onPress,
  down = false,
}: {
  place: ResolvedPlace;
  /** What fits under the glyph; a screen reader hears the place's whole name. */
  word: string;
  size: number;
  selected: boolean;
  onPress: (place: ResolvedPlace) => void;
  down?: boolean;
}) {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  const lime = colors.accent ?? (simple ? colors.ink : TAB_LIME[scheme]);
  const chosen = simple || colors.accent ? colors.chosen : TAB_INDICATOR[scheme];
  return (
    <Pressable
      onPress={() => onPress(place)}
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      aria-selected={selected}
      accessibilityLabel={place.a11y ? `${place.label}, ${place.a11y}` : place.label}
      style={({ pressed }) => [
        styles.item,
        down ? styles.down : styles.across,
        simple ? { borderRadius: SIMPLE_LAYOUT.buttonRadius } : null,
        selected ? { backgroundColor: chosen } : null,
        pressed ? styles.pressed : null,
      ]}
    >
      <View>
        <TabGlyphSvg glyph={place.glyph} selected={selected} color={selected ? lime : colors.ink2} size={22} />
        {place.badge ? (
          <View pointerEvents="none" style={styles.badge}>
            <Count
              value={Number.parseInt(place.badge, 10)}
              size={11}
              inverted
              fill={TAB_BADGE.background}
              color={TAB_BADGE.text}
              max={99}
            />
          </View>
        ) : null}
      </View>
      <RNText
        numberOfLines={1}
        maxFontSizeMultiplier={CHROME_MAX_SCALE}
        style={[
          styles.word,
          { fontSize: size, lineHeight: Math.ceil(size * 1.2) },
          selected ? styles.wordSelected : null,
          { color: selected ? colors.ink : colors.ink2 },
        ]}
      >
        {word}
      </RNText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  item: { alignItems: "center", justifyContent: "center", gap: 3, cursor: "pointer" },
  down: { width: 68, height: 52, borderRadius: 16 },
  across: { flex: 1, minWidth: 0, height: "100%", borderRadius: 27, paddingHorizontal: 2 },
  pressed: { opacity: 0.78 },
  badge: { position: "absolute", top: -6, right: -12 },
  word: { fontFamily: DB_FONTES.texto500, letterSpacing: -0.15, textAlign: "center" },
  wordSelected: { fontFamily: DB_FONTES.titulo700 },
});
