import { Pressable, StyleSheet, View } from "react-native";
import { Icon, type IconName, Text, useTheme } from "@/ui";
import { useSimpleMode } from "@/ui/simple-mode";
import { CARD_RADIUS, panelSurface, surfaceStyle } from "@/ui/surfaces";
import { useColors } from "../shared/hooks";

export interface GlanceCardData {
  key: string;
  icon: IconName;
  title: string;
  /** The card's one figure or state, large. */
  big: string;
  /** What it is about, one line under it ("" for none). */
  line: string;
  /** Something waits here: the figure in the waiting colour. */
  hot: boolean;
  onPress: () => void;
}

export function GlanceCard({ card }: { card: GlanceCardData }) {
  const c = useColors();
  const simple = useSimpleMode();
  const { scheme } = useTheme();
  return (
    <Pressable
      onPress={card.onPress}
      accessibilityRole="button"
      accessibilityLabel={[card.title, card.big, card.line].filter(Boolean).join(", ")}
      style={({ pressed }) => [
        styles.card,
        surfaceStyle(panelSurface(scheme, simple), CARD_RADIUS),
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.head}>
        <Icon name={card.icon} size={14} color={c.muted} />
        <Text variant="footnote" tone="muted" style={styles.title} numberOfLines={1}>
          {card.title}
        </Text>
      </View>
      <Text variant="subhead" style={[styles.big, card.hot ? { color: c.amberInk } : null]} numberOfLines={1}>
        {card.big}
      </Text>
      {card.line ? (
        <Text variant="footnote" tone="muted" numberOfLines={2}>
          {card.line}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { flex: 1, minHeight: 92, paddingVertical: 11, paddingHorizontal: 12, gap: 3 },
  pressed: { opacity: 0.7 },
  head: { flexDirection: "row", alignItems: "center", gap: 4 },
  title: { flexShrink: 1, fontWeight: "500" },
  big: { fontWeight: "700" },
});
