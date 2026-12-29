import { useApi } from "@dougbot/client";
import { nextVideoSpeed } from "@dougbot/ui/video-speed";
import { useEffect, useState, useSyncExternalStore } from "react";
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
import { audioPlace, drawnAudio, moveAudio, subscribeAudio } from "./audio-place";
import { videoClock } from "./logic";
import { remote } from "./source";
import { Track } from "./VideoPlayer";

/** The last play pressed on any sound file: a slow link for an earlier one never starts it. */
let asked = 0;

/**
 * A sound file's player (the web's `AudioPlayer`): play, the timeline, where it is and its length, the speed. It plays
 * through the voice notes' one player, so starting it stops a voice or a video, and the other way round; the
 * conversation and the file screen show the same place.
 */
export function AudioPlayer({
  fileId,
  version,
  name,
  ready = true,
  onFailed,
}: {
  fileId: string;
  version: number | undefined;
  name: string;
  /** False while the file's details load: its place is kept, nothing is fetched. */
  ready?: boolean;
  /** It can't play on this device (a format it lacks), or its link failed: the caller shows the file alone. */
  onFailed: () => void;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const api = useApi();
  const orgId = useOrgId();
  const id = `file:${fileId}@${version ?? "latest"}`;
  const place = useSyncExternalStore(subscribeAudio, () => drawnAudio(id));
  const playing = useSyncExternalStore(subscribePlayback, playingId) === id;
  const [loading, setLoading] = useState(false);

  // Its length before it plays. One that can't be read says nothing yet: pressing play finds out.
  useEffect(() => {
    if (!ready || audioPlace(id).total > 0) return;
    let gone = false;
    void remote(api, orgId, fileId, version)
      .then((source) => (gone ? 0 : soundLength(source)))
      .then((total) => {
        if (total > 0) moveAudio(id, { total });
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [api, orgId, fileId, version, id, ready]);

  const play = async () => {
    const mine = ++asked;
    setLoading(true);
    try {
      const source = await remote(api, orgId, fileId, version);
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
        onError: onFailed,
      });
    } catch {
      onFailed();
    } finally {
      setLoading(false);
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

  const speedText = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 }).format(place.speed);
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
