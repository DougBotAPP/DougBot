import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DB_FONTES } from "@/brand/tokens";
import { haptics, Icon, type IconName, Text, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";
import { usePane } from "@/ui/pane";
import { Stage } from "@/ui/Stage";
import { useSimpleMode } from "@/ui/simple-mode";
import { pillSurface, surfaceStyle } from "@/ui/surfaces";
import { WorkDots } from "../chat/ChatTitle";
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
  const simple = useSimpleMode();
  const { colors: c, scheme } = useTheme();
  const look = danger
    ? { backgroundColor: c.danger, boxShadow: "0px 10px 30px -8px rgba(229, 72, 77, 0.6)" }
    : on
      ? { backgroundColor: c.ink }
      : surfaceStyle(pillSurface(scheme, simple), ACTION / 2);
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

/**
 * Live voice with an agent (docs/adr/doug-0006-live-voice.md), drawn as the redesign's `voz` screen: the stage, the
 * agent at the top as in its conversation (the back chevron, its face, its name, what it is doing in green after the
 * working dots), its face large in a glass orb with a soft lime glow (static gradients and rims, never a blur or a
 * shadow per frame), the waveform following the voice, the latest words as a caption, "Voz ao vivo · 0:48", and three
 * round buttons: the microphone, "Minimizar" (back to the conversation, the call still on; screen sharing was dropped)
 * and ending it. The sound's route stays one tap away at the top right, in the conversation's glass pill (a phone starts
 * on its earpiece). While it rings, the earpiece is said aloud and only Cancel shows.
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
  screenOn = false,
  stage = null,
  onToggleScreen,
  onMinimize,
  onMic,
  onSpeaker,
  onHangUp,
  hangUpWord,
  micWords,
  speakerWords,
  minimizeLabel,
}: {
  name: string;
  face: (size: number) => ReactNode;
  /** "0:48" since it started (or an isolated ticking leaf); empty while it rings. */
  since: ReactNode;
  connecting: boolean;
  /** The reason it failed, said under the name. */
  failed: string | null;
  level: number;
  caption: { who: "agent" | "me"; text: string } | null;
  micOn: boolean;
  speaker: boolean;
  screenOn?: boolean;
  stage?: ReactNode;
  onToggleScreen?: () => void;
  onMinimize: () => void;
  onMic: () => void;
  onSpeaker: () => void;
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
  const { width } = usePane();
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
  // The orb's canvas is as wide as the screen allows (its glow fades to nothing inside it), the sphere a fixed size;
  // only the sphere takes room in the column, the glow spreads behind what is around it.
  const canvas = Math.min(width - 32, 360);
  const live = state === "speaking" || state === "listening";
  return (
    <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, 16) + 12 }]}>
      <Stage />
      <View style={styles.top}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={minimizeLabel}
          onPress={onMinimize}
          hitSlop={10}
          style={({ pressed }) => [styles.back, pressed ? styles.pressed : null]}
        >
          <Icon name="back" size={22} color={ink.ink2} />
        </Pressable>
        {face(32)}
        <View style={styles.topWords}>
          <Text variant="callout" numberOfLines={1} style={[styles.topName, { color: ink.ink }]}>
            {name}
          </Text>
          <View style={styles.statusRow}>
            {live && !failed ? <WorkDots color={ink.green} /> : null}
            <Text
              variant="caption"
              numberOfLines={1}
              style={[styles.status, failed ? undefined : { color: live ? ink.green : ink.ink3 }]}
              tone={failed ? "danger" : undefined}
            >
              {status}
            </Text>
          </View>
        </View>
        {!connecting && onToggleScreen ? (
          <GlassDisc
            size={42}
            on={screenOn}
            selected={screenOn}
            label={screenOn ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
            onPress={onToggleScreen}
          >
            <Icon name="computerMac" size={19} color={ink.ink} />
          </GlassDisc>
        ) : null}
        <RoutePill speaker={speaker} words={speakerWords} onPress={onSpeaker} />
      </View>
      <View style={styles.middle}>
        {stage ? (
          <View style={styles.stageWrap}>{stage}</View>
        ) : (
          <View style={styles.orbRoom}>
            <View
              pointerEvents="none"
              style={[
                styles.orbCanvas,
                { width: canvas, height: canvas, left: (ORB - canvas) / 2, top: (ORB - canvas) / 2 },
              ]}
            >
              <VoiceOrb size={canvas} orb={ORB} look={look} lv={lv} t={clock} face={face(FACE)} />
            </View>
          </View>
        )}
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
              style={[styles.caption, { color: ink.ink, opacity: scheme === "dark" ? 0.88 : 1 }]}
            >
              {`\u201C${caption.text}\u201D`}
            </Text>
          ) : null}
          {since && !connecting && !failed ? (
            <Text variant="caption" style={[styles.center, styles.since, { color: ink.ink3 }]}>
              {typeof since === "string" ? t("mobile.vidro.chat.liveSince", { time: since }) : since}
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
          // Back to the conversation with the call still on (its bar on top): the call goes on, minimized.
          <GlassDisc size={BUTTON} label={t("mobile.vidro.chat.minimize")} onPress={onMinimize}>
            <Icon name="shrink" size={22} color={ink.ink} />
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
 * The sound's route at the top right, in a glass pill (the redesign's
 * `.hpill`): the phone's earpiece and the speaker side by side, the one in use in the clear-glass cell. A press on the
 * other moves the sound there.
 */
function RoutePill({
  speaker,
  words,
  onPress,
}: {
  speaker: boolean;
  words: { speaker: string; earpiece: string; toSpeaker: string; toEarpiece: string };
  onPress: () => void;
}) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const cells: { key: string; icon: IconName; on: boolean; label: string }[] = [
    { key: "earpiece", icon: "handset", on: !speaker, label: speaker ? words.toEarpiece : words.earpiece },
    { key: "speaker", icon: "sound", on: speaker, label: speaker ? words.speaker : words.toSpeaker },
  ];
  return (
    <GlassCard radius={22} style={styles.route}>
      {cells.map((cell) => (
        <Pressable
          key={cell.key}
          accessibilityRole="button"
          accessibilityLabel={cell.label}
          accessibilityState={{ selected: cell.on }}
          onPress={() => {
            if (cell.on) return;
            haptics.light();
            onPress();
          }}
          hitSlop={{ top: 4, bottom: 4, left: 3, right: 3 }}
          style={({ pressed }) => [styles.routeCell, pressed ? styles.pressed : null]}
        >
          {cell.on ? (
            <GlassCard kind="clear" radius={18} style={styles.routeFace}>
              <Icon name={cell.icon} size={19} color={ink.ink} />
            </GlassCard>
          ) : (
            <View style={styles.routeFace}>
              <Icon name={cell.icon} size={19} color={ink.ink2} />
            </View>
          )}
        </Pressable>
      ))}
    </GlassCard>
  );
}

