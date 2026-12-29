import { useLinkCheck, usePromiseCheck } from "@dougbot/client";
import { linkNotice } from "@dougbot/client/lib/link-check";
import { promiseConflict, promisePhrase, rewritePromise } from "@dougbot/client/lib/promise-check";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { useServer } from "@/lib/server";
import { Icon, Text } from "@/ui";
import { ACT_LINE } from "@/ui/ActLine";
import { useColors } from "../shared/hooks";

function Action({
  label,
  onPress,
  strong,
  hint,
}: {
  label: string;
  onPress: () => void;
  strong?: boolean;
  hint?: string;
}) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint={hint}
      hitSlop={10}
      style={({ pressed }) => [styles.action, pressed && styles.pressed]}
    >
      <Text variant="footnote" style={[strong ? styles.strong : null, { color: strong ? c.ink : c.muted }]}>
        {label}
      </Text>
    </Pressable>
  );
}

function Line({
  icon,
  words,
  children,
}: {
  icon: "calendar" | "info" | "check" | "link";
  words: ReactNode;
  children?: ReactNode;
}) {
  const c = useColors();
  return (
    <View style={[styles.bar, { backgroundColor: c.sunken }]} accessibilityLiveRegion="polite">
      <View style={styles.icon}>
        <Icon name={icon} size={16} color={c.ink2} />
      </View>
      <View style={[ACT_LINE.row, styles.line]}>
        {words ? (
          <Text variant="footnote" tone="ink2" style={ACT_LINE.text}>
            {words}
          </Text>
        ) : null}
        {children ? <View style={styles.actions}>{children}</View> : null}
      </View>
    </View>
  );
}

/**
 * The checks a draft gets before it leaves, as the web's (`apps/web/src/chat/SendChecks.tsx`): a deadline that lands
 * on an already full moment of my own day with a quieter one a tap away, and the draft's links as the people here
 * would open them. Null when there is nothing to say, so the field draws no empty banner.
 */
export function useSendChecks({
  orgId,
  channelId,
  draft,
  onDraft,
  links: linksOn,
}: {
  orgId: string;
  channelId: string;
  draft: string;
  onDraft: (next: string) => void;
  links: boolean;
}): ReactNode | null {
  const { t, i18n } = useTranslation();
  const server = useServer();
  const promise = usePromiseCheck(orgId, draft);
  const links = useLinkCheck(orgId, channelId, draft, server ?? null, linksOn);
  const notice = linkNotice(t, links);
  const { found, verdict } = promise;
  const conflict = verdict?.conflict;
  if (!(found && conflict) && !notice) return null;
  const alt = verdict?.alternative ?? null;

  return (
    <>
      {found && conflict ? (
        <Line
          icon="calendar"
          words={`${promiseConflict(t, i18n.language, conflict)}${alt ? "" : ` ${t("promiseCheck.noOffer")}`}`}
        >
          {alt ? (
            <Action
              strong
              label={t("promiseCheck.offer", { when: promisePhrase(found, alt) })}
              hint={t("promiseCheck.offerHint")}
              onPress={() => onDraft(rewritePromise(draft, found, alt))}
            />
          ) : null}
          <Action label={t("promiseCheck.dismiss")} onPress={promise.dismiss} />
        </Line>
      ) : null}
      {notice ? (
        <Line icon={notice.issue ? "info" : notice.open ? "check" : "link"} words={notice.words}>
          {notice.action ? (
            <Action strong label={notice.action} hint={t("promiseCheck.links.testHint")} onPress={links.checkAll} />
          ) : null}
        </Line>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    minHeight: 32,
    marginBottom: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
  },
  icon: { paddingTop: 1 },
  line: { flex: 1, columnGap: 12, rowGap: 2, alignItems: "baseline" },
  actions: { flexDirection: "row", gap: 16 },
  action: { minHeight: 18 },
  strong: { fontWeight: "600" },
  pressed: { opacity: 0.6 },
});
