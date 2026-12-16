import { type Routine, useRoutineById } from "@dougbot/client";
import { routineDelivery, routineStamp } from "@dougbot/client/lib/routine-delivery";
import type { ROUTINE_REPORT_SECTIONS, RoutineMetric, RoutineReportParts } from "@dougbot/client/lib/routines";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { Button, CARD_PAD, Icon, type IconName, Text, TOOL_H, useTheme } from "@/ui";
import { useOpenMotion } from "@/ui/motion/light";
import { router } from "@/ui/navigation";
import { routineHref } from "../links/logic";
import { useRoutineControls, useWhenText } from "../routines/hooks";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { MessageText } from "./MessageText";

/** Each list's mark: what it checked, what is missing, what comes next. */
const SECTION_MARK: Record<(typeof ROUTINE_REPORT_SECTIONS)[number], IconName> = {
  checked: "check",
  missing: "clock",
  next: "right",
};

export function RoutineReportCard({
  routineId,
  name,
  parts,
  text,
  opening = "",
  files,
}: {
  routineId: string;
  name: string;
  parts: RoutineReportParts;
  /** The report's words the card opens on demand: all of them, or what comes after the ones said above it. */
  text: string;
  /** Its opening words stand above the card, as its agent's message: with nothing new they are the one line. */
  opening?: string;
  files?: ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const routine = useRoutineById(useOrgId(), routineId).data ?? null;
  const reveal = useOpenMotion().slide;
  const [open, setOpen] = useState(false);
  const { kind, sections, timeline, headline, blocked } = routineDelivery(parts, opening, Boolean(files));
  const [expanded, setExpanded] = useState<Partial<Record<(typeof ROUTINE_REPORT_SECTIONS)[number], boolean>>>({});
  const title = routine?.name.trim() || name;
  const mark: Record<(typeof ROUTINE_REPORT_SECTIONS)[number], string> = {
    checked: colors.greenText,
    missing: colors.warn,
    next: colors.inkMuted,
  };
  const full =
    text.trim() && text.trim() !== headline ? (
      <Pressable
        onPress={() => setOpen((o) => !o)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={6}
        style={styles.toggle}
      >
        <Text variant="subhead" style={styles.strong}>
          {open
            ? t("channel.routineCard.hideFull")
            : kind === "quiet"
              ? t("channel.routineCard.details")
              : t("channel.routineCard.full")}
        </Text>
      </Pressable>
    ) : null;
  const fullText = open ? (
    <View style={[styles.report, { borderTopColor: colors.line }]}>
      <MessageText body={text} />
    </View>
  ) : null;
  const frame = [styles.card, { backgroundColor: colors.raised, borderColor: colors.glassEdge }];
  const details = routine ? (
    <Pressable
      onPress={() => router.push(routineHref(routineId))}
      accessibilityRole="link"
      hitSlop={6}
      style={styles.toggle}
    >
      <Text variant="subhead" style={styles.strong}>
        {t("channel.routineCard.open")}
      </Text>
      <Icon name="right" size={14} color={colors.inkMuted} />
    </Pressable>
  ) : null;

  const quiet = kind === "quiet";
  const follow = kind === "followUp";
  return (
    <View style={quiet ? styles.quiet : frame}>
      <Head title={title} routine={routine} routineId={routineId} quiet={quiet} />
      {blocked ? (
        <View style={[styles.blocked, { backgroundColor: colors.warnSoft }]}>
          <Icon name="info" size={20} color={colors.warn} />
          <Text variant="title" style={styles.grow}>
            {blocked}
          </Text>
        </View>
      ) : null}
      {files}
      {!quiet && parts.metrics.length ? <Metrics metrics={parts.metrics} /> : null}
      {headline ? (
        <Text variant={kind === "summary" ? "title2" : "callout"} style={styles.strong}>
          {headline}
        </Text>
      ) : null}
      {timeline ? (
        <View>
          {timeline.events.map(({ time, title }, i) => (
            <View key={time + title} style={styles.event}>
              <Text variant="subhead" style={styles.time}>
                {time}
              </Text>
              <View style={styles.track}>
                {i > 0 ? <View style={[styles.rail, { backgroundColor: colors.line, top: 0, height: 8 }]} /> : null}
                {i < timeline.events.length - 1 ? (
                  <View style={[styles.rail, { backgroundColor: colors.line, top: 8 }]} />
                ) : null}
                <View style={[styles.dot, { backgroundColor: colors.greenText }]} />
              </View>
              <Text variant="callout" style={[styles.grow, i < timeline.events.length - 1 && styles.eventTitle]}>
                {title}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {!quiet
        ? sections.map(({ key: k, items, hidden }) => (
            <View
              key={k}
              style={follow && k !== "next" ? [styles.group, { backgroundColor: colors.sunken }] : styles.part}
            >
              {follow && k !== "next" ? (
                <Text variant="display2" style={{ color: mark[k] }}>
                  {items.length}
                </Text>
              ) : null}
              <Animated.View layout={hidden ? reveal : undefined} style={styles.part}>
                <View style={styles.label}>
                  {follow && k !== "next" ? null : <Icon name={SECTION_MARK[k]} size={16} color={mark[k]} />}
                  <Text variant="subhead" style={styles.strong}>
                    {t(`channel.routineCard.${k}`)}
                  </Text>
                </View>
                {items.slice(0, expanded[k] ? undefined : items.length - hidden).map((item) => (
                  <Text key={item} variant="subhead" tone="ink2">
                    {item}
                  </Text>
                ))}
                {hidden ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: Boolean(expanded[k]) }}
                    style={styles.toggle}
                    onPress={() => setExpanded((old) => ({ ...old, [k]: !old[k] }))}
                  >
                    <Text variant="subhead" style={styles.strong}>
                      {expanded[k] ? t("folded.less") : `${t("channel.long.more")} (${hidden})`}
                    </Text>
                  </Pressable>
                ) : null}
              </Animated.View>
            </View>
          ))
        : null}
      {!quiet && routine?.createdByUserId ? <Why routine={routine} /> : null}
      {full || details ? (
        <View style={styles.acts}>
          {full}
          {details}
          {!quiet && routine?.canManage && routine.active ? <PauseButton routine={routine} /> : null}
        </View>
      ) : null}
      {fullText}
    </View>
  );
}

/** The leading figure gets its own line. */
function Metrics({ metrics }: { metrics: RoutineMetric[] }) {
  const { colors } = useTheme();
  const tone = { good: "ok", bad: "danger" } as const;
  return (
    <View style={styles.metrics}>
      {metrics.map((m, i) => (
        <View
          key={m.label + m.value}
          style={i === 0 ? styles.hero : [styles.metric, { backgroundColor: colors.sunken }]}
          accessible
          accessibilityLabel={[m.label, m.value, m.note].filter(Boolean).join(", ")}
        >
          <Text variant="caption" tone="muted">
            {m.label}
          </Text>
          <Text
            variant={i === 0 && m.value.length < 14 ? "display" : m.value.length > 16 ? "callout" : "title2"}
            style={styles.value}
          >
            {m.value}
          </Text>
          {m.note ? (
            <Text variant="caption" tone={m.tone ? tone[m.tone] : "muted"}>
              {m.note}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

/** The routine's mark, what it is about and when it runs. */
function Head({
  title,
  routine,
  routineId,
  quiet,
}: {
  routineId: string;
  quiet: boolean;
  title: string;
  routine: Routine | null;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const when = useWhenText(routine?.trigger.type === "email");
  return (
    <View style={styles.head}>
      <View style={styles.markLine}>
        <Svg width={18} height={18} viewBox="0 0 19 19" accessible={false}>
          <Path d={routineStamp(routineId)} fill={quiet ? colors.inkMuted : colors.greenText} />
        </Svg>
      </View>
      <View style={styles.grow}>
        <Text variant="callout" style={styles.title}>
          {title}
        </Text>
        {routine && (!quiet || routine.state === "paused") ? (
          <Text variant="footnote" tone="muted">
            {routine.state === "paused" ? `${t("routines.paused")} · ` : ""}
            {when(routine)}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** Why it came: who set it up, and when. */
function Why({ routine }: { routine: Routine }) {
  const { t, i18n } = useTranslation();
  const meId = useMeId();
  const dir = useDirectory();
  const by = routine.createdByUserId;
  if (!by) return null;
  const date = new Date(routine.createdAt).toLocaleDateString(i18n.language, { day: "numeric", month: "short" });
  return (
    <Text variant="footnote" tone="muted">
      {by === meId
        ? t("channel.routineCard.whyYou", { date })
        : t("channel.routineCard.whyOther", { date, name: dir.nameOf({ type: "person", id: by }) })}
    </Text>
  );
}

function PauseButton({ routine }: { routine: Routine }) {
  const { t } = useTranslation();
  const controls = useRoutineControls(routine);
  return (
    <Button
      variant="ghost"
      size="sm"
      label={t("channel.routineCard.pause")}
      loading={controls.action.isPending}
      onPress={() => controls.setActive(false)}
    />
  );
}

const styles = StyleSheet.create({
  card: { gap: 12, padding: CARD_PAD, borderRadius: 22, borderWidth: 1, alignSelf: "stretch" },
  quiet: { gap: 4, flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  head: { flexShrink: 1, flexGrow: 1, flexBasis: "auto", flexDirection: "row", gap: 8, alignItems: "flex-start" },
  // The mark in the middle of the title's first line.
  markLine: { height: 22, justifyContent: "center" },
  grow: { flex: 1, minWidth: 0 },
  title: { fontWeight: "650" as "600" },
  strong: { fontWeight: "600" },
  metrics: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  hero: { flexBasis: "100%", gap: 4, paddingVertical: 8 },
  metric: { flexBasis: 92, flexGrow: 1, minWidth: 0, gap: 4, padding: 12, borderRadius: 12 },
  value: { fontWeight: "700" },
  part: { gap: 4, flexShrink: 1 },
  group: { flexDirection: "row", alignItems: "flex-start", gap: 16, padding: 12, borderRadius: 12 },
  label: { flexDirection: "row", alignItems: "center", gap: 8 },
  blocked: { flexDirection: "row", gap: 12, padding: 16, borderRadius: 12 },
  eventTitle: { paddingBottom: 16 },
  event: { flexDirection: "row", gap: 12, alignItems: "stretch" },
  time: { width: 64, fontWeight: "700", textAlign: "right" },
  track: { width: 8, alignItems: "center", paddingTop: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  rail: { position: "absolute", width: 2, height: "100%" },
  acts: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 16, rowGap: 4 },
  toggle: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: TOOL_H },
  report: { borderTopWidth: 1, paddingTop: 12 },
});
