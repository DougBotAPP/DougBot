import { useLinkCheck, usePromiseCheck } from "@dougbot/client";
import { capitalize } from "@dougbot/client/lib/format";
import { type LinkCheck, linkLabel, linkTrouble } from "@dougbot/client/lib/link-check";
import { promisePhrase, rewritePromise } from "@dougbot/client/lib/promise-check";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { useServer } from "@/lib/server";
import { Icon, Text } from "@/ui";
import { ACT_LINE } from "@/ui/ActLine";
import { useColors } from "../shared/hooks";

const MAX_INTL_CACHE = 16;
const rtfCache = new Map<string, Intl.RelativeTimeFormat>();
const dtfCache = new Map<string, Intl.DateTimeFormat>();

function dayRelativeFormat(locale: string) {
  const key = locale || "default";
  let fmt = rtfCache.get(key);
  if (!fmt) {
    if (rtfCache.size >= MAX_INTL_CACHE) rtfCache.clear();
    fmt = new Intl.RelativeTimeFormat(locale || undefined, { numeric: "auto" });
    rtfCache.set(key, fmt);
  }
  return fmt;
}

function dayDateFormat(locale: string, withDay: boolean) {
  const key = `${locale || "default"}|${withDay ? "d" : "w"}`;
  let fmt = dtfCache.get(key);
  if (!fmt) {
    if (dtfCache.size >= MAX_INTL_CACHE) dtfCache.clear();
    fmt = new Intl.DateTimeFormat(
      locale || undefined,
      withDay ? { weekday: "long", day: "numeric" } : { weekday: "long" },
    );
    dtfCache.set(key, fmt);
  }
  return fmt;
}

function dayName(day: string, locale: string) {
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const d = new Date(`${day}T12:00:00`);
  const diff = Math.round((d.getTime() - start.getTime()) / 86_400_000);
  const said =
    diff >= 0 && diff <= 1 ? dayRelativeFormat(locale).format(diff, "day") : dayDateFormat(locale, diff >= 7).format(d);
  return capitalize(said, locale);
}

function linkLine(t: TFunction, c: LinkCheck) {
  const site = linkLabel(c.url);
  if (c.verdict === "asks_access" && c.blocked) return t("promiseCheck.links.blocked", { count: c.blocked });
  if (c.verdict === "asks_access") return t("promiseCheck.links.asksAccess", { site });
  if (c.verdict === "broken") return t("promiseCheck.links.broken", { site });
  return t("promiseCheck.links.unchecked", { site });
}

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
  const trouble = linkTrouble(links.results);
  const asked = links.results.length > 0 && links.pending.length === 0;
  const showLinks = linksOn && links.links.length > 0 && (trouble.length > 0 || links.pending.length > 0 || asked);
  const { found, verdict } = promise;
  const conflict = verdict?.conflict;
  if (!(found && conflict) && !showLinks) return null;
  const alt = verdict?.alternative ?? null;

  return (
    <>
      {found && conflict ? (
        <Line
          icon="calendar"
          words={`${
            conflict.kind === "busy_day"
              ? t("promiseCheck.busy", {
                  day: dayName(conflict.day, i18n.language),
                  count: conflict.tasks + conflict.cards + conflict.meetings,
                })
              : conflict.title
                ? t("promiseCheck.meeting", { title: conflict.title, until: conflict.until })
                : t("promiseCheck.meetingPrivate", { until: conflict.until })
          }${alt ? "" : ` ${t("promiseCheck.noOffer")}`}`}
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
      {showLinks ? (
        <Line
          icon={trouble.length > 0 ? "info" : asked ? "check" : "link"}
          words={
            trouble.length > 0
              ? linkLine(t, trouble[0] as LinkCheck)
              : links.checking
                ? t("promiseCheck.links.checking")
                : links.failed
                  ? t("promiseCheck.links.failed")
                  : asked
                    ? t("promiseCheck.links.allOpen", { count: links.results.length })
                    : null
          }
        >
          {links.pending.length > 0 && !links.checking ? (
            <Action
              strong
              label={
                links.failed
                  ? t("promiseCheck.links.retry")
                  : t("promiseCheck.links.test", { count: links.pending.length })
              }
              hint={t("promiseCheck.links.testHint")}
              onPress={links.checkAll}
            />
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
