import { type ReviewScene, timecode, type VideoReviewNote } from "@dougbot/client";
import { useCommentSteps, useVisibleMarks } from "@dougbot/client/lib/review-comments";
import { useEventListener } from "expo";
import { useVideoPlayer, VideoView } from "expo-video";
import { type ComponentRef, type MutableRefObject, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, type GestureResponderEvent, Platform, Pressable, StyleSheet, View } from "react-native";
import { Button, Icon, IconButton, Text } from "@/ui";
import { usePane } from "@/ui/pane";
import { useColors, useErrorToast } from "../shared/hooks";
import { tapHaptic } from "../shared/parts";
import { fraction, pictureBox, REVIEW_FPS } from "./logic";
import { ownSource, useReviewWords } from "./media";
import { StudioArea, StudioMark } from "./StudioMark";
import { StudioPlayer } from "./StudioThumbnails";
import { StudioTransport } from "./StudioTransport";
import type { FramePoint } from "./scene-logic";

/** How many times a failed load is tried again on its own before the error shows, and the wait before each. */
const AUTO_RETRIES = 2;
const RETRY_DELAY_MS = 1500;

/** Where a tap on the picture asks for a note: the moment and the point on the picture. */
export interface PicturePoint extends FramePoint {
  atMs: number;
}

/** What the screen around the player may do with it. */
export interface StageControls {
  seekNote: (note: VideoReviewNote) => void;
  jump: (ms: number) => void;
  pause: () => void;
  now: () => number;
}

/**
 * The Revisor's player on the phone (docs/adr/doug-0007-video-review.md): the video in its own shape, so a tap's point
 * is a point on the picture. A tap pauses it and asks for a note right there (`onPoint`); the notes' rings show
 * around their moments, the open note's ring where it was asked. Under it: play, a second and a frame back and
 * forward, the clock, and the timeline with a tick at every note.
 */
