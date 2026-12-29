import { useApi } from "@dougbot/client";
import { nextVideoSpeed } from "@dougbot/ui/video-speed";
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { Icon, Text } from "@/ui";
import { useColors, useOrgId } from "../shared/hooks";
import { tapHaptic } from "../shared/parts";
import {
  playingId,
  seekPlayback,
  setPlaybackSpeed,
  soundLength,
  startPlayback,
  stopPlayback,
  subscribePlayback,
} from "../voice/playback";
import {
  audioPlace,
  audioSourceKey,
  cacheAudioSource,
  cachedAudioSource,
  drawnAudio,
  dropAudioSource,
  isAudioProbedZero,
  markAudioProbedZero,
  moveAudio,
  resolveAudioSource,
  setAudioPlayingReader,
  subscribeAudioId,
} from "./audio-place";
import { videoClock } from "./logic";
import { remote } from "./source";
import { Track } from "./VideoPlayer";

setAudioPlayingReader(playingId);

/** The last play pressed on any sound file: a slow link for an earlier one never starts it. */
let asked = 0;

const MAX_SPEED_FORMATTERS = 16;
const speedFormatters = new Map<string, Intl.NumberFormat>();

/** Reuses `Intl.NumberFormat` per locale instead of re-instantiating it on every 250ms playback tick. */
export function speedFormatter(locale: string): Intl.NumberFormat {
  const key = locale || "";
  let formatter = speedFormatters.get(key);
  if (!formatter) {
    if (speedFormatters.size >= MAX_SPEED_FORMATTERS) {
      const oldest = speedFormatters.keys().next().value;
      if (oldest !== undefined) speedFormatters.delete(oldest);
    }
    formatter = new Intl.NumberFormat(locale || undefined, { maximumFractionDigits: 2 });
    speedFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatAudioSpeed(locale: string, speed: number): string {
  return speedFormatter(locale).format(speed);
}

export interface AudioPlayerProps {
  fileId: string;
  version: number | undefined;
  name: string;
  /** False while the file's details load: its place is kept, nothing is fetched. */
  ready?: boolean;
  /** It can't play on this device (a format it lacks), or its link failed: the caller shows the file alone. */
  onFailed: () => void;
}

function areAudioPlayerPropsEqual(prev: AudioPlayerProps, next: AudioPlayerProps): boolean {
  return (
    prev.fileId === next.fileId &&
    prev.version === next.version &&
    prev.name === next.name &&
    (prev.ready ?? true) === (next.ready ?? true)
  );
}

/**
 * A sound file's player (the web's `AudioPlayer`): play, the timeline, where it is and its length, the speed. It plays
 * through the voice notes' one player, so starting it stops a voice or a video, and the other way round; the
 * conversation and the file screen show the same place.
 */
function AudioPlayerInner({ fileId, version, name, ready = true, onFailed }: AudioPlayerProps) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const api = useApi();
  const orgId = useOrgId();
  const id = `file:${fileId}@${version ?? "latest"}`;
  const sourceKey = audioSourceKey(orgId, fileId, version);
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const subscribePlace = useCallback((listener: () => void) => subscribeAudioId(id, listener), [id]);
  const getPlace = useCallback(() => drawnAudio(id), [id]);
  const place = useSyncExternalStore(subscribePlace, getPlace, getPlace);

  const getPlaying = useCallback(() => playingId() === id, [id]);
  const playing = useSyncExternalStore(subscribePlayback, getPlaying, getPlaying);
  const [loading, setLoading] = useState(false);

  // Its length before it plays. One that can't be read says nothing yet: pressing play finds out.
  useEffect(() => {
    if (!ready || audioPlace(id).total > 0 || isAudioProbedZero(id)) return;
    let gone = false;
    void resolveAudioSource(sourceKey, () => remote(api, orgId, fileId, version))
      .then((source) => (gone ? null : soundLength(source)))
      .then((total) => {
        if (total === null) return;
        if (total > 0) moveAudio(id, { total });
        else if (!gone) markAudioProbedZero(id);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [api, orgId, fileId, version, id, sourceKey, ready]);

  const play = async (forceFresh = false) => {
    const mine = ++asked;
    setLoading(true);
    let usedCache = false;
    let retrying = false;
    const retryFresh = () => {
      usedCache = false;
      dropAudioSource(sourceKey);
      if (mine === asked && mountedRef.current) {
        retrying = true;
        void play(true);
      }
    };
    try {
      let source = forceFresh ? null : cachedAudioSource(sourceKey);
      if (source) {
        usedCache = true;
      } else if (forceFresh) {
        source = await remote(api, orgId, fileId, version);
        cacheAudioSource(sourceKey, source);
      } else {
        source = await resolveAudioSource(sourceKey, () => remote(api, orgId, fileId, version));
      }
      if (mine !== asked) return;
      const from = audioPlace(id);
      moveAudio(id, { ended: false, ...(from.ended ? { at: 0 } : {}) });
      await startPlayback({
        id,
        source,
        durationMs: from.total * 1000,
        from: from.ended ? 0 : from.at,
        speed: from.speed,
        title: name,
        onProgress: (at, total) => moveAudio(id, { at, ...(total > 0 ? { total } : {}) }),
        onEnd: () => moveAudio(id, { at: 1, ended: true }),
        onError: () => {
          if (usedCache) {
            retryFresh();
            return;
          }
          dropAudioSource(sourceKey);
          onFailedRef.current();
        },
      });
    } catch {
      if (usedCache && mine === asked && mountedRef.current) {
        retryFresh();
        return;
      }
      dropAudioSource(sourceKey);
      onFailedRef.current();
    } finally {
      if (!retrying && mountedRef.current) setLoading(false);
    }
  };
  const toggle = () => {
    tapHaptic();
    if (playing) stopPlayback();
    else void play();
  };
  const seek = (at: number) => {
    if (place.total <= 0) return;
    moveAudio(id, { at, ended: false });
    if (playing) seekPlayback(id, at);
  };

  const speedText = formatAudioSpeed(i18n.language, place.speed);
  const label = place.ended
    ? t("mobile.files.video.replay")
    : playing
      ? t("mobile.files.video.pause")
      : t("mobile.files.video.play");
  return (
    <View style={styles.row}>
      <Pressable
        onPress={toggle}
        disabled={!ready || loading}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${name}`}
        // 34 pt with 5 around: the 44 pt a finger needs.
        hitSlop={5}
        style={({ pressed }) => [styles.btn, pressed && { backgroundColor: c.plate }]}
      >
        {loading ? (
          <ActivityIndicator size="small" color={c.ink} />
        ) : (
          <Icon name={place.ended ? "replay" : playing ? "pause" : "play"} size={20} color={c.ink} />
        )}
      </Pressable>
      <Track value={place.at} label={t("voice.seek")} onSeek={seek} />
      <Text variant="footnote" tone="muted" style={styles.time}>
        {videoClock(place.at * place.total)}
        {place.total > 0 ? ` / ${videoClock(place.total)}` : ""}
      </Text>
      <Pressable
        onPress={() => {
          tapHaptic();
          const speed = nextVideoSpeed(place.speed);
          moveAudio(id, { speed });
          setPlaybackSpeed(id, speed);
        }}
        accessibilityRole="button"
        accessibilityLabel={t("files.video.speed", { speed: speedText })}
        // 26 pt with 9 above and under: the 44 pt a finger needs.
        hitSlop={{ top: 9, bottom: 9, left: 1, right: 1 }}
        style={({ pressed }) => [styles.speed, { backgroundColor: c.plate }, pressed && styles.pressed]}
      >
        <Text variant="caption" style={[styles.speedText, { color: c.ink }]}>{`${speedText}×`}</Text>
      </Pressable>
    </View>
  );
}

export const AudioPlayer = memo(AudioPlayerInner, areAudioPlayerPropsEqual);

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    height: 44,
    paddingLeft: 13,
    paddingRight: 10,
    marginBottom: 4,
  },
  btn: { width: 34, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  time: { paddingHorizontal: 4, fontVariant: ["tabular-nums"] },
  speed: {
    minWidth: 40,
    height: 26,
    paddingHorizontal: 6,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  speedText: { fontVariant: ["tabular-nums"], fontWeight: "700" },
  pressed: { opacity: 0.8, transform: [{ scale: 0.94 }] },
});
