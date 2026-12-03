import { keys, newClientId, useApi } from "@dougbot/client";
import { VOICE_MAX_MS, VOICE_MIN_MS, voiceClock } from "@dougbot/client/lib/voice";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  getRecordingPermissionsAsync,
  type RecordingOptions,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
} from "expo-audio";
import { File } from "expo-file-system";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AppState, Linking, StyleSheet, View } from "react-native";
import { GestureDetector, useExclusiveGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { caught, showCaught } from "@/lib/caught";
import { haptics, Icon, PressScale, Text, useReducedMotion, useTheme, useToast } from "@/ui";
import { COMPOSER_FIELD } from "@/ui/Composer";
import { GlassFill } from "@/ui/GlassFill";
import { glassBox, glassLook } from "@/ui/glass-look";
import { onDictationRequest, takeDictation } from "./dictation-request";
import { LiveWave, RecordingDot, SlideHint } from "./LiveWave";
import { queueVoice } from "./outbox";
import {
  barsOf,
  METER_MS,
  type MicEvent,
  type MicPhase,
  meterLevel,
  micNext,
  micReplay,
  pushLevel,
} from "./player-rules";

/** Speech, small: one channel, levels on for the wave. */
const RECORDING: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  sampleRate: 22_050,
  numberOfChannels: 1,
  bitRate: 48_000,
  isMeteringEnabled: true,
};
/** The field's buttons and their inset (`Composer`'s numbers). */
const { button: BUTTON, inset: INSET, gap: GAP, radius: RADIUS } = COMPOSER_FIELD;
/** A press this long on the microphone is a hold (WhatsApp's); shorter, a tap that records hands free. */
const HOLD_MS = 260;
/** How far the finger slides on the held microphone: left to drop the take, up to lock it (as WhatsApp's). */
export const SLIDE_CANCEL = 110;
export const SLIDE_LOCK = 80;
/** The held microphone grows by this much, and stays inside the screen (the field's end is 16 from its edge). */
const GROW = 0.25;
/** The bars a voice message keeps of its loudness (`meta.voice.peaks`). */
const PEAKS = 64;

export type DictationPhase = "idle" | "message";

/** What a hold on the microphone means where the finger is now. */
export function holdAt(dx: number, dy: number): "hold" | "cancel" | "lock" {
  "worklet";
  if (-dx >= SLIDE_CANCEL && -dx > -dy) return "cancel";
  if (-dy >= SLIDE_LOCK) return "lock";
  return "hold";
}

/** Whether this person may record now, known before the tap so it never waits on the network. */
function useVoiceAllowed(orgId: string, enabled: boolean) {
  const api = useApi();
  const { data } = useQuery({
    queryKey: [...keys.org(orgId), "voice", "allowed"],
    enabled,
    staleTime: 60_000,
    queryFn: async () => (await api.voice.allowed(orgId)).allowed,
  });
  return data ?? null;
}

const removeFile = (uri: string | null) => {
  if (!uri) return;
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {}
};

/**
 * The microphone of the conversation's field (ADR 0100 and its addendum of 2026-11-24; the recording strip of
 * docs/adr/doug-0057-redesign-vidro-celular.md). It always records a voice message: what goes is the audio, and the
 * agent reads its words, which the server makes out (`voice.transcribe`). Nothing is dictated into the field.
 *
 * - **a tap records hands free**: the take starts locked, and the trash or send (the same button) end it;
 * - **a hold records as WhatsApp's**: let go and it goes; slide left to drop it; slide up to lock it.
 *
 * Either way it goes through `queueVoice`, which keeps it until the server took it. Both draw on the field's own glass:
 * a small red dot, the clock, and the microphone's level as rounded lime bars, moved on the UI thread from the
 * recorder's metering (`METER_MS`). Null where voice is off.
 */
