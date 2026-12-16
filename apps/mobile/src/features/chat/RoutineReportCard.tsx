import { type Routine, useRoutineById } from "@dougbot/client";
import { metricTexture, reportSubject, routineDelivery, routineStamp } from "@dougbot/client/lib/routine-delivery";
import type { ROUTINE_REPORT_SECTIONS, RoutineMetric, RoutineReportParts } from "@dougbot/client/lib/routines";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { Button, CARD_PAD, Icon, type IconName, Text, TOOL_H, useTheme } from "@/ui";
import { glassLook } from "@/ui/glass-look";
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
  const { colors, scheme } = useTheme();
  const routine = useRoutineById(useOrgId(), routineId).data ?? null;
  const reveal = useOpenMotion().slide;
  const [open, setOpen] = useState(false);
  const { kind, sections, timeline, headline, blocked } = routineDelivery(parts, opening, Boolean(files));
  const [expanded, setExpanded] = useState<Partial<Record<(typeof ROUTINE_REPORT_SECTIONS)[number], boolean>>>({});
  const title = routine?.name.trim() || name;
  const [allEvents, setAllEvents] = useState(false);
  const look = glassLook(scheme, "card");
  const signal = glassLook(scheme, "green");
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
  const frame = [styles.card, { backgroundColor: look.solid, ...look.rim }];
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
    <View style={[frame, quiet && styles.quiet]}>
      <Head title={title} routine={routine} routineId={routineId} quiet={quiet} />
      {blocked ? (
        <View style={[styles.blocked, { backgroundColor: signal.solid }]}>
          <Icon name="info" size={24} color={signal.ink} />
          <Text variant="title2" style={[styles.reason, { color: signal.ink }]}>
            {blocked}
          </Text>
        </View>
      ) : null}
      {files}
      {!quiet && kind !== "alert" && parts.metrics.length ? (
        <Metrics metrics={parts.metrics} lead={kind === "numbers"} />
      ) : null}
      {headline ? (
        kind === "summary" ? (
          <View style={styles.summary}>
            <Text variant="display" style={styles.center}>
              {headline}
            </Text>
            <View style={styles.label}>
              {[-1, 0, 1].map((n) => (
                <View key={n} style={[styles.diamond, { backgroundColor: n ? colors.line : colors.greenText }]} />
              ))}
            </View>
          </View>
        ) : (
          <Text variant="callout" style={styles.strong}>
            {headline}
          </Text>
        )
      ) : null}
      {timeline ? (
        <Animated.View layout={reveal}>
          {timeline.events.slice(0, allEvents ? undefined : 3).map(({ time, title }, i, events) => (
            <View key={time + title} style={styles.event}>
              <View style={styles.track}>
                {i > 0 ? <View style={[styles.rail, { backgroundColor: colors.line, top: 0, height: 12 }]} /> : null}
                {i < events.length - 1 ? (
                  <View style={[styles.rail, { backgroundColor: colors.line, top: 12 }]} />
                ) : null}
                <View style={[styles.dot, { backgroundColor: colors.greenText }]} />
              </View>
              <View style={[styles.grow, i < events.length - 1 && styles.eventTitle]}>
                <Text variant="display2" style={{ color: colors.greenText }}>
                  {time}
                </Text>
                <Observation line={title} />
              </View>
            </View>
          ))}
          {timeline.events.length > 3 ? (
            <More open={allEvents} hidden={timeline.events.length - 3} toggle={() => setAllEvents(!allEvents)} />
          ) : null}
        </Animated.View>
      ) : null}
      {sections.length ? (
        <View style={styles.parts}>
          {sections.map(({ key: k, items, hidden }, i) => {
            const focus = follow && k === "missing";
            const folded = hidden === items.length;
            const toggle = () => setExpanded((old) => ({ ...old, [k]: !old[k] }));
            const label = (
              <>
                <Icon name={SECTION_MARK[k]} size={16} color={colors.greenText} />
                <Text variant="subhead" style={styles.strong} tone={folded ? "ink2" : "ink"}>
                  {t(`channel.routineCard.${k}`)}
                  {folded ? ` (${items.length})` : ""}
                </Text>
              </>
            );
            return (
              <Animated.View
                key={k}
                layout={hidden ? reveal : undefined}
                style={[styles.part, i > 0 && [styles.rule, { borderTopColor: colors.line }]]}
              >
                {focus ? (
                  <View style={styles.label}>
                    <Text variant="display" style={[styles.big, { color: colors.greenText }]}>
                      {items.length}
                    </Text>
                    <Text variant="title">
                      {t(items.length === 1 ? "channel.routineCard.onePending" : "channel.routineCard.pending")}
                    </Text>
                  </View>
                ) : folded ? (
                  <Pressable
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: Boolean(expanded[k]) }}
                    onPress={toggle}
                    style={[styles.label, styles.fold]}
                  >
                    {label}
                    <View style={styles.grow} />
                    <View style={expanded[k] ? styles.up : undefined}>
                      <Icon name="chev" size={16} color={colors.ink2} />
                    </View>
                  </Pressable>
                ) : (
                  <View style={styles.label}>{label}</View>
                )}
                {items.slice(0, expanded[k] ? undefined : items.length - hidden).map((item) => (
                  <Observation key={item} line={item} focus={focus} />
                ))}
                {hidden && !folded ? <More open={Boolean(expanded[k])} hidden={hidden} toggle={toggle} /> : null}
              </Animated.View>
            );
          })}
        </View>
      ) : null}
      {kind === "alert" && parts.metrics.length > 0 ? <Metrics metrics={parts.metrics} lead={false} /> : null}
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

