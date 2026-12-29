import { memo, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { Text } from "@/ui";
import { useOpenMotion } from "@/ui/motion/light";
import { keepOpen, keepSize, keptOpen, keptSize, PAST_RULE } from "./kept-sizes";
import { useLayoutKey } from "./look";
import { MessageText } from "./MessageText";

const FOLDED = 114;

const pressStyle = ({ pressed }: { pressed: boolean }) => (pressed ? styles.pressed : null);

/**
 * A long text an agent wrote, on a page rather than in a conversation (the web's `FoldedBody`): folded until "Ver mais"
 * opens it in place, for good.
 */
export const FoldedBody = memo(function FoldedBody({ body, muted = false }: { body: string; muted?: boolean }) {
  const { t } = useTranslation();
  const reveal = useOpenMotion().slide;
  // Kept as a conversation's rows keep theirs (`kept-sizes.ts`): on a card in a conversation, a row coming back into
  // view showed the text with no "Ver mais" for a frame, then grew by its line, and folded what had been opened.
  const sizeKey = `folded:${useLayoutKey()}:${body}`;
  const [open, setOpen] = useState(() => keptOpen(`open:${sizeKey}`));
  const [height, setHeight] = useState(() => keptSize(sizeKey) ?? 0);
  // Only what this width really cuts: the same text may fit whole on a tablet and not on a phone. The fold stands a
  // point past its rule (`PAST_RULE`): a long paragraph under it reads no taller than the fold, and folded exactly at the
  // rule it read "not over it", cut with no "Ver mais" to open the rest.
  const long = height > FOLDED;
  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const measured = e.nativeEvent.layout.height;
      if (measured === height) return;
      keepSize(sizeKey, measured);
      setHeight(measured);
    },
    [height, sizeKey],
  );
  const onOpen = useCallback(() => {
    keepOpen(`open:${sizeKey}`, true);
    setOpen(true);
  }, [sizeKey]);
  return (
    <View>
      <Animated.View layout={open ? reveal : undefined} style={open ? styles.clip : styles.folded}>
        <View onLayout={onLayout}>
          <MessageText body={body} muted={muted} small selectable={false} />
        </View>
      </Animated.View>
      {long && !open ? (
        // An 18-point line: 13 of slop around it gives the 44-point target.
        <Pressable accessibilityRole="button" hitSlop={13} onPress={onOpen} style={pressStyle}>
          <Text variant="footnote" tone="ink2" style={styles.more}>
            {t("channel.long.more")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
  folded: { maxHeight: FOLDED + PAST_RULE, overflow: "hidden" },
  more: { marginTop: 2, textDecorationLine: "underline" },
  pressed: { opacity: 0.6 },
});
