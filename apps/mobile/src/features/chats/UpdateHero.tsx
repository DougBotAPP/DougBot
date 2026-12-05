import { useRequestServerUpdate } from "@dougbot/client";
import { plainRunWords } from "@dougbot/client/lib/server-outdated";
import { LinearGradient } from "expo-linear-gradient";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn, type SharedValue, useAnimatedStyle, useDerivedValue } from "react-native-reanimated";
import { DB_FONTES } from "@/brand/tokens";
import { openLink } from "@/lib/open-link";
import { haptics, Icon, SCREEN_X, Text, useReducedMotion, useTheme, weights } from "@/ui";
import { glassInk, glassLook, specularGlassBox } from "@/ui/glass-look";
import { type DougDrive, DougFace } from "@/ui/motion/DougFace";
import { PressScale } from "@/ui/PressScale";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";
import { heroOverscroll, type UpdateHeroModel, updateHeroWords } from "./update-hero";

const HERO_GLOW = {
  dark: ["rgba(184, 255, 51, 0.24)", "rgba(184, 255, 51, 0.05)", "rgba(184, 255, 51, 0)"] as const,
  light: ["rgba(184, 247, 74, 0.36)", "rgba(207, 245, 127, 0.09)", "rgba(207, 245, 127, 0)"] as const,
};

export interface UpdateHeroProps {
  model: UpdateHeroModel;
  scrollY?: SharedValue<number>;
  onDismiss: () => void;
}

/**
 * Hero card at the top of Conversas announcing a new DougBot version: three tactile layers (recessed stage,
 * specular glass card with subtle Vidro Lima glow, lime primary action `#B8FF33` / `#B8F74A`), UI-thread
 * pull-to-refresh reaction on Doug's face, and an expandable "Novidades" drawer.
 */
