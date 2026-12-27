import type { ComponentProps, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GroupedHeader, useTheme } from "@/ui";
import { READING_WIDTH } from "@/ui/pane-layout";
import { CARD_PAD, SCREEN_X, TOUCH } from "@/ui/rhythm";
import { TextArea } from "../shared/TextArea";
import { studioWords } from "./studio-words";

export function useStudioWords() {
  return studioWords(useTranslation().i18n.language);
}

export function StudioField({
  label,
  multiline = false,
  ...props
}: ComponentProps<typeof TextArea> & { label: string }) {
  return (
    <View style={studioStyles.field}>
      <GroupedHeader>{label}</GroupedHeader>
      <TextArea
        accessibilityLabel={label}
        multiline={multiline}
        textAlignVertical={multiline ? "top" : "center"}
        minHeight={multiline ? 2 * TOUCH : TOUCH}
        {...props}
      />
    </View>
  );
}

export const studioStyles = StyleSheet.create({
  page: { width: "100%", maxWidth: READING_WIDTH, alignSelf: "center", paddingHorizontal: SCREEN_X, gap: 16 },
  form: { gap: 16 },
  field: { gap: 4 },
  actions: { gap: 8 },
  panel: { padding: CARD_PAD, gap: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  flex: { flex: 1 },
});

/** The primary action stays above the keyboard. Its measured height also protects the last field. */
export function StudioDock({ children, onHeight }: { children: ReactNode; onHeight: (value: number) => void }) {
  const inset = useSafeAreaInsets();
  const { colors: c, shadows } = useTheme();
  return (
    <KeyboardStickyView
      offset={{ opened: inset.bottom }}
      style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
    >
      <View
        onLayout={(e) => onHeight(e.nativeEvent.layout.height - inset.bottom + 16)}
        style={{ paddingTop: 12, paddingBottom: inset.bottom + 8, backgroundColor: c.grouped, boxShadow: shadows.top }}
      >
        <View style={[studioStyles.page, studioStyles.actions]}>{children}</View>
      </View>
    </KeyboardStickyView>
  );
}
