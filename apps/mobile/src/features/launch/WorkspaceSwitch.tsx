import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useOrg } from "@/providers/org";
import { Text } from "@/ui";
import { CALM } from "@/ui/calm";
import { DougLogo } from "@/ui/DougLogo";
import { playEntrance, useLightMotion } from "@/ui/motion/light";
import { LIGHT } from "@/ui/motion/light-logic";
import { useTheme } from "@/ui/theme";
import { OrgAvatar } from "../shared/OrgAvatar";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";
import type { SwitchCurtainProps } from "./WorkspaceSwitchCurtain";

/**
 * Switching workspaces on the phone (docs/adr/doug-0060-animations.md, addendum 2026-11-29): expands a translucent
 * Vidro Lima crystal orb from the header badge into the center with the workspace name, then condenses smoothly back
 * onto the header badge. Falls back to the walking curtain (`DougWalkStage`) when Reduce Motion is on or Skia shaders
 * are unavailable. Under `CALM`, `SwitchCurtain` is lazily required only if `!CALM`, avoiding eager Skia/shader load.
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
  if (!note) return null;
  // While the app keeps still (`CALM`), the light switch: no shader, no walk, no frame clock.
  return CALM ? (
    <SwitchLight key={note.at} name={note.name} onDone={() => setNote(null)} />
  ) : (
    <SwitchCurtain key={note.at} name={note.name} onDone={() => setNote(null)} />
  );
}

/** How long the light switch holds the workspace's name before the pages come in. */
const LIGHT_HOLD_MS = 650;
const LIGHT_MARK = 56;
const LIGHT_EASE = Easing.bezier(...LIGHT.ease);

/**
 * Switching workspaces while the app keeps still (docs/adr/doug-0147-mobile-stability-first.md, addendum 2026-12-07):
 * a sheet of the stage's color with the workspace's mark and name fades in, holds a moment so it can be read, then
 * fades as its words rise away and the new workspace's pages come in under it (`playEntrance`). Opacity and a small
 * rise only, on the UI thread.
 */
function SwitchLight({ name, onDone }: { name: string; onDone: () => void }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const org = useOrg().org;
  const light = useLightMotion();
  const { height } = useWindowDimensions();
  const shown = useSharedValue(0);
  const away = useSharedValue(0);
  const [leaving, setLeaving] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const finish = () => done.current();
    shown.value = withTiming(1, { duration: LIGHT.fadeMs, easing: LIGHT_EASE, reduceMotion: ReduceMotion.Never });
    const timer = setTimeout(() => {
      setLeaving(true);
      playEntrance();
      away.value = 1;
      shown.value = withTiming(
        0,
        { duration: LIGHT.enterMs, easing: LIGHT_EASE, reduceMotion: ReduceMotion.Never },
        (finished) => {
          if (finished) scheduleOnRN(finish);
        },
      );
    }, LIGHT_HOLD_MS);
    return () => {
      clearTimeout(timer);
      cancelAnimation(shown);
    };
  }, [shown, away]);
  const sheet = useAnimatedStyle(() => ({ opacity: shown.value }));
  // Its words come up into place, and leave upward.
  const words = useAnimatedStyle(() => ({
    opacity: shown.value,
    transform: [{ translateY: light ? (1 - shown.value) * LIGHT.rise * (away.value ? -1 : 1) : 0 }],
  }));
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={leaving ? "none" : "auto"} accessibilityLiveRegion="polite">
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.bg }, sheet]} />
      <Animated.View style={[styles.lightWords, { top: height * 0.4 - LIGHT_MARK / 2 }, words]}>
        {org?.logo ? <OrgAvatar logo={org.logo} size={LIGHT_MARK} /> : <DougLogo size={LIGHT_MARK} />}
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

let cachedCurtain: ((props: SwitchCurtainProps) => ReturnType<typeof SwitchLight>) | null = null;

function SwitchCurtain({ name, onDone }: { name: string; onDone: () => void }) {
  const { width, height } = useWindowDimensions();
  if (!cachedCurtain) {
    cachedCurtain = (require("./WorkspaceSwitchCurtain") as typeof import("./WorkspaceSwitchCurtain"))
      .SwitchCurtainContent;
  }
  const Curtain = cachedCurtain;
  return (
    <SectionErrorBoundary component="DougWalkStage" silent>
      <Curtain name={name} onDone={onDone} width={width} height={height} />
    </SectionErrorBoundary>
  );
}

const styles = StyleSheet.create({
  lightWords: { position: "absolute", left: 24, right: 24, alignItems: "center", gap: 6 },
  center: { textAlign: "center" },
});
