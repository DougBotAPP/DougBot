import { LinearGradient } from "expo-linear-gradient";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Rect, Path as SvgPath } from "react-native-svg";
import { DB_FONTES } from "@/brand/tokens";
import { haptics, Icon, type IconName, Text, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";
import { Stage } from "@/ui/Stage";
import { pillSurface, surfaceStyle } from "@/ui/surfaces";

/** This fork's own words for a call with an agent, in Portuguese and English (any other language reads English). */
const WORDS = {
  pt: {
    calling: "chamando…",
    speaking: "falando",
    listening: "ouvindo você",
    captions: "Legenda",
    you: "Você",
    earpiece: "Pelo fone do celular. Para ouvir alto, toque em Alto-falante.",
    cancel: "Cancelar",
    write: "Escrever",
  },
  en: {
    calling: "calling…",
    speaking: "speaking",
    listening: "listening to you",
    captions: "Captions",
    you: "You",
    earpiece: "On the phone's earpiece. To hear it out loud, tap Speaker.",
    cancel: "Cancel",
    write: "Write",
  },
} as const;

/** One round button of the call's bar, with its word under it (the phone's own call screen). */
export function CallAction({
  icon,
  label,
  word,
  on,
  danger,
  onPress,
}: {
  icon: IconName;
  label: string;
  word: string;
  on?: boolean;
  danger?: boolean;
  onPress: () => void;
}) {
  const { colors: c, scheme } = useTheme();
  const look = danger
    ? { backgroundColor: c.danger, boxShadow: "0px 10px 30px -8px rgba(229, 72, 77, 0.6)" }
    : on
      ? { backgroundColor: c.ink }
      : surfaceStyle(pillSurface(scheme), ACTION / 2);
  const ink = danger ? "#fff" : on ? c.bg : c.ink;
  return (
    <View style={styles.action}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={on === undefined ? undefined : { selected: on }}
        onPress={() => {
          haptics.light();
          onPress();
        }}
        style={({ pressed }) => [styles.actionButton, look, { opacity: pressed ? 0.8 : 1 }]}
      >
        {/* Hanging up is the handset turned down, as every phone draws it. */}
        <View style={danger && icon === "handset" ? styles.down : undefined}>
          <Icon name={icon} size={26} color={ink} />
        </View>
      </Pressable>
      <Text variant="caption" tone="muted" numberOfLines={1}>
        {word}
      </Text>
    </View>
  );
}

/** The live voice's waveform (`.wave`): fixed bars, the lime top to bottom, their height following the voice. */
const WAVE = [10, 16, 24, 14, 30, 20, 36, 26, 40, 30, 44, 30, 40, 26, 36, 20, 30, 14, 24, 16, 10];

function Wave({ level, lime }: { level: number; lime: readonly [string, string] }) {
  // One scale for the whole row, from the level the call already reads: no bar is redrawn on its own.
  const grow = 0.35 + 0.65 * Math.min(1, level * 3);
  return (
    <View style={[styles.wave, { transform: [{ scaleY: grow }] }]} accessibilityElementsHidden>
      {WAVE.map((h, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing
        <LinearGradient key={i} colors={lime} style={[styles.waveBar, { height: h }]} />
      ))}
    </View>
  );
}

/** The share-screen glyph (a screen with an arrow up). */
function ShareGlyph({ color }: { color: string }) {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24">
      <Rect x={3} y={5} width={18} height={14} rx={3} stroke={color} strokeWidth={1.7} fill="none" />
      <SvgPath
        d="M12 15V9M9 11.5l3-3 3 3"
        stroke={color}
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </Svg>
  );
}

/** One of the live voice's three round buttons (`.lvctl span`): 62, glass, the end one in silver. */
function VoiceAction({
  label,
  end = false,
  on = false,
  onPress,
  children,
}: {
  label: string;
  end?: boolean;
  on?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={on ? { selected: true } : undefined}
      onPress={() => {
        haptics.light();
        onPress();
      }}
      style={({ pressed }) => [styles.voiceButton, { opacity: pressed ? 0.8 : 1 }]}
    >
      {end ? (
        <View style={[styles.voiceFace, styles.endRim]}>
          <LinearGradient colors={SILVER} style={StyleSheet.absoluteFill} />
          {children}
        </View>
      ) : (
        <GlassCard kind={on ? "clear" : "card"} radius={31} style={styles.voiceFace}>
          {children}
        </GlassCard>
      )}
    </Pressable>
  );
}

