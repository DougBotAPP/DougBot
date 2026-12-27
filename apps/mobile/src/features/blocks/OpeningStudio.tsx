import { useApi } from "@dougbot/client";
import {
  fitsVideo,
  type OpeningPreview,
  type OpeningProps,
  sourceKey,
  useOpeningPreview,
} from "@dougbot/client/lib/opening-preview";
import type { OpeningCut } from "@dougbot/ui/blocks/spec";
import { useEventListener } from "expo";
import { LinearGradient } from "expo-linear-gradient";
import { useVideoPlayer, VideoView } from "expo-video";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Button, haptics, Icon, Text, useReducedMotion } from "@/ui";
import { useAppInFront } from "@/ui/motion/light";
import { ownSource } from "../review/media";
import { useColors, useOrgId } from "../shared/hooks";

const Clip = memo(function Clip({ url, clip, preview }: { url: string; clip: OpeningCut; preview?: OpeningPreview }) {
  const source = useMemo(() => ownSource(url), [url]);
  const player = useVideoPlayer(source, (video) => {
    video.muted = true;
    video.timeUpdateEventInterval = 0;
  });
  const { take = -1, playing, fail } = preview ?? {};
  const [ready, setReady] = useState(-1);
  const active = Boolean(playing && ready === take);
  useEffect(() => {
    let prepared = false;
    const prepare = () => {
      if (player.status === "error") return fail?.();
      if (prepared || player.status !== "readyToPlay") return;
      if (!fitsVideo(clip, player.duration)) return fail?.();
      prepared = true;
      player.currentTime = clip.sourceInMs / 1000;
      setReady(take);
    };
    const listener = player.addListener("statusChange", prepare);
    prepare();
    return () => listener.remove();
  }, [player, clip, take, fail]);
  useEffect(() => {
    player.timeUpdateEventInterval = active ? 0.05 : 0;
    if (active) player.play();
    else player.pause();
  }, [player, active]);
  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    if (active) preview?.tick(currentTime);
  });
  useEventListener(player, "playToEnd", () => {
    if (active) preview?.next();
  });
  return (
    <VideoView
      player={player}
      contentFit="cover"
      surfaceType="textureView"
      nativeControls={false}
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        { opacity: preview && ready === take ? 1 : 0, transform: [{ scale: clip.zoom }] },
      ]}
    />
  );
});