export function useDictation(input: {
  orgId: string;
  channelId: string;
  enabled: boolean;
  /** The agent this conversation is with, if one. */
  agentId?: string | null;
  /** A thread's root, where a voice message goes into the thread. */
  threadId?: string | null;
  /** Who records (the bubble's author until the server's message replaces it). */
  authorId?: string | null;
  /**
   * The microphone at rest wears the green glass of the field's main button: in a conversation it takes the place the
   * live-voice button had, so the green button records a voice message (live voice is the handset in the bar).
   */
  green?: boolean;
}): { mic: React.ReactNode; overlay: React.ReactNode | null; active: boolean } | null {
  const { orgId, channelId, enabled, threadId = null, authorId = null, green: atRestGreen = false } = input;
  const { t, i18n } = useTranslation();
  const { colors: c, scheme } = useTheme();
  const qc = useQueryClient();
  const toast = useToast();
  const reduced = useReducedMotion();
  const allowed = useVoiceAllowed(orgId, enabled);
  const recorder = useAudioRecorder(RECORDING);
  const [phase, setPhaseState] = useState<DictationPhase>("idle");
  const [mic, setMicState] = useState<MicPhase>("idle");
  const [seconds, setSeconds] = useState(0);
  const phaseRef = useRef<DictationPhase>("idle");
  const micRef = useRef<MicPhase>("idle");
  /** Every reading of the take, for the voice message's bars. */
  const all = useRef<number[]>([]);
  /** The live wave's readings, read by each bar on the UI thread. */
  const levels = useSharedValue<number[]>([]);
  const dx = useSharedValue(0);
  const dy = useSharedValue(0);
  const ms = useRef(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  /**
   * The recorder is starting; what the person did meanwhile (`early`: slid up to lock, let go, slid away) is played
   * back in order as soon as it records. A lock dropped here left the take held with no finger on it and nothing
   * that could end it.
   */
  const starting = useRef(false);
  const early = useRef<MicEvent[]>([]);
  const say = (key: string) => toast({ title: t(key), icon: "mic" });
  const latest = useRef({ allowed, say, t, language: i18n.language });
  latest.current = { allowed, say, t, language: i18n.language };

  const setPhase = useCallback((next: DictationPhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);
  const setMic = useCallback((next: MicPhase) => {
    micRef.current = next;
    setMicState(next);
  }, []);
  const stopTimer = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }, []);
  const reset = useCallback(() => {
    stopTimer();
    all.current = [];
    levels.value = [];
    ms.current = 0;
    early.current = [];
    setSeconds(0);
    setMic("idle");
    setPhase("idle");
    void setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => undefined);
  }, [levels, setMic, setPhase, stopTimer]);

  /** The recorder stopped; its file, if anything was recorded. */
  const stopRecorder = useCallback(async () => {
    stopTimer();
    try {
      await recorder.stop();
    } catch {}
    return recorder.uri ?? null;
  }, [recorder, stopTimer]);

  const cancel = useCallback(async () => {
    if (starting.current) {
      early.current.push("cancel");
      return;
    }
    if (phaseRef.current !== "message") return;
    haptics.light();
    removeFile(await stopRecorder());
    reset();
  }, [reset, stopRecorder]);

  /** The voice message goes: kept on the phone and queued until the server takes it. */
  const sendMessage = useCallback(async () => {
    const length = ms.current;
    const uri = await stopRecorder();
    if (!uri || length < VOICE_MIN_MS) {
      removeFile(uri);
      reset();
      latest.current.say("voice.tooShort");
      return;
    }
    haptics.light();
    const clientId = newClientId();
    try {
      queueVoice(
        qc,
        uri,
        {
          clientId,
          orgId,
          channelId,
          threadId,
          replyTo: null,
          authorId: authorId ?? "",
          durationMs: Math.round(length),
          peaks: barsOf(all.current, clientId, PEAKS),
          language: latest.current.language?.slice(0, 2) ?? null,
        },
        (reason) => toast({ title: latest.current.t(reason === "limit" ? "voice.limit" : "voice.notSent"), icon: "x" }),
      );
    } catch (error) {
      showCaught("voice.queue", error);
    }
    reset();
  }, [authorId, channelId, orgId, qc, reset, stopRecorder, threadId, toast]);

  /** A hold's step: the next phase, and what it ends in. */
  const onMic = useCallback(
    (event: MicEvent) => {
      if (starting.current) {
        // Before the recorder started: kept, and played back once it records (`startMessage`).
        early.current.push(event);
        return;
      }
      if (phaseRef.current !== "message") return;
      const next = micNext(micRef.current, event);
      if (next.phase === "locked" && micRef.current !== "locked") haptics.medium();
      // Set first: the release that follows a slide away finds the take already ended, not still held.
      setMic(next.phase);
      if (next.outcome === "send") void sendMessage();
      else if (next.outcome === "drop") {
        haptics.firm();
        void cancel();
      }
    },
    [cancel, sendMessage, setMic],
  );

  const tickNow = useCallback(() => {
    const status = recorder.getStatus();
    // A call or Siri took the microphone: what was said goes.
    if (!status.isRecording && status.durationMillis > 0) {
      onMic("full");
      return;
    }
    ms.current = status.durationMillis;
    const level = meterLevel(status.metering);
    all.current.push(level);
    levels.value = pushLevel(levels.value, level);
    const whole = Math.floor(ms.current / 1000);
    setSeconds((s) => (s === whole ? s : whole));
    if (ms.current >= VOICE_MAX_MS) onMic("full");
  }, [levels, onMic, recorder]);
  const tick = useCallback(() => {
    // On a timer: whatever it throws stops the recording, never the app (`showCaught`).
    try {
      tickNow();
    } catch (error) {
      stopTimer();
      showCaught("dictation.tick", error);
    }
  }, [tickNow, stopTimer]);

  /** Starts the recorder; false when it couldn't (no microphone, or the question was asked now). */
  const begin = useCallback(
    async (asked: boolean) => {
      const { say } = latest.current;
      if (latest.current.allowed === false) {
        haptics.warning();
        say("voice.limit");
        return false;
      }
      const known = await getRecordingPermissionsAsync();
      if (!known.granted) {
        const answer = known.canAskAgain ? await requestRecordingPermissionsAsync() : known;
        if (!answer.granted && !answer.canAskAgain) {
          const { t: tr } = latest.current;
          Alert.alert(tr("voice.micBlocked"), tr("voice.micBlockedHint"), [
            { text: tr("voice.notNow"), style: "cancel" },
            { text: tr("voice.openSettings"), onPress: () => void Linking.openSettings() },
          ]);
        }
        // Asked now: the next touch records. A button outside the app was the touch: it goes on.
        if (!asked || !answer.granted) return false;
      }
      haptics.medium();
      levels.value = [];
      all.current = [];
      setPhase("message");
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, interruptionMode: "doNotMix" });
      await recorder.prepareToRecordAsync();
      recorder.record();
      timer.current = setInterval(tick, METER_MS);
      return true;
    },
    [levels, recorder, setPhase, tick],
  );

  /** A take starts: held (`hold`), or hands free from a tap (`locked`). */
  const startMessage = useCallback(
    async (as: "hold" | "locked", asked = false) => {
      if (phaseRef.current !== "idle" || starting.current) return;
      early.current = [];
      starting.current = true;
      setMic(as);
      try {
        if (!(await begin(asked))) {
          starting.current = false;
          reset();
          return;
        }
      } catch {
        starting.current = false;
        haptics.warning();
        latest.current.say("voice.notSent");
        await stopRecorder();
        reset();
        return;
      }
      starting.current = false;
      // What happened while it started, in order: locked stays locked; let go or slid away, nothing worth keeping.
      const { phase: now, outcome } = micReplay(as, early.current.splice(0));
      if (outcome) {
        removeFile(await stopRecorder());
        reset();
        if (outcome === "send") latest.current.say("mobile.voice.holdToRecord");
        return;
      }
      if (now !== micRef.current) {
        if (now === "locked") haptics.medium();
        setMic(now);
      }
    },
    [begin, reset, setMic, stopRecorder],
  );

  // Opened by "Ditar para o agente": records at once, as a tap on the microphone would.
  useEffect(() => {
    if (!enabled) return;
    const take = () => {
      if (takeDictation(channelId)) void startMessage("locked", true);
    };
    take();
    return onDictationRequest(take);
  }, [enabled, channelId, startMessage]);

  // Sent to the background: what was said goes, as when the person sends it.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background" && phaseRef.current === "message") onMic("full");
    });
    return () => sub.remove();
  }, [onMic]);
  // Leaving the conversation: a recording nobody finished is kept nowhere.
  useEffect(
    () => () => {
      stopTimer();
      if (phaseRef.current === "message") {
        void recorder
          .stop()
          .then(() => removeFile(recorder.uri ?? null))
          .catch(() => undefined);
      }
    },
    [recorder, stopTimer],
  );

  // The microphone's two gestures: a tap (record hands free, or send a locked take) and a hold (record while held).
  const decided = useSharedValue(0);
  // Whatever a press throws stops the recording, never the app (`caught`).
  const tapNow = caught("dictation.press", () => {
    // A tap on a take whose finger is gone sends it, held or locked: a take is never left with no way to end it.
    if (phaseRef.current === "message" && micRef.current !== "idle")
      onMic(micRef.current === "locked" ? "send" : "release");
    else if (phaseRef.current === "idle") void startMessage("locked");
  });
  const holdStart = () => void startMessage("hold");
  const holdEvent = (event: MicEvent) => onMic(event);
  const tap = useTapGesture({
    onDeactivate: (e) => {
      "worklet";
      if (!e.canceled) scheduleOnRN(tapNow);
    },
  });
  const hold = usePanGesture({
    activateAfterLongPress: HOLD_MS,
    maxPointers: 1,
    onActivate: () => {
      "worklet";
      decided.value = 0;
      dx.value = 0;
      dy.value = 0;
      scheduleOnRN(holdStart);
    },
    onUpdate: (e) => {
      "worklet";
      if (decided.value !== 0) return;
      dx.value = Math.min(0, e.translationX);
      dy.value = Math.min(0, e.translationY);
      const where = holdAt(e.translationX, e.translationY);
      if (where === "cancel") {
        decided.value = 1;
        scheduleOnRN(holdEvent, "cancel");
      } else if (where === "lock") {
        decided.value = 2;
        scheduleOnRN(holdEvent, "lock");
      }
    },
    onDeactivate: () => {
      "worklet";
      decided.value = 0;
      dx.value = withSpring(0);
      dy.value = withSpring(0);
      // Always told: after a lock or a slide away it changes nothing (`micNext`), and a lock still waiting on the
      // recorder needs the release after it, in order.
      scheduleOnRN(holdEvent, "release");
    },
  });
  const gesture = useExclusiveGestures(hold, tap);

  if (!enabled) return null;

  const message = phase === "message";
  const held = message && mic === "hold";
  const locked = message && mic === "locked";
  const green = glassLook(scheme, "green");

  const micNode = (
    <MicKey
      gesture={gesture}
      grown={held}
      reduced={reduced}
      dx={dx}
      dy={dy}
      label={locked ? t("mobile.voice.sendTake") : `${t("voice.record")}. ${t("mobile.voice.holdToRecord")}`}
      fill={held || locked || atRestGreen ? green : null}
      ink={held || locked || atRestGreen ? green.ink : c.muted}
      icon={locked ? "send" : "mic"}
      lock={held ? <LockPill dy={dy} /> : null}
    />
  );

  const clock = (
    <Text variant="subhead" style={[styles.time, { color: c.ink }]} numberOfLines={1}>
      {voiceClock(seconds * 1000)}
    </Text>
  );
  const overlay = message ? (
    <View
      style={styles.overlay}
      accessibilityLiveRegion="polite"
      accessibilityLabel={t("mobile.voice.recordingMessage")}
    >
      {locked ? (
        <GlassRound
          label={t("mobile.voice.deleteTake")}
          onPress={() => onMic("drop")}
          icon="trash"
          ink={c.danger}
          scheme={scheme}
        />
      ) : null}
      <View style={styles.lead}>
        <RecordingDot />
        {clock}
      </View>
      <View style={styles.wave}>
        <LiveWave levels={levels} />
      </View>
      {held ? (
        <SlideHint dx={dx} reach={SLIDE_CANCEL}>
          <Icon name="left" size={14} color={c.muted} />
          <Text variant="footnote" tone="muted" numberOfLines={1}>
            {t("mobile.voice.slideCancel")}
          </Text>
        </SlideHint>
      ) : null}
    </View>
  ) : null;

  return { mic: micNode, overlay, active: phase !== "idle" };
}