function Observation({ line, focus = false }: { line: string; focus?: boolean }) {
  const subject = reportSubject(line);
  const variant = focus ? "callout" : "subhead";
  return (
    <Text variant={variant} tone={focus ? "ink" : "ink2"}>
      {subject ? (
        <Text variant={variant} style={styles.strong}>
          {subject}
        </Text>
      ) : null}
      {line.slice(subject.length)}
    </Text>
  );
}

function More({ open, hidden, toggle }: { open: boolean; hidden: number; toggle: () => void }) {
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      hitSlop={6}
      style={styles.toggle}
      onPress={toggle}
    >
      <Text variant="subhead" style={styles.strong}>
        {open ? t("folded.less") : `${t("channel.long.more")} (${hidden})`}
      </Text>
      <View style={open ? styles.up : undefined}>
        <Icon name="chev" size={14} />
      </View>
    </Pressable>
  );
}

function Metrics({ metrics, lead }: { metrics: RoutineMetric[]; lead: boolean }) {
  const { colors } = useTheme();
  return (
    <View style={styles.metrics}>
      {metrics.map((m, i) => {
        const hero = lead && i === 0;
        const long = m.value.length > 13;
        return (
          <View
            key={m.label + m.value}
            style={[
              styles.metric,
              !lead && styles.pair,
              long && styles.wide,
              hero && [styles.hero, { borderColor: colors.line }],
            ]}
            accessible
            accessibilityLabel={[m.label, m.value, m.note].filter(Boolean).join(", ")}
          >
            {hero && m.value.length < 12 ? (
              <View style={styles.texture}>
                <Svg width="100%" height="100%" viewBox="0 0 144 80" accessible={false}>
                  <Path d={metricTexture} fill={colors.greenText} />
                </Svg>
              </View>
            ) : null}
            <Text variant="caption" tone="ink2">
              {m.label}
            </Text>
            <Text
              variant={long ? "callout" : hero ? "display" : "title"}
              style={[styles.value, hero && m.value.length < 12 && styles.big]}
            >
              {m.value}
            </Text>
            {m.note ? (
              <Text
                variant="caption"
                tone="ink2"
                style={[m.tone && styles.strong, m.tone === "good" && { color: colors.greenText }]}
              >
                {m.note}
              </Text>
            ) : null}
          </View>
        );
      })}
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
  const stamp = routineStamp(routineId);
  const when = useWhenText(routine?.trigger.type === "email");
  return (
    <View style={styles.head}>
      <View style={[styles.markLine, { backgroundColor: stamp.lime ? colors.green : "#DADBD7" }]}>
        <Svg width={40} height={40} viewBox="0 0 40 40" accessible={false}>
          <Path d={stamp.path} fill={colors.greenInk} />
        </Svg>
      </View>
      <View style={[quiet ? styles.quietName : styles.name, title.length > 32 && styles.wide]}>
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
  card: { gap: 16, padding: CARD_PAD, borderRadius: 24, borderWidth: 1, alignSelf: "stretch" },
  quiet: { alignSelf: "flex-start", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 20, gap: 8 },
  head: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 },
  markLine: { borderRadius: 12 },
  quietName: { flexShrink: 1 },
  name: { flexShrink: 1, flexGrow: 1, flexBasis: 128, minWidth: 0 },
  grow: { flex: 1, minWidth: 0 },
  title: { fontWeight: "700" },
  strong: { fontWeight: "600" },
  metrics: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  metric: { flexBasis: 84, flexGrow: 1, minWidth: 0, gap: 4 },
  pair: { flexBasis: "45%" },
  wide: { flexBasis: "100%" },
  hero: { flexBasis: "100%", paddingVertical: 16, borderTopWidth: 1, borderBottomWidth: 1 },
  texture: { position: "absolute", right: 0, width: "36%", top: 0, bottom: 0, opacity: 0.42 },
  big: { fontSize: 36, lineHeight: 42 },
  reason: { fontSize: 19, lineHeight: 24 },
  value: { fontWeight: "700" },
  summary: { alignItems: "center", gap: 16, paddingVertical: 8 },
  center: { textAlign: "center" },
  diamond: { width: 8, height: 8, transform: [{ rotate: "45deg" }] },
  parts: { gap: 8 },
  part: { gap: 8 },
  rule: { borderTopWidth: 1, paddingTop: 8 },
  label: { flexDirection: "row", alignItems: "center", gap: 8 },
  fold: { minHeight: TOOL_H },
  up: { transform: [{ rotate: "180deg" }] },
  blocked: { gap: 8, padding: CARD_PAD, borderRadius: 12 },
  eventTitle: { paddingBottom: 16 },
  event: { flexDirection: "row", gap: 12, alignItems: "stretch" },
  track: { width: 8, alignItems: "center", paddingTop: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  rail: { position: "absolute", width: 2, height: "100%" },
  acts: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 16, rowGap: 4 },
  toggle: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: TOOL_H },
  report: { borderTopWidth: 1, paddingTop: 12 },
});
