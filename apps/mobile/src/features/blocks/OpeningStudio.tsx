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
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { Button, haptics, Text, useReducedMotion } from "@/ui";
import { useAppInFront } from "@/ui/motion/light";
import { ownSource } from "../review/media";
import { useColors, useOrgId } from "../shared/hooks";

function Clip({ url, clip, preview }: { url: string; clip: OpeningCut; preview?: OpeningPreview }) {
  const source = useMemo(() => ownSource(url), [url]);
  const player = useVideoPlayer(source, (video) => {
    video.muted = true;
    video.timeUpdateEventInterval = 0.05;
  });
  const { take = -1, playing, fail } = preview ?? {};
  const [ready, setReady] = useState(-1);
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
    if (playing && ready === take) player.play();
    else player.pause();
  }, [player, playing, ready, take]);
  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    if (playing && ready === take) preview?.tick(currentTime);
  });
  useEventListener(player, "playToEnd", () => {
    if (playing && ready === take) preview?.next();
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
}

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
  const { cut, clips, segments, shot, playing, ended, failed, words, chosen } = preview;
  const playLabel = failed
    ? words.retry
    : playing
      ? t("mobile.files.video.pause")
      : ended
        ? t("mobile.files.video.replay")
        : t("mobile.files.video.play");
  return (
    <View style={styles.stack}>
      <Text variant="subhead" style={styles.bold}>
        {words.title}
      </Text>
      <View style={styles.main}>
        <Pressable
          style={styles.screen}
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
          <LinearGradient colors={["#000a", "#0000"]} style={StyleSheet.absoluteFill} />
          <Text variant="subhead" style={styles.caption} adjustsFontSizeToFit numberOfLines={6}>
            {failed ? words.error : cut.caption}
          </Text>
        </Pressable>
        <View style={[styles.stack, styles.grow]}>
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
                style={[
                  styles.option,
                  {
                    backgroundColor: active ? colors.chosen : colors.sunken,
                    borderColor: active ? colors.greenGlow : colors.line2,
                  },
                ]}
              >
                <Text variant="caption" style={{ color: active ? colors.greenText : colors.muted }}>
                  {item.letter} · {item.angle}
                  {item.recommended ? " ★" : ""}
                  {item.voters.length ? ` · ${props.part.words.voteCount(item.voters.length)}` : ""}
                </Text>
                <Text variant="caption" style={styles.bold}>
                  {item.text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <Text variant="caption" tone="muted">
        {words.preview} · {cut.label}
      </Text>
      <View style={styles.track}>
        {segments.map((segment, index) => (
          <Pressable
            key={segment.end}
            accessibilityRole="button"
            accessibilityState={{ selected: shot === index }}
            accessibilityLabel={segment.description}
            onPress={() => preview.seek(index)}
            style={[
              styles.segment,
              { flexGrow: segment.duration, backgroundColor: shot === index ? colors.chosen : colors.sunken },
            ]}
          >
            <Text variant="caption" numberOfLines={1} style={styles.bold}>
              {segment.label}
            </Text>
            <Text variant="caption" numberOfLines={1}>
              {segment.time}
            </Text>
            <View
              style={[styles.progress, { backgroundColor: colors.greenText, width: `${100 * segment.progress}%` }]}
            />
          </Pressable>
        ))}
      </View>
      <View style={styles.controls}>
        <Button
          size="sm"
          variant="secondary"
          icon={playing ? "pause" : "play"}
          label={playLabel}
          onPress={preview.toggle}
        />
        <Button
          size="sm"
          variant={chosen ? "secondary" : "primary"}
          label={chosen ? t("blocks.said") : words.use}
          disabled={props.busy || chosen || failed}
          onPress={preview.use}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 8 },
  main: { flexDirection: "row", gap: 8, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  screen: {
    width: "40%",
    maxWidth: 126,
    aspectRatio: 9 / 16,
    overflow: "hidden",
    borderRadius: 12,
    backgroundColor: "#171718",
  },
  caption: {
    marginHorizontal: 8,
    marginTop: "20%",
    color: "white",
    fontWeight: "700",
    textAlign: "center",
    textShadowColor: "#000b",
    textShadowRadius: 3,
  },
  bold: { fontWeight: "700" },
  option: { gap: 4, padding: 8, borderRadius: 12, borderWidth: 1, minHeight: 44 },
  track: { flexDirection: "row", gap: 4 },
  segment: {
    flexBasis: 0,
    minWidth: "18%",
    minHeight: 44,
    overflow: "hidden",
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    padding: 4,
  },
  progress: { position: "absolute", bottom: 0, left: 0, height: 3 },
  controls: { flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "space-between" },
});
