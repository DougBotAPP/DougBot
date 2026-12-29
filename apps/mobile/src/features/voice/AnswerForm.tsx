import { useSettings } from "@dougbot/client";
import { VOICE_MAX_MS, VOICE_MIN_MS, voiceClock } from "@dougbot/client/lib/voice";
import { setAudioModeAsync, useAudioRecorder } from "expo-audio";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, AppState, StyleSheet, View } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { showCaught } from "@/lib/caught";
import { Button, haptics, IconButton, Locked, Text, useToast } from "@/ui";
import { useColors, useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { overLimit, TextArea, type TextLimit } from "../shared/TextArea";
import { LiveWave, RecordingDot } from "./LiveWave";
import { dictateRecording } from "./outbox";
import { ANSWER_METER_MS, meterLevel, pushLevel } from "./player-rules";
import { askMicrophone, RECORDING, removeFile } from "./recording";
import { useVoiceAllowed } from "./useVoiceAllowed";

type Phase = "idle" | "starting" | "recording" | "reading";

/**
 * An answer in the person's own words to an agent's question, in a sheet: written or spoken, the web's `AnswerField`.
 * The microphone records with its wave and what was said lands in the field to be read; Enviar while it records ends
 * it and sends the words at once. No microphone where the workspace has no voice (the keyboard's own dictates there).
 */
export function AnswerForm({
  title,
  channelId,
  initial = "",
  limit,
  onSubmit,
}: {
  title: string;
  /** The conversation the question is in: its voice writes the words down. */
  channelId: string | null;
  initial?: string;
  limit: TextLimit;
  /** May return a promise: the button waits for it. */
  onSubmit: (text: string) => unknown;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const toast = useToast();
  const settings = useSettings(orgId).data;
  const voice = Boolean(channelId && settings?.voiceAvailable && settings.voiceMessages);
  const { allowed } = useVoiceAllowed(orgId, voice);
  const recorder = useAudioRecorder(RECORDING);
  const levels = useSharedValue<number[]>([]);
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [phase, setPhaseState] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const lastSecRef = useRef(0);
  /** Send was asked while it recorded or wrote the words down: they go as soon as they are here. */
  const [goes, setGoes] = useState(false);
  const now = useRef({ text, goes, phase: "idle" as Phase, mounted: true, ms: 0 });
  now.current.text = text;
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const setPhase = useCallback((next: Phase) => {
    now.current.phase = next;
    if (now.current.mounted) setPhaseState(next);
  }, []);
  const ask = (on: boolean) => {
    now.current.goes = on;
    setGoes(on);
  };
  const say = (key: string) => toast({ title: t(key), icon: "mic" });

  const submit = async (words: string) => {
    if (busy || !words.trim() || overLimit(words, limit)) return;
    setBusy(true);
    try {
      await onSubmit(words.trim());
    } finally {
      if (now.current.mounted) setBusy(false);
    }
  };

  /** Ends the recorder and gives the microphone back; its file, if anything was recorded. */
  const stop = useCallback(async () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    try {
      await recorder.stop();
    } catch {}
    void setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => undefined);
    return recorder.uri ?? null;
  }, [recorder]);

  const finish = async () => {
    if (now.current.phase !== "recording" || !channelId) return;
    setPhase("reading");
    const uri = await stop();
    const unheard = (key: string) => {
      ask(false);
      say(key);
    };
    try {
      if (!uri || now.current.ms < VOICE_MIN_MS) return unheard("voice.tooShort");
      const said = (
        await dictateRecording(uri, {
          orgId,
          channelId,
          durationMs: now.current.ms,
          language: i18n.language?.slice(0, 2) ?? null,
        })
      ).trim();
      if (!now.current.mounted) return;
      if (!said) return unheard("mobile.voice.noWords");
      const typed = now.current.text.trimEnd();
      const words = typed ? `${typed} ${said}` : said;
      const send = now.current.goes;
      ask(false);
      setText(words);
      if (send) void submit(words);
    } catch {
      if (now.current.mounted) unheard("mobile.voice.dictationFailed");
    } finally {
      removeFile(uri);
      setPhase("idle");
    }
  };
  const drop = async () => {
    if (now.current.phase !== "recording") return;
    haptics.light();
    setPhase("idle");
    removeFile(await stop());
  };
  const latest = useRef({ finish });
  latest.current = { finish };

  const start = async () => {
    if (now.current.phase !== "idle") return;
    if (allowed === false) {
      haptics.warning();
      return say("voice.limit");
    }
    setPhase("starting");
    try {
      const { granted } = await askMicrophone(t);
      if (!granted || !now.current.mounted) return setPhase("idle");
      levels.value = [];
      now.current.ms = 0;
      lastSecRef.current = 0;
      setSeconds(0);
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, interruptionMode: "doNotMix" });
      await recorder.prepareToRecordAsync();
      if (!now.current.mounted) return void stop().then(removeFile);
      recorder.record();
      haptics.medium();
      setPhase("recording");
      timer.current = setInterval(() => {
        // On a timer: whatever it throws ends the take, never the app.
        try {
          const status = recorder.getStatus();
          // A call or Siri took the microphone, or it is as long as one may be: what was said is written in.
          if ((!status.isRecording && status.durationMillis > 0) || status.durationMillis >= VOICE_MAX_MS)
            return void latest.current.finish();
          now.current.ms = status.durationMillis;
          levels.value = pushLevel(levels.value, meterLevel(status.metering));
          const sec = Math.floor(status.durationMillis / 1000);
          if (sec !== lastSecRef.current) {
            lastSecRef.current = sec;
            setSeconds(sec);
          }
        } catch (error) {
          showCaught("answer.tick", error);
          void latest.current.finish();
        }
      }, ANSWER_METER_MS);
    } catch {
      await stop();
      setPhase("idle");
      haptics.warning();
      say("voice.failed");
    }
  };

  // Sent to the background: what was said is written in. The sheet closed: a take nobody finished is kept nowhere.
  useEffect(() => {
    now.current.mounted = true;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") void latest.current.finish();
    });
    return () => {
      sub.remove();
      now.current.mounted = false;
      if (now.current.phase === "recording") void stop().then(removeFile);
    };
  }, [stop]);

  const taking = phase === "recording" || phase === "reading";
  return (
    <>
      <SheetTitle title={title} />
      <Locked when={busy} style={styles.fields}>
        <TextArea
          value={text}
          onChangeText={setText}
          placeholder={t("mobile.chat.question.placeholder")}
          accessibilityLabel={title}
          autoFocus
          limit={limit}
        />
        {voice ? (
          <View style={styles.row} accessibilityLiveRegion="polite">
            {phase === "recording" ? (
              <>
                <RecordingDot />
                <Text variant="subhead" style={styles.clock}>
                  {voiceClock(seconds * 1000)}
                </Text>
                <View style={styles.wave}>
                  <LiveWave levels={levels} />
                </View>
                <IconButton icon="trash" label={t("voice.discard")} onPress={() => void drop()} />
                <IconButton icon="check" plate label={t("composer.dictation.stop")} onPress={() => void finish()} />
              </>
            ) : phase === "reading" ? (
              <>
                <ActivityIndicator color={c.muted} />
                <Text variant="subhead" tone="muted" style={styles.wave}>
                  {t("mobile.voice.transcribing")}
                </Text>
              </>
            ) : (
              <View style={styles.mic}>
                <IconButton
                  icon="mic"
                  plate
                  label={t("voice.record")}
                  disabled={phase === "starting"}
                  onPress={() => void start()}
                />
              </View>
            )}
          </View>
        ) : null}
      </Locked>
      <Button
        variant="primary"
        wide
        label={t("mobile.app.send")}
        loading={busy || goes}
        disabled={!taking && (!text.trim() || overLimit(text, limit))}
        onPress={() => {
          if (!taking) return void submit(text);
          ask(true);
          void finish();
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  fields: { gap: 12 },
  // One height in every phase: the round buttons'.
  row: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40 },
  mic: { flex: 1, alignItems: "flex-end" },
  clock: { fontVariant: ["tabular-nums"] },
  wave: { flex: 1, minWidth: 0 },
});