export function ReviewStage({
  uri,
  version,
  notes,
  draft,
  controls,
  onPoint,
  onTime,
  onDuration,
  children,
  startMs = 0,
  maxWidth,
  studio = false,
  scene,
}: {
  studio?: boolean;
  scene?: ReviewScene;
  uri: string;
  version: number;
  /** Where to start: the place kept when the light copy and the original (HD) swap. */
  startMs?: number;
  maxWidth?: number;
  notes: VideoReviewNote[];
  /** The note being written, when it has a point. */
  draft: FramePoint | null;
  controls: MutableRefObject<StageControls | null>;
  onPoint?: (point: PicturePoint) => void;
  onTime?: (ms: number) => void;
  onDuration: (ms: number) => void;
  children?: ReactNode;
}) {
  const w = useReviewWords();
  const c = useColors();
  const showError = useErrorToast();
  const screen = usePane();
  // Read once per file: a renewed cookie must not load the video again mid-review.
  const source = useMemo(() => ownSource(uri), [uri]);
  const player = useVideoPlayer(source, (p) => {
    p.timeUpdateEventInterval = 0.1;
    p.loop = false;
  });
  const [loop, setLoop] = useState(false);
  const [ms, setMs] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const view = useRef<VideoView>(null);
  const container = useRef<ComponentRef<typeof View>>(null);
  const [aspect, setAspect] = useState(9 / 16);

  useEventListener(player, "playingChange", ({ isPlaying }) => setPlaying(isPlaying));
  // A load that fails (a dropped connection, the server restarting) is tried again on its own a couple of times
  // before the error shows, and the error has a button that loads it again.
  const tries = useRef(0);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const reload = () => {
    if (!mounted.current) return;
    setFailed(false);
    setLoading(true);
    void player.replaceAsync(source).catch(() => setFailed(true));
  };
  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error") onDuration(0);
    if (status === "error" && tries.current < AUTO_RETRIES) {
      tries.current += 1;
      setLoading(true);
      setTimeout(reload, RETRY_DELAY_MS * tries.current);
      return;
    }
    if (status === "readyToPlay") tries.current = 0;
    setLoading(status === "loading");
    setFailed(status === "error");
  });
  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    if (loop && scene && player.playing && currentTime * 1000 >= scene.endMs) {
      seek(scene.startMs);
      return;
    }
    setMs(currentTime * 1000);
    onTime?.(currentTime * 1000);
  });
  useEventListener(player, "playToEnd", () => {
    if (loop && scene) {
      seek(scene.startMs);
      player.play();
    }
  });
  // The web implementation of expo-video has no sourceLoad event or track sizes.
  const loaded = (d: number, size?: { width: number; height: number }) => {
    if (!Number.isFinite(d) || d <= 0) return;
    setDuration(d * 1000);
    onDuration(Math.round(d * 1000));
    if (startMs > 0) {
      player.currentTime = startMs / 1000;
      setMs(startMs);
    }
    if (size && size.width > 0 && size.height > 0) setAspect(size.width / size.height);
  };
  useEventListener(player, "sourceLoad", ({ duration: d, availableVideoTracks }) =>
    loaded(d, availableVideoTracks[0]?.size),
  );
  const firstFrame = () => {
    if (Platform.OS !== "web") return;
    const element = (container.current as unknown as HTMLElement | null)?.querySelector("video");
    if (element) loaded(element.duration, { width: element.videoWidth, height: element.videoHeight });
  };

  const seek = (to: number) => {
    const end = duration > 0 ? duration : Number.POSITIVE_INFINITY;
    const at = Math.max(0, Math.min(end, to));
    player.currentTime = at / 1000;
    setMs(at);
    onTime?.(at);
  };
  const jump = (at: number) => {
    player.pause();
    seek(at);
  };
  const comments = useCommentSteps(notes, version, ms, jump, w);
  useEffect(() => {
    controls.current = {
      seekNote: comments.go,
      jump,
      pause: () => player.pause(),
      now: () => player.currentTime * 1000,
    };
  });
  useEffect(
    () => () => {
      controls.current = null;
    },
    [controls],
  );

  const box = pictureBox(
    aspect,
    Math.min(screen.width - 32, maxWidth ?? screen.width),
    Math.round(screen.height * (studio ? 0.4 : 0.56)),
  );
  const onPicture = (e: GestureResponderEvent) => {
    if (failed) return;
    tapHaptic();
    player.pause();
    const now = player.currentTime * 1000;
    onPoint?.({
      atMs: Math.round(now),
      x: fraction(e.nativeEvent.locationX / box.width),
      y: fraction(e.nativeEvent.locationY / box.height),
    });
  };
  const step = (by: number) => {
    tapHaptic();
    player.pause();
    seek(player.currentTime * 1000 + by);
  };
  const frame = 1000 / REVIEW_FPS;
  const rings = useVisibleMarks(notes, ms, "rings");

  return (
    <View style={[styles.wrap, studio && { gap: 4 }]}>
      <View ref={container} style={[styles.picture, { width: box.width, height: box.height }]}>
        <VideoView
          ref={view}
          player={player}
          onFirstFrameRender={firstFrame}
          nativeControls={false}
          contentFit="contain"
          allowsPictureInPicture={false}
          // The size too, not only the edges: on the web a <video> keeps its own size between edges.
          style={[StyleSheet.absoluteFill, { width: box.width, height: box.height }]}
        />
        {studio && onPoint && !failed ? (
          <StudioMark
            box={box}
            pause={() => player.pause()}
            mark={(point) => onPoint({ ...point, atMs: Math.round(player.currentTime * 1000) })}
          />
        ) : (
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onPicture}
            accessibilityRole="button"
            accessibilityLabel={onPoint ? w.tapHint : w.pause}
          />
        )}
        {rings.map((n) =>
          studio && n.areaWidth && n.areaHeight ? (
            <StudioArea
              key={n.id}
              point={{ x: n.x ?? 0, y: n.y ?? 0, areaWidth: n.areaWidth, areaHeight: n.areaHeight }}
              box={box}
              color="#fff"
            />
          ) : (
            <Ring key={n.id} x={(n.x ?? 0) * box.width} y={(n.y ?? 0) * box.height} color="#fff" />
          ),
        )}
        {draft ? (
          studio && draft.areaWidth && draft.areaHeight ? (
            <StudioArea box={box} color={c.green} point={draft} />
          ) : (
            <Ring x={draft.x * box.width} y={draft.y * box.height} color={c.green} />
          )
        ) : null}
        {loading && !failed ? (
          <View style={styles.center} pointerEvents="none">
            <ActivityIndicator color="#fff" />
          </View>
        ) : null}
        {failed ? (
          <View style={[styles.center, styles.failed]}>
            <Text variant="footnote" style={styles.onBlack}>
              {w.failed}
            </Text>
            <Button
              variant="secondary"
              size="sm"
              label={w.editor.retry}
              onPress={() => {
                tapHaptic();
                tries.current = 0;
                reload();
              }}
            />
          </View>
        ) : null}
      </View>

      <Timeline
        value={duration > 0 ? ms / duration : 0}
        notes={notes}
        duration={duration}
        label={w.scrub}
        scene={scene && duration > 0 ? { from: scene.startMs / duration, to: scene.endMs / duration } : undefined}
        onSeek={(f) => (studio ? jump(f * duration) : seek(f * duration))}
      />

      <View style={[styles.controls, studio && { gap: screen.width < 340 ? 6 : 12 }]}>
        <Key icon="left" mark="1 s" label={w.back1s} onPress={() => step(-1000)} />
        <Key icon="left" mark="1 f" label={w.back1f} onPress={() => step(-frame)} />
        <Pressable
          onPress={() => {
            tapHaptic();
            if (player.playing) player.pause();
            else {
              if (duration > 0 && ms >= duration - 50) seek(loop && scene ? scene.startMs : 0);
              player.play();
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={playing ? w.pause : w.play}
          style={({ pressed }) => [styles.play, { backgroundColor: c.ink }, pressed && styles.pressed]}
        >
          <Icon name={playing ? "pause" : "play"} size={22} color={c.bg} />
        </Pressable>
        <Key icon="right" mark="1 f" label={w.fwd1f} onPress={() => step(frame)} />
        <Key icon="right" mark="1 s" label={w.fwd1s} onPress={() => step(1000)} />
      </View>
      {studio ? (
        <>
          <StudioTransport
            full={Platform.OS === "web" ? undefined : () => void view.current?.enterFullscreen().catch(showError)}
            player={player}
            ms={ms}
            duration={duration}
            loop={loop}
            toggle={scene ? () => setLoop((value) => !value) : undefined}
          />
          <StudioPlayer.Provider value={player}>{children}</StudioPlayer.Provider>
        </>
      ) : (
        <>
          <Text variant="footnote" tone="muted" style={styles.clock}>
            {`${timecode(ms)} / ${duration > 0 ? timecode(duration) : "–"}`}
          </Text>
          {children}
        </>
      )}
      {comments.count > 0 && !failed && (
        <View style={styles.comments}>
          <View style={styles.steps}>
            <Text variant="subhead" style={styles.count} accessibilityLiveRegion="polite">
              {comments.label}
            </Text>
            <IconButton
              small
              icon="left"
              label={w.previousComment}
              disabled={!comments.previous}
              onPress={() => comments.go(comments.previous)}
            />
            <IconButton
              small
              icon="right"
              label={w.nextComment}
              disabled={!comments.next}
              onPress={() => comments.go(comments.next)}
            />
          </View>
          {comments.text ? <Text variant="subhead">{comments.text}</Text> : null}
        </View>
      )}
    </View>
  );
}

/** A note's ring on the picture: where the reviewer pointed. */
function Ring({ x, y, color }: { x: number; y: number; color: string }) {
  return (
    <View
      pointerEvents="none"
      style={[styles.ring, { left: x - RING / 2, top: y - RING / 2, borderColor: color, shadowColor: "#000" }]}
    />
  );
}

/** A step key: which way, and how far under it (a second, or one frame). */
function Key({
  icon,
  mark,
  label,
  onPress,
}: {
  icon: "left" | "right";
  mark: string;
  label: string;
  onPress: () => void;
}) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.key, { backgroundColor: c.plate }, pressed && styles.pressed]}
    >
      <Icon name={icon} size={16} color={c.ink} />
      <Text variant="caption" tone="muted" style={styles.keyMark}>
        {mark}
      </Text>
    </Pressable>
  );
}

