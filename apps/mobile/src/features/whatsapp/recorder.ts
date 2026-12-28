import { VOICE_MAX_MS } from "@dougbot/client/lib/voice";
import {
  getRecordingPermissionsAsync,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
} from "expo-audio";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSharedValue } from "react-native-reanimated";
import { LIVE_BARS, METER_MS, meterLevel } from "../voice/player-rules";

/** WhatsApp takes a voice message of at least a second. */
export const TAKE_MIN_MS = 1_000;

/** Stable recording options so `useAudioRecorder` keeps a constant preset object across screen renders. */
export const WHATSAPP_RECORDING_OPTIONS = Object.freeze({
  ...RecordingPresets.HIGH_QUALITY,
  isMeteringEnabled: true,
});

const AUDIO_MODE_RECORDING = {
  allowsRecording: true,
  playsInSilentMode: true,
  interruptionMode: "doNotMix" as const,
};

const AUDIO_MODE_IDLE = {
  allowsRecording: false,
  playsInSilentMode: true,
};

/**
 * A voice message for WhatsApp: held on the green mic (or locked, hands free), then sent or deleted, as in WhatsApp.
 * `start` answers whether it is recording. `stop` answers the finished file and its length; null when there was nothing (or it was too short).
 * Past the app's longest voice message it stops by itself and `onFull` sends what it has.
 */
export function useWhatsAppTake({ onBlocked, onFull }: { onBlocked: () => void; onFull: () => void }) {
  // Levels on: the live wave in the recording strip reads the microphone's metering (docs/adr/0100-voice-messages.md,
  // addendum 2026-11-21).
  const recorder = useAudioRecorder(WHATSAPP_RECORDING_OPTIONS);
  /** The live wave's readings, read by each bar on the UI thread (`LiveWave`). */
  const levels = useSharedValue<number[]>([]);
  const [recording, setRecording] = useState(false);
  const [ms, setMs] = useState(0);
  const started = useRef(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const full = useRef(onFull);
  full.current = onFull;

  const clear = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }, []);

  useEffect(
    () => () => {
      clear();
      if (recorder.isRecording) void recorder.stop().catch(() => undefined);
      void setAudioModeAsync(AUDIO_MODE_IDLE).catch(() => undefined);
    },
    [recorder, clear],
  );

  const start = useCallback(async (): Promise<boolean> => {
    const known = await getRecordingPermissionsAsync();
    const asked = known.granted ? known : known.canAskAgain ? await requestRecordingPermissionsAsync() : known;
    if (!asked.granted) {
      onBlocked();
      return false;
    }
    try {
      await setAudioModeAsync(AUDIO_MODE_RECORDING);
      await recorder.prepareToRecordAsync();
      recorder.record();
    } catch {
      return false;
    }
    started.current = Date.now();
    levels.value = [];
    setMs(0);
    setRecording(true);
    const maxBars = LIVE_BARS;
    // About 25 times a second: mutate the shared wave array on the UI thread instead of cloning 40 floats across JSI.
    timer.current = setInterval(() => {
      const now = Date.now() - started.current;
      let db: number | undefined;
      try {
        db = recorder.getStatus().metering;
      } catch {}
      const level = meterLevel(db);
      if (Number.isFinite(level)) {
        levels.modify((arr) => {
          "worklet";
          if (arr.length >= maxBars) arr.shift();
          arr.push(level);
          return arr;
        });
      }
      setMs((was) => (Math.floor(was / 1000) === Math.floor(now / 1000) ? was : now));
      if (now >= VOICE_MAX_MS) full.current();
    }, METER_MS);
    return true;
  }, [recorder, onBlocked, levels]);

  const finish = useCallback(async () => {
    clear();
    setRecording(false);
    const length = Date.now() - started.current;
    try {
      await recorder.stop();
    } catch {}
    await setAudioModeAsync(AUDIO_MODE_IDLE).catch(() => undefined);
    return { uri: recorder.uri ?? null, ms: length };
  }, [recorder, clear]);

  /** Stops and answers the take to send; null when it is too short to go. */
  const stop = useCallback(async () => {
    const take = await finish();
    return take.uri && take.ms >= TAKE_MIN_MS ? { uri: take.uri, ms: take.ms } : null;
  }, [finish]);

  /** Stops and drops it. */
  const cancel = useCallback(async () => {
    await finish();
  }, [finish]);

  return { recording, ms, levels, start, stop, cancel };
}