/** A round button of clear glass on the field (the trash of a locked message). */
export function GlassRound({
  label,
  onPress,
  icon,
  ink,
  scheme,
}: {
  label: string;
  onPress: () => void;
  icon: "x" | "trash";
  ink: string;
  scheme: "dark" | "light";
}) {
  const look = glassLook(scheme, "clear");
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      style={[styles.button, glassBox(look, BUTTON / 2)]}
    >
      <GlassFill look={look} />
      <View style={styles.center}>
        <Icon name={icon} size={18} color={ink} />
      </View>
    </PressScale>
  );
}

/**
 * The microphone at the field's end, one view from the first touch to the last (the hold's gesture lives on it): the
 * field's quiet mic; held, the green glass grown a quarter (inside the screen) following the finger; locked, send.
 */
function MicKey({
  gesture,
  grown,
  reduced,
  dx,
  dy,
  label,
  fill,
  ink,
  icon,
  lock,
}: {
  gesture: ReturnType<typeof useExclusiveGestures>;
  grown: boolean;
  reduced: boolean;
  dx: SharedValue<number>;
  dy: SharedValue<number>;
  label: string;
  fill: ReturnType<typeof glassLook> | null;
  ink: string;
  icon: "mic" | "send";
  lock: React.ReactNode;
}) {
  const grow = useSharedValue(0);
  useEffect(() => {
    grow.value = reduced ? (grown ? 1 : 0) : withSpring(grown ? 1 : 0, { damping: 18, stiffness: 260 });
  }, [grown, reduced, grow]);
  // It follows the finger only while held: locked, it is back in the field as send, wherever the finger still is.
  const style = useAnimatedStyle(() => ({
    transform: [
      { translateX: grow.value * (Math.max(dx.value, -SLIDE_CANCEL) - 4) },
      { translateY: grow.value * Math.max(dy.value, -SLIDE_LOCK) },
      { scale: 1 + GROW * grow.value },
    ],
  }));
  return (
    <View style={styles.micWrap}>
      {lock}
      <GestureDetector gesture={gesture}>
        <Animated.View
          accessible
          accessibilityRole="button"
          accessibilityLabel={label}
          style={[styles.button, fill ? glassBox(fill, BUTTON / 2) : null, style]}
        >
          {fill ? <GlassFill look={fill} /> : null}
          <View style={styles.center}>
            <Icon name={icon} size={20} color={ink} />
          </View>
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

/** Above the held microphone: the lock and its arrow, in clear glass, rising with the finger. */
export function LockPill({ dy }: { dy: SharedValue<number> }) {
  const { scheme, colors } = useTheme();
  const look = glassLook(scheme, "clear");
  const { t } = useTranslation();
  const style = useAnimatedStyle(() => ({
    transform: [{ translateY: Math.max(dy.value * 0.5, -SLIDE_LOCK / 2) }],
    opacity: 1 - Math.min(0.6, -dy.value / SLIDE_LOCK),
  }));
  return (
    <Animated.View
      style={[styles.lock, glassBox(look, 18), { backgroundColor: scheme === "dark" ? "#1C1E1D" : "#FFFFFF" }, style]}
      accessibilityLabel={t("mobile.voice.lockHint")}
    >
      <GlassFill look={look} />
      <Icon name="lock" size={16} color={colors.ink2} />
      <Icon name="up" size={14} color={colors.muted} />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  button: { width: BUTTON, height: BUTTON, borderRadius: BUTTON / 2 },
  micWrap: { width: BUTTON, height: BUTTON },
  // Over the field's words and its other buttons, leaving the microphone's place (the field's end) free. No surface of
  // its own: the field hides what is under it and its glass shows through, the same look on each platform.
  overlay: {
    ...StyleSheet.absoluteFill,
    borderRadius: RADIUS,
    flexDirection: "row",
    alignItems: "center",
    gap: GAP + 2,
    paddingVertical: INSET,
    paddingLeft: INSET + 4,
    paddingRight: INSET + BUTTON + GAP + 4,
  },
  lead: { flexDirection: "row", alignItems: "center", gap: 7 },
  wave: { flex: 1, minWidth: 0, height: BUTTON, flexDirection: "row", alignItems: "center" },
  time: { flexShrink: 0, fontVariant: ["tabular-nums"], fontWeight: "600" },
  lock: {
    position: "absolute",
    bottom: BUTTON + 14,
    left: 2,
    width: BUTTON - 4,
    height: 64,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    overflow: "hidden",
  },
});