/** The timeline: a touch or a drag moves through the video; a tick marks every note's moment. */
function Timeline({
  value,
  notes,
  duration,
  label,
  onSeek,
  scene,
}: {
  scene?: { from: number; to: number };
  value: number;
  notes: VideoReviewNote[];
  duration: number;
  label: string;
  onSeek: (fraction: number) => void;
}) {
  const c = useColors();
  const box = useRef<ComponentRef<typeof View>>(null);
  const frame = useRef({ x: 0, width: 0 });
  const [drag, setDrag] = useState<number | null>(null);
  const at = (e: GestureResponderEvent) => {
    const { x, width } = frame.current;
    return width > 0 ? fraction((e.nativeEvent.pageX - x) / width) : 0;
  };
  const shown = fraction(drag ?? value);
  const ticks = useMemo(
    () =>
      duration > 0 &&
      notes.map(
        (n) =>
          n.atMs !== null && (
            <View
              key={n.id}
              pointerEvents="none"
              style={[styles.mark, { left: `${fraction(n.atMs / duration) * 100}%`, backgroundColor: c.amber }]}
            />
          ),
      ),
    [notes, duration, c.amber],
  );
  return (
    <View
      ref={box}
      style={styles.track}
      onLayout={() => box.current?.measureInWindow((x, _y, width) => (frame.current = { x, width }))}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        box.current?.measureInWindow((x, _y, width) => (frame.current = { x, width }));
        const f = at(e);
        setDrag(f);
        onSeek(f);
      }}
      onResponderMove={(e) => {
        const f = at(e);
        setDrag(f);
        onSeek(f);
      }}
      onResponderRelease={(e) => {
        onSeek(at(e));
        setDrag(null);
      }}
      onResponderTerminate={() => setDrag(null)}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(shown * 100) }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => onSeek(fraction(value + (e.nativeEvent.actionName === "increment" ? 0.05 : -0.05)))}
    >
      <View style={[styles.line, { backgroundColor: c.plate }]}>
        <View style={[styles.filled, { width: `${shown * 100}%`, backgroundColor: c.ink }]} />
      </View>
      {scene ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: `${fraction(scene.from) * 100}%`,
            width: `${Math.max(0, fraction(scene.to) - fraction(scene.from)) * 100}%`,
            height: 8,
            borderRadius: 4,
            backgroundColor: c.greenText,
          }}
        />
      ) : null}
      {ticks}
      <View style={[styles.knob, { left: `${shown * 100}%`, backgroundColor: c.ink, borderColor: c.raised }]} />
    </View>
  );
}

