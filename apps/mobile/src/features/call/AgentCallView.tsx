import { LinearGradient } from "expo-linear-gradient";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Rect, Path as SvgPath } from "react-native-svg";
import { DB_FONTES } from "@/brand/tokens";
import { haptics, Icon, type IconName, Text, useTheme } from "@/ui";
import { glassInk } from "@/ui/glass-look";
import { Stage } from "@/ui/Stage";
import { pillSurface, surfaceStyle } from "@/ui/surfaces";
import { GlassDisc, useVoiceClock, VoiceOrb, VoiceWave } from "./VoiceOrb";
import { orbLook, voiceState } from "./voice-look";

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
    muted: "microfone desligado",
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
    muted: "microphone off",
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
  const { width } = useWindowDimensions();
  const state = voiceState({
    connecting,
    failed: Boolean(failed),
    micOn,
    captionWho: caption?.who ?? null,
    level,
  });
  const look = orbLook(state, scheme);
  const { lv, t: clock } = useVoiceClock(connecting || state === "muted" ? 0 : level);
  const status =
    failed ??
    (state === "connecting"
      ? w.calling
      : state === "speaking"
        ? w.speaking
        : state === "muted"
          ? w.muted
          : w.listening);
  // The orb's canvas is as wide as the screen allows (its glow fades to nothing inside it), the sphere a fixed size.
  const canvas = Math.min(width - 32, 360);
  return (
    <View style={[styles.screen, { paddingTop: insets.top + 6, paddingBottom: Math.max(insets.bottom, 16) + 20 }]}>
      <Stage />
      <View style={styles.top}>
        <GlassDisc size={38} label={minimizeLabel} onPress={onMinimize}>
          <Icon name="back" size={19} color={ink.ink} />
        </GlassDisc>
        {face(32)}
        <View style={styles.topWords}>
          <Text variant="callout" numberOfLines={1} style={[styles.topName, { color: ink.ink }]}>
            {name}
          </Text>
          <Text
            variant="caption"
            numberOfLines={1}
            style={{ color: failed ? undefined : state === "speaking" || state === "listening" ? ink.green : ink.ink3 }}
            tone={failed ? "danger" : undefined}
          >
            {status}
          </Text>
        </View>
        <RoutePill
          speaker={speaker}
          word={speaker ? speakerWords.speaker : speakerWords.earpiece}
          label={speaker ? speakerWords.toEarpiece : speakerWords.toSpeaker}
          onPress={onSpeaker}
        />
      </View>
      <View style={styles.middle}>
        <VoiceOrb size={canvas} orb={ORB} look={look} lv={lv} t={clock} face={face(104)} />
        <View style={styles.below}>
          <VoiceWave look={look} lv={lv} t={clock} />
          {connecting ? (
            <Text variant="subhead" style={[styles.center, styles.note, { color: ink.ink2 }]}>
              {w.earpiece}
            </Text>
          ) : caption ? (
            <Text
              numberOfLines={4}
              textBreakStrategy="balanced"
              lineBreakStrategyIOS="standard"
              accessibilityLabel={`${caption.who === "me" ? w.you : w.captions}: ${caption.text}`}
              style={[styles.caption, { color: ink.ink }]}
            >
              {`\u201C${caption.text}\u201D`}
            </Text>
          ) : null}
          {since && !connecting && !failed ? (
            <Text variant="caption" style={[styles.center, styles.since, { color: ink.ink3 }]}>
              {t("mobile.vidro.chat.liveSince", { time: since })}
            </Text>
          ) : null}
        </View>
      </View>
      <View style={styles.actions}>
        {connecting ? null : (
          <GlassDisc
            size={BUTTON}
            on={!micOn}
            selected={!micOn}
            label={micOn ? micWords.turnOff : micWords.turnOn}
            onPress={onMic}
          >
            <Icon name={micOn ? "mic" : "micOff"} size={24} color={ink.ink} />
          </GlassDisc>
        )}
        {connecting ? null : (
          <GlassDisc size={BUTTON} label={t("mobile.vidro.chat.shareScreen")} onPress={onShare}>
            <ShareGlyph color={ink.ink} />
          </GlassDisc>
        )}
        <GlassDisc size={BUTTON} chrome label={connecting ? w.cancel : hangUpWord} onPress={onHangUp}>
          <Icon name="x" size={24} color="#0A0A0A" />
        </GlassDisc>
      </View>
    </View>
  );
}

/**
 * The sound's route at the top right, a glass pill as the app's others (the conversation's pencil and "···"): the
 * speaker or the earpiece, in words, the chosen one brighter. One uniform rim and a lit top: nothing uneven.
 */
function RoutePill({
  speaker,
  word,
  label,
  onPress,
}: {
  speaker: boolean;
  word: string;
  label: string;
  onPress: () => void;
}) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const dark = scheme === "dark";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: speaker }}
      onPress={() => {
        haptics.light();
        onPress();
      }}
      hitSlop={6}
      style={({ pressed }) => [
        styles.route,
        {
          borderColor: dark ? "rgba(255, 255, 255, 0.22)" : "rgba(13, 14, 12, 0.12)",
          backgroundColor: speaker
            ? dark
              ? "rgba(255, 255, 255, 0.16)"
              : "rgba(255, 255, 255, 0.95)"
            : dark
              ? "rgba(255, 255, 255, 0.06)"
              : "rgba(255, 255, 255, 0.6)",
        },
        pressed ? styles.pressed : null,
      ]}
    >
      <LinearGradient
        pointerEvents="none"
        colors={dark ? ["rgba(255, 255, 255, 0.14)", "rgba(255, 255, 255, 0)"] : ["#FFFFFF", "rgba(255, 255, 255, 0)"]}
        style={styles.routeLight}
      />
      <Icon name="sound" size={16} color={speaker ? ink.ink : ink.ink2} />
      <Text variant="caption" numberOfLines={1} style={[styles.routeWord, { color: speaker ? ink.ink : ink.ink2 }]}>
        {word}
      </Text>
    </Pressable>
  );
}

const ACTION = 66;
/** The sphere and the three buttons (equal, as the mock's `.lvctl`). */
const ORB = 176;
const BUTTON = 64;

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 16 },
  top: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44 },
  topWords: { flex: 1, minWidth: 0 },
  topName: { fontFamily: DB_FONTES.titulo800, fontWeight: "800", letterSpacing: -0.3 },
  route: {
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    overflow: "hidden",
  },
  routeLight: { position: "absolute", left: 0, right: 0, top: 0, height: 17 },
  routeWord: { fontFamily: DB_FONTES.texto600 },
  middle: { flex: 1, alignItems: "center", justifyContent: "center" },
  below: { alignItems: "center", gap: 14, marginTop: -18, paddingHorizontal: 12, maxWidth: 360, alignSelf: "stretch" },
  caption: {
    marginTop: 6,
    textAlign: "center",
    fontFamily: DB_FONTES.texto400,
    fontSize: 17,
    lineHeight: 25,
  },
  since: { marginTop: -4 },
  center: { textAlign: "center" },
  note: { marginTop: 8, paddingHorizontal: 12 },
  actions: { flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 22 },
  pressed: { opacity: 0.8 },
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
