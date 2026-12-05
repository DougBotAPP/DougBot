import type { DougTeamUnavailable } from "@dougbot/client";
import { dougUnavailableKey } from "@dougbot/client/lib/team-plan";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, Text, weights } from "@/ui";
import { useColors } from "../shared/hooks";

/**
 * The Doug team on a server that should offer it and can't for now
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): where the team would be listed, why it isn't, and a
 * way to try again, never left out in silence.
 */
export function DougUnavailable({
  unavailable,
  asking,
  onRetry,
}: {
  unavailable: DougTeamUnavailable;
  asking: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  return (
    <View style={[styles.card, { borderColor: c.line2, backgroundColor: c.raised }]}>
      <Text variant="subhead" tone="ink" style={styles.title}>
        {t("dougTeam.unavailable.title")}
      </Text>
      <Text variant="small" tone="muted" accessibilityRole="alert">
        {t(dougUnavailableKey(unavailable.cause))}
      </Text>
      <Button variant="secondary" wide label={t("common.retry")} loading={asking} onPress={onRetry} />
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 16, padding: 16, gap: 8 },
  title: { fontWeight: weights.semibold },
});