const ACTION = 66;
/** The sphere, the face in it and the three buttons (equal), as the mock's `.orbbig` and `.lvctl`. */
const ORB = 190;
const FACE = 118;
const BUTTON = 62;

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 16 },
  top: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44 },
  back: { width: 22, height: 44, alignItems: "center", justifyContent: "center", marginLeft: -2 },
  topWords: { flex: 1, minWidth: 0 },
  topName: { fontFamily: DB_FONTES.titulo800, fontWeight: "800", fontSize: 16, letterSpacing: -0.3 },
  statusRow: { flexDirection: "row", alignItems: "center" },
  status: { flexShrink: 1 },
  route: { flexDirection: "row", alignItems: "center", gap: 2, padding: 3 },
  routeCell: { width: 38, height: 36, borderRadius: 18 },
  routeFace: { width: 38, height: 36, alignItems: "center", justifyContent: "center" },
  middle: { flex: 1, alignItems: "center", justifyContent: "center", gap: 22 },
  stageWrap: { alignSelf: "stretch", width: "100%" },
  orbRoom: { width: ORB, height: ORB, alignItems: "center", justifyContent: "center" },
  orbCanvas: { position: "absolute" },
  below: { alignItems: "center", gap: 22, paddingHorizontal: 18, maxWidth: 360, alignSelf: "stretch" },
  caption: {
    textAlign: "center",
    fontFamily: DB_FONTES.texto400,
    fontSize: 16,
    lineHeight: 24,
  },
  since: {},
  center: { textAlign: "center" },
  note: { marginTop: 8, paddingHorizontal: 12 },
  actions: { flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 18 },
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
