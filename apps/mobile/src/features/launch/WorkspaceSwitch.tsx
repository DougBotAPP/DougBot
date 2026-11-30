import { switchFrame, WALK } from "@dougbot/ui/motion/doug-walk";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useOrg } from "@/providers/org";
import { Text } from "@/ui";
import { DougWalkStage, type StageBox } from "@/ui/motion/DougWalkStage";
import { useReducedMotion, useTheme } from "@/ui/theme";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";

/** The tile's side on the curtain. */
const TILE = 96;
/** The curtain stays at least this long, so "Switching workspace" can be read; then the Doug flies home and it goes. */
const SWITCH_MIN_MS = 1100;

/**
 * Switching workspaces on the phone (docs/adr/doug-0060-animations.md, addendum 2026-11-29): when the workspace open
 * changes, a curtain over the app says so while the Doug walks out of his tile and back in (`switchFrame`, the web's
 * frames, drawn by `DougWalkStage`), "Switching workspace…" and the workspace's name. Choosing one is instant on the
 * phone, so it shows its minimum, then he flies into his place and it fades.
 */
export function WorkspaceSwitch() {
  const { orgId, orgs } = useOrg();
  const last = useRef(orgId);
  const [note, setNote] = useState<{ name: string; at: number } | null>(null);
  useEffect(() => {
    if (last.current && orgId && last.current !== orgId)
      setNote({ name: orgs.find((o) => o.id === orgId)?.name ?? "", at: Date.now() });
    last.current = orgId;
  }, [orgId, orgs]);
  return note ? <SwitchCurtain key={note.at} name={note.name} onDone={() => setNote(null)} /> : null;
}

function SwitchCurtain({ name, onDone }: { name: string; onDone: () => void }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const reduced = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const tile: StageBox = { x: width / 2 - TILE / 2, y: height * 0.4 - TILE / 2, size: TILE };

  const clock = useSharedValue(0);
  const exitAt = useSharedValue(-1);
  const sent = useSharedValue(false);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLeaving(true), SWITCH_MIN_MS);
    return () => clearTimeout(timer);
  }, []);
  const leave = useSharedValue(false);
  useEffect(() => {
    leave.value = leaving;
  }, [leaving, leave]);
  useFrameCallback((f) => {
    clock.value += f.timeSincePreviousFrame ?? 16;
    if (leave.value && exitAt.value < 0) exitAt.value = clock.value;
  });
  const frame = useDerivedValue(() => switchFrame(clock.value, exitAt.value < 0 ? null : exitAt.value, reduced));
  const done = useRef(onDone);
  done.current = onDone;
  const finish = () => done.current();
  useAnimatedReaction(
    () => frame.value.done,
    (over) => {
      if (!over || sent.value) return;
      sent.value = true;
      scheduleOnRN(finish);
    },
  );
  const stage = useAnimatedStyle(() => ({ opacity: frame.value.stage }));
  const words = useAnimatedStyle(() => ({ opacity: frame.value.stage }));

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={leaving ? "none" : "auto"} accessibilityLiveRegion="polite">
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.bg }, stage]} />
      <SectionErrorBoundary component="DougWalkStage" silent>
        <DougWalkStage frame={frame} tile={tile} />
      </SectionErrorBoundary>
      <Animated.View style={[styles.words, { top: tile.y + TILE + 24 + TILE * WALK.stepHop }, words]}>
        <Text variant="title" style={styles.center}>
          {`${t("mobile.splash.switching")}…`}
        </Text>
        {name ? (
          <Text variant="callout" tone="muted" style={styles.center}>
            {t("mobile.splash.opening", { name })}
          </Text>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  words: { position: "absolute", left: 24, right: 24, alignItems: "center", gap: 4 },
  center: { textAlign: "center" },
});
