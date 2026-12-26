import {
  type BrowserTrailStep,
  browserTrailKind,
  browserTrailLines,
  browserTrailPages,
  type ScreenKind,
  type ScreenStep,
} from "@dougbot/client";
import { lowerFirst } from "@dougbot/client/lib/format";
import { formatDuration } from "@dougbot/client/lib/work";
import type { AgentColorName } from "@dougbot/ui/agent/engine";
import type { TFunction } from "i18next";
import { memo, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Icon, PixelOrbit, Text } from "@/ui";
import { stepText } from "../browser/logic";
import { TrailMark, TrailStrip } from "../browser/TrailPixels";
import { useColors, useNow, useWhen } from "../shared/hooks";

/** The pages the list keeps, the latest last: older ones are on the message once the run ends. */
const PAGES = 2;
/** The strip's columns, the latest: past this it would cross the screen. */
const STRIP = 24;

/** A live step as the saved trail has it: when it started (or fallback) and never failed yet. */
const asTrail = (s: ScreenStep, fallback: number): BrowserTrailStep => ({
  tool: s.tool,
  detail: s.detail,
  at: new Date(s.since ?? fallback).toISOString(),
  failed: false,
});

/** The desktop's words where it has them, the browser's otherwise (as the trail card says them). */
function screenT(t: TFunction, screen: ScreenKind) {
  const loose = t as unknown as (keys: string[], options?: Record<string, unknown>) => string;
  return (key: string, options?: Record<string, unknown>) =>
    screen === "browser" ? loose([`browser.${key}`], options) : loose([`${screen}.${key}`, `browser.${key}`], options);
}

/** Isolates the 1 s duration tick to a tiny leaf so the trail, pages, and composer never re-render every second. */
function LiveDuration({ since, stepCount, screen }: { since: number | null; stepCount: number; screen: ScreenKind }) {
  const now = useNow(1000);
  return <DurationText since={since} now={now} stepCount={stepCount} screen={screen} />;
}

function DurationText({
  since,
  now,
  stepCount,
  screen,
}: {
  since: number | null;
  now: number;
  stepCount: number;
  screen: ScreenKind;
}) {
  const { t } = useTranslation();
  const span = since !== null ? Math.max(0, now - since) : 0;
  const summary = screenT(t, screen)("after.summaryNoSite", {
    steps: t("chat.work.steps", { count: stepCount }),
    duration: formatDuration(t, span),
  });
  return (
    <Text variant="footnote" tone="faint" numberOfLines={1} style={styles.summary}>
      {summary}
    </Text>
  );
}

/**
 * Under the agent's screen while watching, "Agora": its work as the browser's trail card lists it after the run
 * (ADR 0040 §7), live. The header carries a pixel column per step in the agent's tones and "N passos · tempo". The
 * steps go by page or app, repeats folded into "×2", and the one running now carries its orbit.
 */
export const LiveTrail = memo(function LiveTrail({
  steps,
  color,
  now,
}: {
  steps: ScreenStep[];
  color: AgentColorName;
  now?: number;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const when = useWhen();
  const fallbackNow = useRef(now ?? Date.now()).current;
  const computed = useMemo(() => {
    if (steps.length === 0) return null;
    const screen: ScreenKind = steps.at(-1)?.screen ?? "browser";
    const trail = steps.map((s) => asTrail(s, fallbackNow));
    const running = new Set(steps.flatMap((s, i) => (s.running ? [trail[i]] : [])));
    const first = trail[0];
    const firstMs = first ? Date.parse(first.at) : null;
    const kinds = trail.slice(-STRIP).map(browserTrailKind);
    const pages = browserTrailPages(trail)
      .slice(-PAGES)
      .map((p) => ({ page: p, lines: browserTrailLines(p.steps) }));
    return { screen, running, firstMs, kinds, pages };
  }, [steps, fallbackNow]);
  if (!computed) return null;
  const { screen, running, firstMs, kinds, pages } = computed;
  const tt = screenT(t, screen);
  return (
    <View style={styles.trail}>
      <View style={styles.head} accessibilityRole="header">
        <Text variant="small" tone="ink" style={styles.semibold}>
          {t("agentComputer.phone.now")}
        </Text>
        <TrailStrip kinds={kinds} color={color} />
        {now === undefined ? (
          <LiveDuration since={firstMs} stepCount={steps.length} screen={screen} />
        ) : (
          <DurationText since={firstMs} now={now} stepCount={steps.length} screen={screen} />
        )}
      </View>
      {pages.map(({ page: p, lines }, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the pages of one run, in order
        <View key={i}>
          <View style={styles.site}>
            <Icon name={screen === "desktop" ? "laptop" : "globe"} size={SITE_ICON} color={c.muted} />
            <Text variant="footnote" tone="ink2" numberOfLines={1} style={[styles.grow, styles.semibold]}>
              {p.host ?? tt("after.noSite")}
              {p.path ? (
                <Text variant="footnote" tone="faint" style={styles.medium}>
                  {p.path}
                </Text>
              ) : null}
            </Text>
            {p.steps[0] ? (
              <Text variant="caption" tone="faint">
                {when.time(p.steps[0].at)}
              </Text>
            ) : null}
          </View>
          {lines.map((line, j) => {
            const [a, b] = line.steps;
            if (!a) return null;
            const live = line.steps.some((s) => running.has(s));
            const said = (s: BrowserTrailStep) => stepText(t, s, screen);
            const text = b ? tt("after.pair", { a: said(a), b: lowerFirst(said(b), i18n.language) }) : said(a);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one page, in order
              <View key={j} style={styles.line}>
                <View style={styles.mark}>
                  {live ? (
                    <PixelOrbit color={color} size={12} />
                  ) : (
                    <TrailMark kind={browserTrailKind(a)} color={color} />
                  )}
                </View>
                <Text
                  variant="footnote"
                  tone={live ? "ink" : "muted"}
                  numberOfLines={1}
                  style={[styles.grow, live && styles.semibold]}
                >
                  {text}
                </Text>
                {line.times > 1 ? (
                  <View style={[styles.times, { backgroundColor: c.plate }]}>
                    <Text variant="caption" tone="ink2" style={styles.timesText}>
                      {tt("after.times", { count: line.times })}
                    </Text>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
});

/** A page's site mark, beside its footnote name. */
const SITE_ICON = 13;

const styles = StyleSheet.create({
  trail: { paddingHorizontal: 16, paddingTop: 8 },
  head: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 28 },
  summary: { marginLeft: "auto", flexShrink: 1, fontVariant: ["tabular-nums"] },
  site: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 30 },
  // A line's mark starts where its page's name does: past the site's mark and the gap.
  line: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28, paddingLeft: SITE_ICON + 8 },
  mark: { width: 18, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  semibold: { fontWeight: "600" },
  medium: { fontWeight: "500" },
  times: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
  timesText: { fontWeight: "600", fontVariant: ["tabular-nums"] },
});
