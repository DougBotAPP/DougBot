import { timecode } from "@dougbot/client";
import type { VideoPlayer } from "expo-video";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Icon, IconButton, PressScale, Text, useTheme } from "@/ui";
import { TOUCH } from "@/ui/rhythm";
import { pickOne } from "../shared/PickerSheet";
import { useReviewWords } from "./media";
import { useStudioWords } from "./StudioFields";

export function StudioTransport({
  player,
  ms,
  duration,
  loop,
  toggle,
  full,
}: {
  full?: () => void;
  player: VideoPlayer;
  ms: number;
  duration: number;
  loop: boolean;
  toggle?: () => void;
}) {
  const { colors: c } = useTheme();
  const { pt } = useStudioWords();
  const s = useReviewWords().studio;
  const [rate, setRate] = useState(1);
  useEffect(() => {
    // AVPlayer starts playback on a rate assignment, even when it was paused.
    if (player.playbackRate === rate) return;
    const paused = !player.playing;
    player.playbackRate = rate;
    if (paused) player.pause();
  }, [player, rate]);
  const label = pt ? "Velocidade" : "Playback speed";
  const show = (n: number) => `${String(n).replace(".", pt ? "," : ".")}×`;
  const speed = async () => {
    const value = await pickOne({
      title: label,
      value: String(rate),
      options: [0.5, 0.75, 1, 1.25, 1.5, 2].map((n) => ({ key: String(n), label: show(n) })),
    });
    if (!value) return;
    setRate(Number(value));
  };
  return (
    <View style={styles.line}>
      <PressScale
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityValue={{ text: show(rate) }}
        contentStyle={styles.button}
        onPress={() => void speed()}
      >
        <Text variant="subhead" style={styles.rate}>
          {show(rate)}
        </Text>
      </PressScale>
      <Text variant="footnote" style={styles.time} tone="muted">
        {timecode(ms)} / {duration ? timecode(duration) : "–"}
      </Text>
      {full ? <IconButton icon="fullscreen" label={s.full} onPress={full} /> : null}
      {toggle ? (
        <PressScale
          accessibilityRole="button"
          accessibilityLabel={loop ? s.playAll : s.loop}
          accessibilityState={{ selected: loop }}
          contentStyle={styles.button}
          onPress={toggle}
        >
          <View style={[styles.repeat, loop && { backgroundColor: c.chosen }]}>
            <Icon name="repeat" size={20} color={loop ? c.greenText : c.ink} />
          </View>
        </PressScale>
      ) : (
        <View style={{ width: TOUCH }} />
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  line: { alignSelf: "stretch", flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  button: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  rate: { fontWeight: "600", fontVariant: ["tabular-nums"] },
  time: { fontVariant: ["tabular-nums"], textAlign: "center", flexShrink: 1 },
  repeat: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
});
