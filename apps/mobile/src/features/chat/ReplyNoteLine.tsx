import { StyleSheet, View } from "react-native";
import { Icon, type IconName, Text } from "@/ui";
import { useColors } from "../shared/hooks";

/**
 * The server's own word under a reply (a page that hid instructions, material it was made without): one quiet line, its
 * mark in the warning colour, its words wrapped whole. The web's `ReplyNoteLine`.
 */
export function ReplyNoteLine({ icon, line }: { icon: IconName; line: string }) {
  const c = useColors();
  return (
    <View style={styles.line}>
      <View style={styles.icon}>
        <Icon name={icon} size={13} color={c.warn} />
      </View>
      <Text variant="caption" tone="muted" style={styles.words}>
        {line}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "flex-start", gap: 8, marginTop: 8 },
  // The mark on the first line's middle, whatever the words wrap to.
  icon: { height: 16, justifyContent: "center" },
  words: { flex: 1, minWidth: 0, lineHeight: 16 },
});