const SILVER = ["#F4F6F8", "#A9B0B8"] as const;

/**
 * Live voice with an agent (docs/adr/doug-0006-live-voice.md), drawn as the redesign's `voz` screen: the stage, the
 * agent at the top as in its conversation (its face, its name, what it is doing in green), its face large in a glass
 * orb with a soft lime glow (static gradients and rims, never a blur or a shadow per frame), the waveform following the
 * voice, the latest words as a caption, "Voz ao vivo · 0:48", and three round buttons: the microphone, showing the
 * screen and ending the call. The speaker stays one tap away at the top right (a phone starts on its earpiece). While
 * it rings, the earpiece is said aloud and only the speaker and Cancel show.
 */
export function AgentCallView({
  name,
  face,
  since,
  connecting,
  failed,
  level,
  caption,
  micOn,
  speaker,
  onMinimize,
  onMic,
  onSpeaker,
  onShare,
  onHangUp,
  hangUpWord,
  micWords,
  speakerWords,
  minimizeLabel,
}: {
  name: string;
  face: (size: number) => ReactNode;
  /** "0:48" since it started; empty while it rings. */
  since: string;
  connecting: boolean;
  /** The reason it failed, said under the name. */
  failed: string | null;
  level: number;
  caption: { who: "agent" | "me"; text: string } | null;
  micOn: boolean;
  speaker: boolean;
  onMinimize: () => void;
  onMic: () => void;
  onSpeaker: () => void;
  /** "Mostrar a tela": back to the conversation with the call on, where a picture of the screen goes in. */
  onShare: () => void;
  onHangUp: () => void;
  hangUpWord: string;
  micWords: { on: string; off: string; turnOff: string; turnOn: string };
  speakerWords: { speaker: string; earpiece: string; toSpeaker: string; toEarpiece: string };
  minimizeLabel: string;
}) {
  const { t, i18n } = useTranslation();
  const w = WORDS[i18n.language?.startsWith("pt") ? "pt" : "en"];
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const insets = useSafeAreaInsets();
  const speaking = caption?.who === "agent" && level > 0.08;
  const status = failed ?? (connecting ? w.calling : speaking ? w.speaking : w.listening);
  const lime = (scheme === "dark" ? ["#E2FF8F", "#84E407"] : ["#C5FF52", "#6FC400"]) as readonly [string, string];
  const lit = !connecting && level > 0.08;
  return (
    <View style={[styles.screen, { paddingTop: insets.top + 4, paddingBottom: insets.bottom + 24 }]}>
      <Stage />
      <View style={styles.top}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={minimizeLabel}
          onPress={onMinimize}
          hitSlop={8}
          style={styles.back}
        >
          <Icon name="back" size={22} color={ink.ink2} />
        </Pressable>
        {face(32)}
        <View style={styles.topWords}>
          <Text variant="callout" numberOfLines={1} style={[styles.topName, { color: ink.ink }]}>
            {name}
          </Text>
          <Text
            variant="caption"
            numberOfLines={1}
            style={{ color: failed ? undefined : ink.green }}
            tone={failed ? "danger" : undefined}
          >
            {status}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={speaker ? speakerWords.toEarpiece : speakerWords.toSpeaker}
          accessibilityState={{ selected: speaker }}
          onPress={() => {
            haptics.light();
            onSpeaker();
          }}
          hitSlop={6}
        >
          <GlassCard kind={speaker ? "clear" : "card"} radius={20} style={styles.speaker}>
            <Icon name="sound" size={19} color={ink.ink} />
          </GlassCard>
        </Pressable>
      </View>
      <View style={styles.middle}>
        <View style={styles.orbBox}>
          {/* The soft lime glow: two fixed circles, lit or quiet by the voice (only their opacity changes). */}
          <View style={[styles.glowOuter, { opacity: lit ? 1 : 0.55 }]} pointerEvents="none" />
          <View style={[styles.glowInner, { opacity: lit ? 1 : 0.6 }]} pointerEvents="none" />
          <View style={styles.halo} pointerEvents="none" />
          <GlassCard radius={95} style={styles.orb}>
            {face(118)}
          </GlassCard>
        </View>
        <Wave level={connecting ? 0.15 : level} lime={lime} />
        {connecting ? (
          <Text variant="subhead" style={[styles.center, styles.note, { color: ink.ink2 }]}>
            {w.earpiece}
          </Text>
        ) : caption ? (
          <Text
            numberOfLines={4}
            accessibilityLabel={`${caption.who === "me" ? w.you : w.captions}: ${caption.text}`}
            style={[styles.caption, { color: ink.ink }]}
          >
            {`\u201C${caption.text}\u201D`}
          </Text>
        ) : null}
        {since && !connecting && !failed ? (
          <Text variant="caption" style={[styles.center, { color: ink.ink3 }]}>
            {t("mobile.vidro.chat.liveSince", { time: since })}
          </Text>
        ) : null}
      </View>
      <View style={styles.actions}>
        {connecting ? null : (
          <VoiceAction label={micOn ? micWords.turnOff : micWords.turnOn} on={!micOn} onPress={onMic}>
            <Icon name={micOn ? "mic" : "micOff"} size={22} color={ink.ink} />
          </VoiceAction>
        )}
        {connecting ? null : (
          <VoiceAction label={t("mobile.vidro.chat.shareScreen")} onPress={onShare}>
            <ShareGlyph color={ink.ink} />
          </VoiceAction>
        )}
        <VoiceAction end label={connecting ? w.cancel : hangUpWord} onPress={onHangUp}>
          <Icon name="x" size={24} color="#0A0A0A" />
        </VoiceAction>
      </View>
    </View>
  );
}