const RING = 44;

const styles = StyleSheet.create({
  wrap: { alignItems: "center", gap: 8 },
  picture: { backgroundColor: "#000", borderRadius: 16, overflow: "hidden" },
  center: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
  },
  // Over the player's own broken-video mark, so the words and the button stand alone.
  failed: { backgroundColor: "#000", gap: 12 },
  onBlack: { color: "#fff", textAlign: "center" },
  ring: {
    position: "absolute",
    width: RING,
    height: RING,
    borderRadius: RING / 2,
    borderWidth: 3,
    shadowOpacity: 0.5,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  track: { alignSelf: "stretch", height: 34, justifyContent: "center", marginHorizontal: 6 },
  line: { height: 4, borderRadius: 999, overflow: "hidden" },
  filled: { height: 4 },
  mark: { position: "absolute", top: 9, width: 3, height: 16, marginLeft: -1.5, borderRadius: 2 },
  knob: {
    position: "absolute",
    top: 10,
    width: 14,
    height: 14,
    marginLeft: -7,
    borderRadius: 7,
    borderWidth: 2,
  },
  comments: { alignSelf: "stretch", gap: 8, paddingVertical: 8 },
  steps: { flexDirection: "row", alignItems: "center", gap: 12 },
  count: { flex: 1, fontWeight: "600" },
  controls: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 },
  key: { width: 48, height: 48, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  keyMark: { fontVariant: ["tabular-nums"], lineHeight: 14 },
  play: { width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.75, transform: [{ scale: 0.95 }] },
  clock: { fontVariant: ["tabular-nums"] },
});
