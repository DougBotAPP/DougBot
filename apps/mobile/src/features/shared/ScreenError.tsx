import type { ErrorBoundaryProps } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { reportError } from "@/lib/error-reports";
import { Button, EmptyState, StatusBarBackdrop, Text } from "@/ui";
import { useColors } from "./hooks";
import { MONO } from "./parts";

/**
 * A screen that broke while drawing (an error thrown in render or in an effect), in place of the app closing:
 * what happened in two lines, "Tentar de novo" (draws it again), and the error's own words, small and
 * selectable, behind "Ver detalhes": a person never opens on a stack trace. Errors outside drawing (a tap's handler) still end the app.
 */
export function ScreenError({ error, retry }: ErrorBoundaryProps) {
  const { t } = useTranslation();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [shown, setShown] = useState(false);
  // The whole error, with where it came from, selectable to copy and send.
  const words =
    error instanceof Error
      ? `${error.name}: ${error.message}\n${(error.stack ?? "").split("\n").slice(0, 25).join("\n")}`
      : String(error);
  useEffect(() => reportError(error), [error]);
  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]}>
      <ScrollView
        style={styles.fill}
        contentContainerStyle={[styles.page, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }]}
      >
        <EmptyState
          icon="x"
          title={t("mobile.crash.title")}
          subtitle={t("mobile.crash.subtitle")}
          action={<Button variant="primary" icon="undo" label={t("mobile.crash.retry")} onPress={() => void retry()} />}
        />
        {words ? (
          <View style={styles.toggle}>
            <Button
              variant="ghost"
              size="sm"
              label={t(shown ? "channel.routineCard.hideDetails" : "channel.routineCard.details")}
              onPress={() => setShown((v) => !v)}
            />
          </View>
        ) : null}
        {words && shown ? (
          <View style={[styles.words, { backgroundColor: c.sunken }]}>
            <Text variant="caption" tone="muted" selectable style={styles.mono}>
              {words}
            </Text>
          </View>
        ) : null}
      </ScrollView>
      <StatusBarBackdrop color={c.bg} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  toggle: { alignSelf: "center" },
  page: { flexGrow: 1, justifyContent: "center", paddingHorizontal: 24 },
  words: { borderRadius: 14, padding: 12, marginTop: 4 },
  mono: { fontFamily: MONO },
});