const ACTION = 66;

const ORB = 190;
const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 16 },
  back: { width: 32, height: 40, alignItems: "flex-start", justifyContent: "center" },
  topWords: { flex: 1, minWidth: 0 },
  topName: { fontFamily: DB_FONTES.titulo800, fontWeight: "800", letterSpacing: -0.3 },
  speaker: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  orbBox: { width: ORB + 140, height: ORB + 140, alignItems: "center", justifyContent: "center" },
  glowOuter: {
    position: "absolute",
    width: ORB + 140,
    height: ORB + 140,
    borderRadius: (ORB + 140) / 2,
    backgroundColor: "rgba(156, 250, 5, 0.05)",
  },
  glowInner: {
    position: "absolute",
    width: ORB + 70,
    height: ORB + 70,
    borderRadius: (ORB + 70) / 2,
    backgroundColor: "rgba(156, 250, 5, 0.09)",
  },
  halo: {
    position: "absolute",
    width: ORB + 32,
    height: ORB + 32,
    borderRadius: (ORB + 32) / 2,
    borderWidth: 1,
    borderColor: "rgba(156, 250, 5, 0.2)",
  },
  orb: { width: ORB, height: ORB, alignItems: "center", justifyContent: "center" },
  wave: { flexDirection: "row", alignItems: "center", gap: 4, height: 44, marginTop: 6 },
  waveBar: { width: 5, borderRadius: 3 },
  caption: {
    marginTop: 22,
    paddingHorizontal: 18,
    textAlign: "center",
    fontFamily: DB_FONTES.texto400,
    fontSize: 16,
    lineHeight: 24,
  },
  voiceButton: { width: 62, height: 62, borderRadius: 31 },
  voiceFace: {
    width: 62,
    height: 62,
    borderRadius: 31,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  endRim: {
    borderWidth: 1,
    borderTopColor: "#FFFFFF",
    borderLeftColor: "#FFFFFF",
    borderRightColor: "#8D949C",
    borderBottomColor: "#8D949C",
  },
  top: { flexDirection: "row", alignItems: "center", gap: 10 },
  round: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  middle: { flex: 1, alignItems: "center", justifyContent: "center", gap: 14 },
  center: { textAlign: "center" },
  note: { marginTop: 16, paddingHorizontal: 24 },
  actions: { flexDirection: "row", justifyContent: "center", gap: 18 },
  down: { transform: [{ rotate: "135deg" }] },
  action: { alignItems: "center", gap: 8, width: 76 },
  actionButton: {
    width: ACTION,
    height: ACTION,
    borderRadius: ACTION / 2,
    alignItems: "center",
    justifyContent: "center",
  },
});
