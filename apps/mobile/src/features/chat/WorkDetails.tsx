import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { Icon, Text, useReducedMotion } from "@/ui";
import { useColors } from "../shared/hooks";
import { keepOpen, keptOpen } from "./kept-sizes";

/**
 * The work behind an agent's reply, folded (docs/adr/doug-0038-conversation-without-technique.md), as the web's
 * `WorkDetails`: a quiet "Ver detalhes" under the reply, closed by default, opening on its steps and the screens'
 * trails. Whether it is open is kept by `keep`, so a row scrolled away comes back as it was left.
 */
export function WorkDetails({ keep, children }: { keep?: string | undefined; children: ReactNode }) {
  const { t } = useTranslation();
  const c = useColors();
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(() => keptOpen(keep));
  const toggle = () =>
    setOpen((o) => {
      keepOpen(keep, !o);
      return !o;
    });
  const label = t(open ? "chat.work.hideDetails" : "chat.work.details");
  return (
    <View style={styles.wrap}>
      <Pressable
        onPress={toggle}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        hitSlop={{ top: 11, bottom: 11, left: 8, right: 8 }}
        style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
      >
        <Text variant="footnote" tone="muted">
          {label}
        </Text>
        <View style={open ? styles.flip : undefined}>
          <Icon name="chev" size={13} color={c.faint} />
        </View>
      </Pressable>
      {open ? (
        <Animated.View entering={reduced ? undefined : FadeIn.duration(180)} style={styles.body}>
          {children}
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  toggle: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", height: 22 },
  pressed: { opacity: 0.7 },
  flip: { transform: [{ rotate: "180deg" }] },
  body: { gap: 8 },
});