export function UpdateHero({ model, scrollY, onDismiss }: UpdateHeroProps) {
  const { t, i18n } = useTranslation();
  const { scheme, colors: c } = useTheme();
  const dark = scheme === "dark";
  const ink = glassInk(scheme);
  const reduced = useReducedMotion();
  const w = updateHeroWords(i18n.language);
  const requestUpdate = useRequestServerUpdate();
  const [notesOpen, setNotesOpen] = useState(false);

  const overscroll = useDerivedValue(() => heroOverscroll(scrollY ? scrollY.value : 0, reduced));
  const heroFace = useDerivedValue(() => overscroll.value.face);
  const heroLookY = useDerivedValue(() => overscroll.value.lookY);
  const drive: DougDrive = useMemo(() => ({ face: heroFace, lookY: heroLookY }), [heroFace, heroLookY]);

  const glowStyle = useAnimatedStyle(() => ({
    height: 112 + overscroll.value.glowExtra,
  }));
  const dougLiftStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: overscroll.value.dougLift }],
  }));

  const updating = model.state === "requested" || model.state === "updating" || requestUpdate.isPending;
  const failed = model.state === "failed" || requestUpdate.isError;
  const title = w.title(model.version);
  const subtitle = updating ? w.subtitleUpdating : failed ? w.subtitleFailed : w.subtitleDefault;

  const onUpdate = () => {
    haptics.light();
    if (model.canOneClick) {
      requestUpdate.mutate();
      return;
    }
    if (model.command) {
      Alert.alert(
        t("serverOutdated.dialogTitle"),
        `${plainRunWords(t(model.pinned ? "serverOutdated.runPinned" : "serverOutdated.run"))}\n\n${model.command}`,
        [
          ...(model.guideUrl
            ? [{ text: t("serverOutdated.guide"), onPress: () => openLink(model.guideUrl as string) }]
            : []),
          { text: t("common.close"), style: "cancel" as const },
        ],
      );
      return;
    }
    if (model.guideUrl) {
      openLink(model.guideUrl);
      return;
    }
    Alert.alert(t("serverOutdated.dialogTitle"), w.subtitleDefault, [
      { text: t("common.close"), style: "cancel" as const },
    ]);
  };

  const onLater = () => {
    haptics.selection();
    onDismiss();
  };

  const onToggleNotes = () => {
    haptics.selection();
    setNotesOpen((prev) => !prev);
  };

  const badgeLook = glassLook(scheme, "clear");
  const primaryBg = dark ? "#B8FF33" : "#B8F74A";
  const primaryInk = dark ? "#0A0A0A" : "#173A00";

  return (
    <View style={styles.wrap}>
      <View style={[styles.card, specularGlassBox(scheme, "card", 26)]}>
        <Animated.View pointerEvents="none" style={[styles.glow, glowStyle]}>
          <LinearGradient
            colors={dark ? HERO_GLOW.dark : HERO_GLOW.light}
            locations={[0, 0.55, 1]}
            start={{ x: 0.2, y: 0 }}
            end={{ x: 0.8, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>

        <View style={styles.headerRow}>
          <View style={styles.textCol}>
            <View
              style={[styles.badge, { backgroundColor: badgeLook.solid, borderColor: badgeLook.rim.borderTopColor }]}
            >
              <View style={[styles.badgeDot, { backgroundColor: c.green }]} />
              <Text
                variant="caption"
                maxFontSizeMultiplier={CHROME_MAX_SCALE}
                style={[styles.badgeText, { color: ink.green }]}
              >
                {w.badge}
              </Text>
            </View>
            <Text variant="title" style={[styles.title, { color: ink.ink }]} numberOfLines={2}>
              {title}
            </Text>
            <Text variant="footnote" tone="muted" numberOfLines={2} style={styles.subtitle}>
              {subtitle}
            </Text>
          </View>

          <Animated.View style={[styles.mascotBox, dougLiftStyle]}>
            <SectionErrorBoundary component="UpdateHeroDougFace" silent>
              <DougFace art="head" size={58} alive={!reduced} drive={drive} seed={7} />
            </SectionErrorBoundary>
          </Animated.View>
        </View>

        <View style={styles.actionsRow}>
          <PressScale
            onPress={onUpdate}
            disabled={updating}
            accessibilityRole="button"
            accessibilityLabel={updating ? w.updating : w.update}
            hitSlop={4}
            contentStyle={styles.btnIn}
            style={[
              styles.primaryBtn,
              specularGlassBox(scheme, "green", 999),
              { backgroundColor: primaryBg, opacity: updating ? 0.65 : 1 },
            ]}
          >
            <Text
              variant="footnote"
              maxFontSizeMultiplier={CHROME_MAX_SCALE}
              style={[styles.primaryText, { color: primaryInk }]}
            >
              {updating ? w.updating : w.update}
            </Text>
          </PressScale>

          <PressScale
            onPress={onLater}
            accessibilityRole="button"
            accessibilityLabel={w.later}
            hitSlop={4}
            contentStyle={styles.btnIn}
            style={[styles.secondaryBtn, specularGlassBox(scheme, "plate", 999)]}
          >
            <Text variant="footnote" tone="muted" maxFontSizeMultiplier={CHROME_MAX_SCALE} style={styles.secondaryText}>
              {w.later}
            </Text>
          </PressScale>

          {model.notes.length > 0 ? (
            <Pressable
              onPress={onToggleNotes}
              accessibilityRole="button"
              accessibilityState={{ expanded: notesOpen }}
              accessibilityLabel={notesOpen ? w.hideNotes : w.whatsNew}
              hitSlop={6}
              style={({ pressed }) => [styles.notesToggle, pressed && styles.pressed]}
            >
              <Text
                variant="footnote"
                maxFontSizeMultiplier={CHROME_MAX_SCALE}
                style={[styles.notesToggleText, { color: ink.ink2 }]}
              >
                {notesOpen ? w.hideNotes : w.whatsNew}
              </Text>
              <View style={notesOpen ? styles.chevFlip : undefined}>
                <Icon name="chev" size={13} color={ink.ink2} />
              </View>
            </Pressable>
          ) : null}
        </View>

        {notesOpen && model.notes.length > 0 ? (
          <Animated.View
            entering={reduced ? undefined : FadeIn.duration(180)}
            style={[styles.notesDrawer, { borderTopColor: ink.hair }]}
          >
            {model.notes.map((line) => (
              <View key={line} style={styles.noteItem}>
                <View style={[styles.noteBullet, { backgroundColor: c.green }]} />
                <Text variant="footnote" tone="ink2" style={styles.noteText}>
                  {line}
                </Text>
              </View>
            ))}
          </Animated.View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: SCREEN_X,
    paddingTop: 10,
    paddingBottom: 2,
  },
  card: {
    padding: 18,
    gap: 14,
  },
  glow: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
  },
  textCol: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  badge: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    marginBottom: 2,
  },
  badgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  badgeText: {
    fontFamily: DB_FONTES.texto600,
    fontWeight: weights.semibold,
    fontSize: 11,
    lineHeight: 14,
  },
  title: {
    fontFamily: DB_FONTES.titulo800,
    fontWeight: "800",
    letterSpacing: -0.5,
  },
  subtitle: {
    lineHeight: 18,
  },
  mascotBox: {
    width: 60,
    height: 60,
    alignItems: "center",
    justifyContent: "center",
    paddingTop: 2,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  primaryBtn: {
    minHeight: 36,
  },
  btnIn: {
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 16,
  },
  primaryText: {
    fontFamily: DB_FONTES.texto700,
    fontWeight: weights.bold,
  },
  secondaryBtn: {
    minHeight: 36,
  },
  secondaryText: {
    fontFamily: DB_FONTES.texto600,
    fontWeight: weights.semibold,
  },
  notesToggle: {
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 4,
  },
  notesToggleText: {
    fontFamily: DB_FONTES.texto600,
    fontWeight: weights.semibold,
  },
  chevFlip: {
    transform: [{ rotate: "180deg" }],
  },
  pressed: {
    opacity: 0.65,
  },
  notesDrawer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 12,
    gap: 8,
  },
  noteItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  noteBullet: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    marginTop: 7,
    flexShrink: 0,
  },
  noteText: {
    flex: 1,
    minWidth: 0,
    lineHeight: 18,
  },
});
