import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, CARD_PAD, Text, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";

/** The Central scrolls as one page. Grow long lists in batches, keeping the next section in easy reach. */
export function ToolList<T>({
  title,
  rows,
  rowKey,
  children,
  batch = 8,
}: {
  title?: string;
  rows: readonly T[];
  rowKey: (row: T) => string;
  children: (row: T) => ReactNode;
  batch?: number;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [limit, setLimit] = useState(batch);
  if (!rows.length) return null;
  return (
    <View style={styles.group}>
      {title ? (
        <Text variant="eyebrow" tone="muted" accessibilityRole="header">
          {title} · {rows.length}
        </Text>
      ) : null}
      <GlassCard style={styles.list}>
        {rows.slice(0, limit).map((row, i) => (
          <View
            key={rowKey(row)}
            style={i > 0 && { borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth }}
          >
            {children(row)}
          </View>
        ))}
        {limit < rows.length ? (
          <View style={styles.more}>
            <Button
              wide
              variant="secondary"
              size="sm"
              label={t("channel.long.more")}
              onPress={() => setLimit(limit + batch)}
            />
          </View>
        ) : null}
      </GlassCard>
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 8 },
  list: { paddingHorizontal: CARD_PAD },
  more: { paddingVertical: 12 },
});
