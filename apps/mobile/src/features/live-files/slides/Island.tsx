import { type LiveRoom, useLivePeers } from "@dougbot/client/live";
import type { PeerUser } from "@dougbot/live/awareness";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Button, motion, Text, useReducedMotion } from "@/ui";
import { router } from "@/ui/navigation";
import { Face } from "../../shared/Face";
import { useSurface } from "../../shared/parts";
import { useFollowedPeer } from "../shared/follow";
import { usePeerLook } from "../shared/peers";
import { peersBySlide, presenterOf } from "./logic";
import { slideShowRoute } from "./routes";

/** Built once: the island comes in and goes on the theme's durations. */
const ISLAND_IN = FadeIn.duration(motion.fast).easing(motion.easeOut);
const ISLAND_OUT = FadeOut.duration(motion.fast).easing(motion.easeOut);

/**
 * A small island at the top of a live file's screen about someone else in it (ADR 0196 §5), the spreadsheet's look:
 * their face, what they do ("Seguindo Ada", "Ada está apresentando") and one action ("Parar", "Seguir"). It comes and
 * goes with a fade (still with reduced motion: it only appears).
 */
export function HereIsland({
  who,
  words,
  action,
  onAction,
  top = 16,
}: {
  who: PeerUser;
  words: string;
  action: string;
  onAction: () => void;
  /** Its distance from the top of the area it floats over. */
  top?: number;
}) {
  const surface = useSurface("e2");
  const reduced = useReducedMotion();
  return (
    <Animated.View
      entering={reduced ? undefined : ISLAND_IN}
      exiting={reduced ? undefined : ISLAND_OUT}
      style={[styles.at, { top }]}
      pointerEvents="box-none"
    >
      <View style={[styles.island, surface]} accessibilityLiveRegion="polite">
        <Face who={{ type: who.kind === "agent" ? "agent" : "person", id: who.id }} size={18} live={false} />
        <Text variant="footnote" numberOfLines={1} style={styles.words}>
          {words}
        </Text>
        <Button variant="text" size="sm" label={action} onPress={onAction} />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  at: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  island: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    maxWidth: "90%",
    paddingLeft: 8,
    paddingRight: 4,
    minHeight: 36,
    borderRadius: 18,
  },
  words: { flexShrink: 1, fontWeight: "600" },
});

/** The list scrolls and the pager changes pages, but they follow the same slide. */
export function useSlidePresence(fileId: string, room: LiveRoom, live: boolean, slides: readonly { id: string }[]) {
  const { t } = useTranslation();
  const look = usePeerLook();
  const peers = useLivePeers(room);
  const bySlide = useMemo(() => peersBySlide(peers), [peers]);
  const presenter = useMemo(() => presenterOf(peers), [peers]);
  const { followed, stopFollowing } = useFollowedPeer(fileId, peers, live);
  const theirSlide = followed?.state.presenting?.slide ?? followed?.state.at?.slide;
  const theirIndex = useMemo(
    () => (theirSlide ? slides.findIndex((s) => s.id === theirSlide) : -1),
    [theirSlide, slides],
  );
  const island = followed ? (
    <HereIsland
      who={followed.user}
      words={t("mobile.live.here.followingName", { name: look(followed.user).name })}
      action={t("mobile.live.here.stop")}
      onAction={stopFollowing}
    />
  ) : presenter ? (
    <HereIsland
      who={presenter.user}
      words={t("live.slides.presenting.who", { name: look(presenter.user).name })}
      action={t("live.slides.presenting.follow")}
      onAction={() => router.push(slideShowRoute(fileId, { follow: presenter.clientId }))}
    />
  ) : null;
  return { peers, bySlide, theirIndex, stopFollowing, island };
}
