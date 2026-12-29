import { type ArchivedChannel, useArchivedChannels, useUnarchiveChannel } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { formatShortDate } from "@dougbot/client/lib/format";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Button, EmptyState, GroupedList, GroupedRow, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { chatHref } from "../links/logic";
import { chooseAction } from "../settings/parts";
import { useColors, useOrgId } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { successHaptic } from "../shared/parts";

const ArchivedChannelRow = memo(function ArchivedChannelRow({
  ch,
  language,
  disabled,
  onAsk,
}: {
  ch: ArchivedChannel;
  language: string;
  disabled: boolean;
  onAsk: (ch: ArchivedChannel) => void;
}) {
  const { t } = useTranslation();
  const date = useMemo(() => formatShortDate(language, ch.archivedAt), [language, ch.archivedAt]);
  const handlePress = useCallback(() => onAsk(ch), [onAsk, ch]);
  return (
    <GroupedRow
      icon={ch.visibility === "private" ? "lock" : "hash"}
      label={`#${ch.name}`}
      labelLines={3}
      sub={t("channel.archivedOn", { date })}
      media
      disabled={disabled}
      onPress={handlePress}
    />
  );
});

/**
 * "Canais arquivados", as the web's: the archived channels this person may bring back (their creator or who manages
 * channels), each opening Restaurar, which brings it back as it was and opens it.
 */
export function ArchivedChannelsScreen() {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const toast = useToast();
  const list = useArchivedChannels(orgId);
  const restore = useUnarchiveChannel(orgId);
  const channels = list.data ?? [];
  const ask = useCallback(
    (ch: ArchivedChannel) =>
      chooseAction(
        `#${ch.name}`,
        [
          {
            label: t("channel.restore"),
            onPress: () =>
              restore.mutate(ch.id, {
                onSuccess: () => {
                  successHaptic();
                  toast({ title: t("channel.restored", { channel: ch.name }), icon: "check" });
                  router.replace(chatHref(ch.id));
                },
                onError: (error) => toast({ title: errorText(t, error, i18n.language), icon: "x" }),
              }),
          },
        ],
        t("common.cancel"),
      ),
    [t, restore, toast, i18n.language],
  );
  return (
    <PushedLargeTitle title={t("channel.archivedTitle")} grouped>
      {list.isLoading ? <ActivityIndicator color={c.muted} style={styles.loading} /> : null}
      {list.isError && !list.data ? (
        <View style={styles.center}>
          <Text tone="muted">{t("common.loadFailed")}</Text>
          <Button variant="secondary" size="sm" label={t("mobile.common.retry")} onPress={() => void list.refetch()} />
        </View>
      ) : null}
      {list.isSuccess && channels.length === 0 ? <EmptyState icon="archive" title={t("channel.archivedNone")} /> : null}
      {channels.length > 0 ? (
        <View style={styles.in}>
          <GroupedList>
            {channels.map((ch) => (
              <ArchivedChannelRow
                key={ch.id}
                ch={ch}
                language={i18n.language}
                disabled={restore.isPending}
                onAsk={ask}
              />
            ))}
          </GroupedList>
        </View>
      ) : null}
    </PushedLargeTitle>
  );
}

const styles = StyleSheet.create({
  // The grouped card on the screen's 16 margin, as every grouped page's.
  in: { paddingHorizontal: 16, paddingTop: 4 },
  loading: { marginVertical: 24 },
  center: { alignItems: "center", gap: 12, paddingVertical: 32 },
});