export function OpeningStudio(props: OpeningProps) {
  const api = useApi();
  const orgId = useOrgId();
  const colors = useColors();
  const { t, i18n } = useTranslation();
  const preview = useOpeningPreview(props, i18n.language);
  const reduced = useReducedMotion();
  const visible = useAppInFront();
  const pause = preview?.pause;
  useEffect(() => {
    if (!visible) pause?.();
  }, [visible, pause]);
  if (!preview) return null;
  const { cut, clips, segments, shot, playing, ended, failed, words, chosen, total } = preview;
  const playLabel = failed
    ? words.retry
    : playing
      ? t("mobile.files.video.pause")
      : ended
        ? t("mobile.files.video.replay")
        : t("mobile.files.video.play");
  return (
    <View style={styles.stack}>
      <View style={styles.main}>
        <Pressable
          style={({ pressed }) => [styles.screen, { borderColor: colors.line2 }, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={`${playLabel}: ${preview.item.text}`}
          onPress={preview.toggle}
        >
          {visible &&
            !failed &&
            (playing ? clips : [cut]).map((clip) => (
              <Clip
                key={sourceKey(clip)}
                url={api.artifacts.fileUrl(orgId, clip.artifactId, { version: clip.version })}
                clip={clip}
                preview={clip === cut ? preview : undefined}
              />
            ))}
          <LinearGradient
            colors={["#0009", "#0000", "#0000", "#0009"]}
            locations={[0, 0.34, 0.66, 1]}
            style={StyleSheet.absoluteFill}
          />
          <Text
            variant="subhead"
            style={[styles.caption, failed && styles.captionError]}
            adjustsFontSizeToFit
            numberOfLines={failed ? 5 : 4}
          >
            {failed ? words.error : cut.caption}
          </Text>
          {playing ? null : (
            <View style={styles.playMark} pointerEvents="none">
              <View style={styles.playDisc}>
                <Icon name={failed || ended ? "replay" : "play"} size={18} color="white" />
              </View>
            </View>
          )}
          <View style={styles.time} pointerEvents="none">
            <Icon name={playing ? "pause" : "play"} size={12} color="white" />
            <Text variant="caption" style={styles.timeText}>
              {total}
            </Text>
          </View>
        </Pressable>
        <View style={[styles.angles, styles.grow]}>
          <Text variant="footnote" tone="ink" style={styles.title}>
            {words.title}
          </Text>
          {props.part.items.map((item, index) => {
            const active = preview.index === index;
            return (
              <Pressable
                key={item.letter}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  haptics.selection();
                  preview.choose(index, !reduced);
                }}
                style={({ pressed }) => [
                  styles.option,
                  {
                    backgroundColor: active ? colors.chosen : colors.sunken,
                    borderColor: active ? colors.greenGlow : colors.line2,
                  },
                  pressed && styles.pressed,
                ]}
              >
                <Text variant="caption" style={[styles.angle, { color: active ? colors.greenText : colors.muted }]}>
                  {item.letter} · {item.angle}
                  {item.recommended ? ` · ${props.part.words.recommended}` : ""}
                  {item.voters.length ? ` · ${props.part.words.voteCount(item.voters.length)}` : ""}
                </Text>
                <Text variant="footnote" tone="ink" style={styles.semibold}>
                  {item.text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <View style={styles.info}>
        <Text variant="caption" tone="muted">
          {words.preview}
        </Text>
        <Text variant="caption" tone="ink2" style={[styles.semibold, styles.infoLabel]}>
          {cut.label}
        </Text>
      </View>
      <View style={styles.track}>
        {segments.map((segment, index) => {
          const on = shot === index;
          return (
            <Pressable
              key={segment.end}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={segment.description}
              onPress={() => preview.seek(index)}
              style={({ pressed }) => [
                styles.segment,
                { flexGrow: segment.duration, backgroundColor: on ? colors.chosen : colors.sunken },
                pressed && styles.pressed,
              ]}
            >
              <Text variant="caption" tone={on ? "ink" : "ink2"} numberOfLines={1} style={styles.semibold}>
                {segment.label}
              </Text>
              <Text variant="caption" tone="muted" numberOfLines={1} style={styles.figure}>
                {segment.time}
              </Text>
              <View
                style={[styles.progress, { backgroundColor: colors.greenText, width: `${100 * segment.progress}%` }]}
              />
            </Pressable>
          );
        })}
      </View>
      <View style={styles.controls}>
        <Button
          size="sm"
          variant="secondary"
          icon={failed ? "replay" : playing ? "pause" : "play"}
          label={playLabel}
          onPress={preview.toggle}
        />
        <View style={styles.use}>
          <Button
            size="sm"
            wide
            variant={chosen ? "secondary" : "primary"}
            icon={chosen ? "check" : undefined}
            label={chosen ? t("blocks.said") : words.use}
            disabled={props.busy || chosen || failed}
            onPress={preview.use}
          />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 12 },
  main: { flexDirection: "row", gap: 12, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  // The phone's screen: the cut plays in it, its caption on top, a play mark while it rests, its length at the foot.
  screen: {
    width: "40%",
    maxWidth: 132,
    aspectRatio: 9 / 16,
    overflow: "hidden",
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: "#171718",
  },
  pressed: { opacity: 0.8 },
  caption: {
    position: "absolute",
    top: "12%",
    left: 8,
    right: 8,
    color: "white",
    fontWeight: "700",
    textAlign: "center",
    letterSpacing: -0.2,
    textShadowColor: "#000b",
    textShadowRadius: 4,
  },
  captionError: { fontWeight: "600", fontSize: 13, lineHeight: 17, letterSpacing: 0 },
  playMark: {
    position: "absolute",
    top: "40%",
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  playDisc: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.42)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255, 255, 255, 0.28)",
  },
  time: {
    position: "absolute",
    left: 8,
    bottom: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: "rgba(0, 0, 0, 0.42)",
  },
  timeText: { color: "white", fontWeight: "600", fontVariant: ["tabular-nums"] },
  // The openings beside it, each one a card to pick.
  angles: { gap: 8 },
  title: { fontWeight: "600" },
  semibold: { fontWeight: "600" },
  angle: { fontWeight: "600" },
  option: { gap: 2, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, borderWidth: 1, minHeight: 44 },
  // What the preview plays, then its cuts as a track the hand can jump along.
  info: { flexDirection: "row", gap: 8, alignItems: "baseline", justifyContent: "space-between" },
  infoLabel: { flexShrink: 1, textAlign: "right" },
  track: { flexDirection: "row", gap: 4 },
  segment: {
    flexBasis: 0,
    minWidth: "18%",
    minHeight: 44,
    overflow: "hidden",
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  figure: { fontVariant: ["tabular-nums"] },
  progress: { position: "absolute", bottom: 0, left: 0, height: 3 },
  controls: { flexDirection: "row", alignItems: "center", gap: 8 },
  use: { flex: 1, minWidth: 0 },
});
