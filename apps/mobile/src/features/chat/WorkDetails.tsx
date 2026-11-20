import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { Icon, Text, useReducedMotion } from "@/ui";
import { useColors } from "../shared/hooks";
import { keepOpen, keptOpen } from "./kept-sizes";

/**
 * The work behind an agent's reply, folded (docs/adr/doug-0046-conversation-without-technique.md), as the web's
 * `WorkDetails`: a quiet "Ver detalhes" under the reply, closed by default, opening on its steps and the screens'
 * trails. Whether it is open is kept by `keep`, so a row scrolled away comes back as it was left.
 *
 * `lead`: what the reply delivered (`ProofLine`, docs/adr/doug-0040-proof-on-delivery.md), on the same line before the
 * toggle, so a reply has one quiet line under it, never two: the proof first, for the person, then the way to the
 * steps, in the same type and tone.
 */
export function WorkDetails({
  keep,
  lead,
  children,
}: {
  keep?: string | undefined;
  lead?: ReactNode;
  children: ReactNode;
}) {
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
      <View style={styles.head}>
        {lead}
        <Pressable
          onPress={toggle}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ expanded: open }}
          hitSlop={{ top: 10, bottom: 10, left: 6, right: 8 }}
          style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
        >
          <Text variant="caption" tone="faint">
            {label}
          </Text>
          <View style={open ? styles.flip : undefined}>
            <Icon name="chev" size={13} color={c.faint} />
          </View>
        </Pressable>
      </View>
      {open ? (
        <Animated.View entering={reduced ? undefined : FadeIn.duration(180)} style={styles.body}>
          {children}
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8, marginTop: 8 },
  /** The proof's own line (`ProofLine`): its gap between chips, the toggle never shrinking. */
  head: { flexDirection: "row", alignItems: "center", columnGap: 12, alignSelf: "flex-start", maxWidth: "100%" },
  toggle: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 24, flexShrink: 0 },
  pressed: { opacity: 0.7 },
  flip: { transform: [{ rotate: "180deg" }] },
  body: { gap: 8 },
});
