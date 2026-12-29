import { type Message, type StrategyView, useAgentActions, useStrategies } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { lowerFirst } from "@dougbot/client/lib/format";
import {
  changedParts,
  hasComparison,
  liveStrategy,
  mayActOnSwap,
  type StrategySwap,
  strategyCardsOf,
  strategyTimeline,
  swapAct,
  swapLook,
  swapState,
  swapWords,
} from "@dougbot/client/lib/strategy";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { ACT_LINE, Button, CARD_PAD, Icon, Text, useToast } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { useOpenMotion } from "@/ui/motion/light";
import { useColors, useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { useCardTop } from "./look";

/**
 * A client's strategy in the conversation (docs/adr/doug-0173-strategy-in-force.md), as on the web and in every mode:
 * the swap an agent made because a person decided it, and what holds now when someone asks.
 */
export const StrategyCards = memo(function StrategyCards({ message }: { message: Message }) {
  const { swaps, views } = useMemo(() => strategyCardsOf(message), [message]);
  if (swaps.length + views.length === 0) return null;
  return <Cards message={message} swaps={swaps} views={views} />;
});

const Cards = memo(function Cards({
  message,
  swaps,
  views,
}: {
  message: Message;
  swaps: StrategySwap[];
  views: StrategyView[];
}) {
  const live = useStrategies(useOrgId()).data;
  const cardTop = useCardTop();
  return (
    <View style={[styles.cards, cardTop]}>
      {swaps.map((swap) => (
        <SwapCard key={swap.action.id} swap={swap} live={live} channelId={message.channelId} />
      ))}
      {views.map((v) => (
        <TimelineCard key={v.key} view={liveStrategy(v, live)} />
      ))}
    </View>
  );
});

/** A swap just made slides in once; one read again later just stands there. */
const FRESH_MS = 10_000;

const SwapCard = memo(function SwapCard({
  swap,
  live,
  channelId,
}: {
  swap: StrategySwap;
  live?: StrategyView[];
  channelId: string;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const meId = useMeId();
  const dir = useDirectory();
  const toast = useToast();
  const motion = useOpenMotion();
  const actions = useAgentActions(useOrgId(), channelId);
  const [open, setOpen] = useState(false);
  const [fresh] = useState(() => Date.now() - Date.parse(swap.action.createdAt) < FRESH_MS);
  const { action, change } = swap;
  const state = swapState(swap, live);
  const undone = state.kind === "undone";
  const words = swapWords(t, i18n.language, swap, state, {
    viewerId: meId,
    undoneBy:
      action.undoneByUserId && action.undoneByUserId === meId
        ? t("agentActions.you")
        : dir.nameOf({ type: "user", id: action.undoneByUserId }) || t("mobile.chat.someone"),
  });
  const act = mayActOnSwap(swap, meId, dir.agentById.get(action.agentId)) ? swapAct(swap, state) : null;
  const button = act ? (
    <Button
      variant="secondary"
      size="card"
      label={t(act === "undo" ? "agentActions.undo" : "strategyCard.redo")}
      loading={actions.undo.isPending || actions.redo.isPending}
      onPress={() => actions[act].mutate(action.id, { onError: (e) => toast({ title: errorText(t, e), icon: "x" }) })}
    />
  ) : null;

  if (swapLook(change) === "parts")
    return (
      <GlassCard style={styles.compact}>
        <View style={[ACT_LINE.row, styles.compactLine]}>
          <View style={ACT_LINE.text}>
            <Text variant="caption" tone="faint">
              {change.about}
              {state.kind === "now" ? "" : `, ${lowerFirst(undone ? words.title : words.after, i18n.language)}`}
            </Text>
            {changedParts(change).map((p) => {
              const [was, is] = [p.before ?? t("strategyCard.wasNone"), p.after ?? t("strategyCard.gone")];
              return (
                <View key={p.label} style={styles.part}>
                  <Text variant="small" tone="ink">
                    {p.label}
                  </Text>
                  <Text variant="small" tone={undone ? "ink" : "faint"} style={undone ? styles.bold : styles.struck}>
                    {was}
                  </Text>
                  <View style={undone ? styles.sidewaysBack : styles.sideways}>
                    <Icon name="down" size={14} color={state.kind === "past" ? c.faint : c.greenText} />
                  </View>
                  <Text
                    variant="small"
                    tone={undone ? "faint" : "ink"}
                    style={undone ? styles.struck : [styles.bold, state.kind === "now" && { color: c.greenText }]}
                  >
                    {is}
                  </Text>
                </View>
              );
            })}
          </View>
          {button}
        </View>
        {words.why ? (
          <Text variant="small" tone="muted" style={styles.compactWhy}>
            {words.why}
          </Text>
        ) : null}
      </GlassCard>
    );

  const side = (which: "old" | "new", label: string, headline: string) => {
    const lit = which === "new" ? state.kind === "now" : undone;
    const struck = which === "new" ? undone : !undone;
    return (
      <View
        style={[
          styles.side,
          change.previous && styles.sideArrow,
          { backgroundColor: lit ? c.chosen : c.plateSoft, borderColor: lit ? c.greenGlow : "transparent" },
        ]}
      >
        <Text variant="caption" tone="faint" style={lit && { color: c.greenText }}>
          {label}
        </Text>
        <Text
          variant={struck ? "body" : "title"}
          tone={struck ? "faint" : "ink"}
          style={struck ? styles.struck : undefined}
        >
          {headline}
        </Text>
      </View>
    );
  };
  return (
    <GlassCard radius={24}>
      <View style={styles.head}>
        <Text variant="small" tone="ink" style={styles.bold}>
          {words.title}
        </Text>
        <Text variant="small" tone="muted">
          {change.about}
        </Text>
      </View>
      <Animated.View style={styles.swap} entering={fresh ? motion.rise : undefined}>
        {change.previous ? side("old", words.before, change.previous.headline) : null}
        {change.previous ? (
          // No height of its own: it stands on the line between the two blocks.
          <View style={styles.seam} pointerEvents="none">
            <View
              style={[
                styles.arrow,
                { backgroundColor: state.kind === "past" ? c.raised2 : c.green, borderColor: c.raised },
                undone && styles.back,
              ]}
            >
              <Icon name="down" size={16} color={state.kind === "past" ? c.muted : c.greenInk} />
            </View>
          </View>
        ) : null}
        {side("new", words.after, change.headline)}
      </Animated.View>
      {words.why ? (
        <Text variant="small" tone="muted" style={styles.why}>
          {words.why}
        </Text>
      ) : null}
      {open ? (
        <Animated.View style={styles.diff} entering={motion.in}>
          {change.parts.map((p) => (
            <View key={p.label} style={[styles.diffRow, { borderTopColor: c.line2 }]}>
              <Text variant="caption" tone="faint">
                {p.label}
              </Text>
              {!change.previous || p.before === p.after ? (
                <Text variant="small" tone="ink2">
                  {change.previous ? t("strategyCard.same", { value: p.after ?? "" }) : p.after}
                </Text>
              ) : (
                <View style={styles.diffValues}>
                  <Text variant="small" tone="faint" style={[styles.half, p.before ? styles.struck : undefined]}>
                    {p.before ?? t("strategyCard.wasNone")}
                  </Text>
                  <Text
                    variant="small"
                    tone={p.after ? "ink" : "faint"}
                    style={[styles.half, p.after ? [styles.bold, { color: c.greenText }] : undefined]}
                  >
                    {p.after ?? t("strategyCard.gone")}
                  </Text>
                </View>
              )}
            </View>
          ))}
        </Animated.View>
      ) : null}
      {words.foot || button || hasComparison(change) ? (
        <View style={[styles.foot, { borderTopColor: c.line2 }]}>
          {words.foot ? (
            <Text variant="caption" tone="faint">
              {words.foot}
            </Text>
          ) : null}
          {button || hasComparison(change) ? (
            <View style={styles.acts}>
              {hasComparison(change) ? (
                <Button
                  variant="secondary"
                  size="card"
                  label={t(open ? "strategyCard.close" : change.previous ? "strategyCard.see" : "strategyCard.details")}
                  onPress={() => setOpen(!open)}
                />
              ) : null}
              {button}
            </View>
          ) : null}
        </View>
      ) : null}
    </GlassCard>
  );
});

/** "Qual está valendo?": the one in force with its details, then the ones before, each with why it left. */
const TimelineCard = memo(function TimelineCard({ view }: { view: StrategyView }) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const entries = useMemo(() => strategyTimeline(t, i18n.language, view), [t, i18n.language, view]);
  return (
    <GlassCard radius={24}>
      <View style={styles.head}>
        <Text variant="small" tone="ink" style={styles.bold}>
          {view.about}
        </Text>
        {view.current ? null : (
          <Text variant="small" tone="muted">
            {t("strategyCard.none")}
          </Text>
        )}
      </View>
      <View style={styles.time}>
        {entries.map((e, i) => (
          <View key={e.id} style={styles.entry}>
            <View style={styles.rail}>
              <View
                style={[
                  styles.dot,
                  e.now ? { backgroundColor: c.greenText } : { borderColor: c.faint, borderWidth: 1.5 },
                ]}
              />
              {i < entries.length - 1 ? <View style={[styles.thread, { backgroundColor: c.lineStrong }]} /> : null}
            </View>
            <View style={styles.entryWords}>
              <Text variant="caption" tone="faint" style={e.now && { color: c.greenText }}>
                {e.when}
              </Text>
              <Text variant={e.now ? "title" : "small"} tone={e.now ? "ink" : "ink2"}>
                {e.headline}
              </Text>
              {e.parts.map((p) => (
                <Text key={p.label} variant="small" tone="ink2">
                  <Text variant="small" tone="faint">
                    {`${p.label}: `}
                  </Text>
                  {p.value}
                </Text>
              ))}
              {e.why ? (
                <Text variant="caption" tone="faint">
                  {e.why}
                </Text>
              ) : null}
            </View>
          </View>
        ))}
      </View>
    </GlassCard>
  );
});

const styles = StyleSheet.create({
  cards: { gap: 8, maxWidth: 520 },
  bold: { fontWeight: "600" },
  struck: { textDecorationLine: "line-through" },
  head: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    columnGap: 12,
    paddingHorizontal: CARD_PAD,
    paddingTop: 16,
  },
  swap: { padding: 12 },
  side: { borderRadius: 14, borderWidth: 1, paddingVertical: 12, paddingHorizontal: 16, gap: 2 },
  // Its words stop before the arrow (32 wide, 28 from the card's edge).
  sideArrow: { paddingRight: 56 },
  seam: { height: 8, zIndex: 1 },
  arrow: {
    position: "absolute",
    right: 16,
    top: -14,
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  back: { transform: [{ rotate: "180deg" }] },
  why: { paddingHorizontal: CARD_PAD, paddingBottom: 16 },
  diff: { paddingHorizontal: CARD_PAD, paddingBottom: 8 },
  diffRow: { paddingVertical: 10, gap: 2, borderTopWidth: StyleSheet.hairlineWidth },
  diffValues: { flexDirection: "row", gap: 12 },
  half: { flex: 1, minWidth: 0 },
  // Who decided over the buttons: beside two buttons the words would wrap into a sliver on a phone.
  foot: {
    gap: 8,
    paddingVertical: 12,
    paddingLeft: CARD_PAD,
    paddingRight: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  acts: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  compact: { alignSelf: "flex-start", maxWidth: "100%" },
  compactLine: { alignItems: "center", gap: 12, paddingVertical: 12, paddingLeft: 16, paddingRight: 12 },
  compactWhy: { paddingHorizontal: 16, paddingBottom: 12 },
  part: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8 },
  sideways: { transform: [{ rotate: "-90deg" }] },
  sidewaysBack: { transform: [{ rotate: "90deg" }] },
  time: { paddingHorizontal: CARD_PAD, paddingTop: 12 },
  entry: { flexDirection: "row", gap: 14 },
  rail: { width: 12, alignItems: "center" },
  dot: { width: 12, height: 12, borderRadius: 6, marginTop: 2 },
  thread: { width: 1, flex: 1, marginTop: 4, marginBottom: 2 },
  entryWords: { flex: 1, minWidth: 0, gap: 2, paddingBottom: 18 },
});
