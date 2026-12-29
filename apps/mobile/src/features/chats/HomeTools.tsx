import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, type IconName, Text, useTheme } from "@/ui";
import { useSimpleMode } from "@/ui/simple-mode";
import { pillSurface, surfaceStyle } from "@/ui/surfaces";
import { useColors } from "../shared/hooks";
import { MentionCount } from "../shared/parts";
import { WhatsAppMark } from "../whatsapp/look";

export { WhatsAppMark };

/** One tool on Início's grid: where it opens, its glyph, and how many wait in it (0: no badge). */
export interface Tool {
  key: string;
  label: string;
  href: string;
  icon: IconName | ReactNode;
  count?: number;
}

/** Up to five to the row (four tools and "Mais"), each a round glass plate (the site's pill) with its name under it. */
const PLATE = 52;
const GLYPH = 21;

export function ToolTile({ tool, onPress }: { tool: Tool; onPress: () => void }) {
  const c = useColors();
  const simple = useSimpleMode();
  const { scheme } = useTheme();
  const count = tool.count ?? 0;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={count > 0 ? `${tool.label}, ${count}` : tool.label}
      style={({ pressed }) => [styles.tile, pressed && styles.pressed]}
    >
      <View style={[styles.plate, surfaceStyle(pillSurface(scheme, simple), PLATE / 2)]}>
        {typeof tool.icon === "string" ? <Icon name={tool.icon as IconName} size={GLYPH} color={c.ink} /> : tool.icon}
        {count > 0 ? (
          <View style={styles.badge}>
            <MentionCount count={count} />
          </View>
        ) : null}
      </View>
      <Text variant="footnote" tone="muted" style={styles.label} numberOfLines={1}>
        {tool.label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  tile: { flex: 1, alignItems: "center", gap: 6 },
  pressed: { opacity: 0.7 },
  plate: { width: PLATE, height: PLATE, alignItems: "center", justifyContent: "center" },
  badge: { position: "absolute", top: -3, right: -4 },
  label: { fontSize: 12, lineHeight: 16, fontWeight: "500", textAlign: "center" },
});
