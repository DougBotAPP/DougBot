import { memo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";

/**
 * The conversation's top right (rule 12 of the redesign, the ChatGPT app's place for them): one glass pill with the
 * pencil, Nova sessão (`sessions.ts`), in a clear-glass cell, and "···", the conversation's options (calling, finding,
 * who is in, what is pinned, the earlier sessions, a phone call). Static glass, no blur: it sits in the native bar.
 */
export const ChatTopPill = memo(function ChatTopPill({
  onNew,
  onMore,
  newBusy = false,
}: {
  /** Nova sessão; absent (a thread), only "···". */
  onNew?: (() => void) | undefined;
  onMore: () => void;
  newBusy?: boolean;
}) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme).ink;
  return (
    <GlassCard radius={22} style={styles.pill}>
      {onNew ? (
        <Pressable
          onPress={onNew}
          disabled={newBusy}
          accessibilityRole="button"
          accessibilityLabel={t("mobile.vidro.chat.newSession")}
          accessibilityState={{ busy: newBusy }}
          hitSlop={{ top: 4, bottom: 4, left: 3, right: 3 }}
          style={({ pressed }) => [styles.cell, (pressed || newBusy) && styles.pressed]}
        >
          <GlassCard kind="clear" radius={18} style={styles.cellFace}>
            <Icon name="compose" size={19} color={ink} />
          </GlassCard>
        </Pressable>
      ) : null}
      <Pressable
        onPress={onMore}
        accessibilityRole="button"
        accessibilityLabel={t("mobile.chat.options")}
        hitSlop={{ top: 4, bottom: 4, left: 3, right: 3 }}
        style={({ pressed }) => [styles.cell, pressed && styles.pressed]}
      >
        <View style={styles.cellFace}>
          <Icon name="more" size={19} color={ink} />
        </View>
      </Pressable>
    </GlassCard>
  );
});

/** Room it takes in the bar, in the bar's 44-point buttons: two 38 cells, 2 apart, 3 inside the rim. */
export const CHAT_TOP_PILL_ROOM = 2;

const styles = StyleSheet.create({
  pill: { flexDirection: "row", alignItems: "center", gap: 2, padding: 3 },
  cell: { width: 38, height: 36, borderRadius: 18 },
  cellFace: { width: 38, height: 36, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
