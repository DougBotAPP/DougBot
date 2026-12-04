import type { Message } from "@dougbot/client";
import { hiddenInstructionsLine } from "@dougbot/client/lib/hidden-instructions";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Icon, Text } from "@/ui";
import { useColors } from "../shared/hooks";

/**
 * Pages that hid instructions for AI agents (ADR 0117, addendum) on the phone: under the reply of a run that read one,
 * a quiet line naming the sites and saying their instructions were ignored. The web's `HiddenInstructionsLine`.
 */
export function HiddenInstructionsLine({ message }: { message: Message }) {
  const { t } = useTranslation();
  const c = useColors();
  const line = message.author.type === "agent" ? hiddenInstructionsLine(t, message.meta) : null;
  if (!line) return null;
  return (
    <View style={styles.line}>
      <View style={styles.icon}>
        <Icon name="shield" size={13} color={c.warn} />
      </View>
      <Text variant="caption" tone="muted" style={styles.words}>
        {line}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "flex-start", gap: 8, marginTop: 8 },
  // The shield on the first line's middle, whatever the words wrap to.
  icon: { height: 16, justifyContent: "center" },
  words: { flex: 1, minWidth: 0, lineHeight: 16 },
});
