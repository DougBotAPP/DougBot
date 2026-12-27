import type { ReactNode, Ref } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PaneWidth, usePane } from "@/ui/pane";

/*
 * A piece under review. On a phone what is reviewed, what is said of it and the decision are one column. On a big
 * screen the piece stays in sight on one side while the notes and the decision stand on the other: an iPhone Duo's two
 * pages, an iPad's stage and margin.
 */

/** From this width there are two pages; on an iPad the notes' is never wider than `TALK_WIDTH`. */
const TWO_PAGES = 800;
const TALK_WIDTH = 440;

/** Whether the review takes two pages, and how wide each is. */
export function useReviewPages(): { two: boolean; stage: number; talk: number } {
  const { width, form } = usePane();
  const two = form !== "phone" && width >= TWO_PAGES;
  const talk = form === "duo" ? Math.ceil(width / 2) : Math.min(TALK_WIDTH, Math.round(width * 0.42));
  return { two, stage: two ? width - talk : width, talk: two ? talk : width };
}

export function ReviewPages({
  picture,
  talk,
  foot,
  bottom,
  scroll,
}: {
  picture: ReactNode;
  talk: ReactNode;
  /** The decision, pinned at the foot of what is said. */
  foot: ReactNode;
  /** The room the foot takes over the words. */
  bottom: number;
  scroll?: Ref<unknown>;
}) {
  const insets = useSafeAreaInsets();
  const pages = useReviewPages();
  const pad = { paddingBottom: bottom + insets.bottom };
  if (!pages.two)
    return (
      <>
        <KeyboardAwareScrollView
          ref={scroll as never}
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          bottomOffset={24}
          contentContainerStyle={[styles.content, pad]}
        >
          {picture}
          {talk}
        </KeyboardAwareScrollView>
        {foot}
      </>
    );
  return (
    <View style={styles.pages}>
      <ScrollView
        ref={scroll as never}
        style={{ width: pages.stage }}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.content, { paddingBottom: 16 + insets.bottom }]}
      >
        <PaneWidth width={pages.stage}>{picture}</PaneWidth>
      </ScrollView>
      <View style={{ width: pages.talk }}>
        <PaneWidth width={pages.talk} inset={pages.stage}>
          <KeyboardAwareScrollView
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            bottomOffset={24}
            contentContainerStyle={[styles.content, pad]}
          >
            {talk}
          </KeyboardAwareScrollView>
          {foot}
        </PaneWidth>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pages: { flex: 1, flexDirection: "row" },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 12 },
});
