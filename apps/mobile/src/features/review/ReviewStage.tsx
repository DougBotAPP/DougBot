import { type ReviewScene, type ReviewWords, timecode, type VideoReviewNote } from "@dougbot/client";
import { useCommentSteps } from "@dougbot/client/lib/review-comments";
import { useEventListener } from "expo";
import { useVideoPlayer, type VideoPlayer, VideoView } from "expo-video";
import {
  type ComponentRef,
  type MutableRefObject,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ActivityIndicator, type GestureResponderEvent, Platform, Pressable, StyleSheet, View } from "react-native";
import { Button, Icon, IconButton, Text } from "@/ui";
import { usePane } from "@/ui/pane";
import { useColors, useErrorToast } from "../shared/hooks";
import { tapHaptic } from "../shared/parts";
import { fraction, pictureBox, REVIEW_FPS, ringsAt } from "./logic";
import { ownSource, useReviewWords } from "./media";
import { StudioArea, StudioMark } from "./StudioMark";
import { StudioPlayer } from "./StudioThumbnails";
import { StudioTransport } from "./StudioTransport";
import type { FramePoint } from "./scene-logic";

/** How many times a failed load is tried again on its own before the error shows, and the wait before each. */
const AUTO_RETRIES = 2;
const RETRY_DELAY_MS = 1500;
const EMPTY_NOTES: VideoReviewNote[] = [];
const noopSubscribe = () => () => {};

/** Isolates 10Hz playback clock ticks to the progress/clock/overlay leaves so static controls & gestures stay idle. */
class PlayheadClock {
  value = 0;
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  set(next: number) {
    if (this.value === next) return;
    this.value = next;
    for (const listener of this.listeners) listener();
  }
}

function useClockMs(clock: PlayheadClock, active = true) {
  return useSyncExternalStore(
    active ? clock.subscribe : noopSubscribe,
    () => (active ? clock.value : 0),
    () => 0,
  );
}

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
  const [playhead] = useState(() => new PlayheadClock());
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const view = useRef<VideoView>(null);
  const container = useRef<ComponentRef<typeof View>>(null);
  const [aspect, setAspect] = useState(9 / 16);
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;
  const onPointRef = useRef(onPoint);
  onPointRef.current = onPoint;
  const studioRef = useRef(studio);
  studioRef.current = studio;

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
    playhead.set(currentTime * 1000);
    onTimeRef.current?.(currentTime * 1000);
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
      playhead.set(startMs);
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

  const seek = useCallback(
    (to: number) => {
      const end = durationRef.current > 0 ? durationRef.current : Number.POSITIVE_INFINITY;
      const at = Math.max(0, Math.min(end, to));
      player.currentTime = at / 1000;
      playhead.set(at);
      onTimeRef.current?.(at);
    },
    [playhead, player],
  );
  const jump = useCallback(
    (at: number) => {
      player.pause();
      seek(at);
    },
    [player, seek],
  );
  const seekNoteRef = useRef<(note: VideoReviewNote | undefined) => void>((note) => {
    if (note && note.atMs !== null) jump(note.atMs);
  });
  useEffect(() => {
    controls.current = {
      seekNote: (note) => seekNoteRef.current(note),
      jump,
      pause: () => player.pause(),
      now: () => player.currentTime * 1000,
    };
    return () => {
      controls.current = null;
    };
  }, [controls, jump, player]);

  const box = useMemo(
    () =>
      pictureBox(
        aspect,
        Math.min(screen.width - 32, maxWidth ?? screen.width),
        Math.round(screen.height * (studio ? 0.4 : 0.56)),
      ),
    [aspect, maxWidth, screen.height, screen.width, studio],
  );
  const marks = useMemo(
    () => (duration > 0 ? notes.filter((n) => n.atMs !== null).map((n) => (n.atMs ?? 0) / duration) : []),
    [notes, duration],
  );
  const timelineScene = useMemo(
    () => (scene && duration > 0 ? { from: scene.startMs / duration, to: scene.endMs / duration } : undefined),
    [scene, duration],
  );
  const pauseMark = useCallback(() => player.pause(), [player]);
  const onMark = useCallback(
    (point: FramePoint) => onPointRef.current?.({ ...point, atMs: Math.round(player.currentTime * 1000) }),
    [player],
  );
  const onTimelineSeek = useCallback(
    (f: number) => {
      const target = f * durationRef.current;
      if (studioRef.current) jump(target);
      else seek(target);
    },
    [jump, seek],
  );
  const enterFullscreen = useMemo(
    () => (Platform.OS === "web" ? undefined : () => void view.current?.enterFullscreen().catch(showError)),
    [showError],
  );
  const toggleLoop = useMemo(() => (scene ? () => setLoop((value) => !value) : undefined), [scene]);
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
          <StudioMark box={box} pause={pauseMark} mark={onMark} />
        ) : (
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onPicture}
            accessibilityRole="button"
            accessibilityLabel={onPoint ? w.tapHint : w.pause}
          />
        )}
        <StageRings clock={playhead} notes={notes} studio={studio} box={box} />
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

      <StageTimeline
        clock={playhead}
        duration={duration}
        marks={marks}
        label={w.scrub}
        scene={timelineScene}
        onSeek={onTimelineSeek}
      />

      <View style={[styles.controls, studio && { gap: screen.width < 340 ? 6 : 12 }]}>
        <Key icon="left" mark="1 s" label={w.back1s} onPress={() => step(-1000)} />
        <Key icon="left" mark="1 f" label={w.back1f} onPress={() => step(-frame)} />
        <Pressable
          onPress={() => {
            tapHaptic();
            if (player.playing) player.pause();
            else {
              if (duration > 0 && playhead.value >= duration - 50) seek(loop && scene ? scene.startMs : 0);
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
          <StageStudioTransport
            clock={playhead}
            full={enterFullscreen}
            player={player}
            duration={duration}
            loop={loop}
            toggle={toggleLoop}
          />
          <StudioPlayer.Provider value={player}>{children}</StudioPlayer.Provider>
        </>
      ) : (
        <>
          <StageClock clock={playhead} duration={duration} />
          {children}
        </>
      )}
      <StageComments
        clock={playhead}
        notes={notes}
        version={version}
        jump={jump}
        w={w}
        failed={failed}
        seekNoteRef={seekNoteRef}
      />
    </View>
  );
}

const StageRings = memo(function StageRings({
  clock,
  notes,
  studio,
  box,
}: {
  clock: PlayheadClock;
  notes: VideoReviewNote[];
  studio: boolean;
  box: { width: number; height: number };
}) {
  const hasPinned = useMemo(() => notes.some((n) => n.atMs !== null && n.x !== null && n.y !== null), [notes]);
  const [rings, setRings] = useState<VideoReviewNote[]>(() => (hasPinned ? ringsAt(notes, clock.value) : EMPTY_NOTES));
  useEffect(() => {
    if (!hasPinned) {
      setRings(EMPTY_NOTES);
      return;
    }
    const update = () => {
      const next = ringsAt(notes, clock.value);
      setRings((prev) => (prev.length === next.length && prev.every((item, i) => item === next[i]) ? prev : next));
    };
    update();
    return clock.subscribe(update);
  }, [clock, hasPinned, notes]);
  return (
    <>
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
    </>
  );
});

const StageTimeline = memo(function StageTimeline({
  clock,
  duration,
  marks,
  label,
  scene,
  onSeek,
}: {
  clock: PlayheadClock;
  duration: number;
  marks: number[];
  label: string;
  scene?: { from: number; to: number };
  onSeek: (fraction: number) => void;
}) {
  const ms = useClockMs(clock);
  return (
    <Timeline value={duration > 0 ? ms / duration : 0} marks={marks} label={label} scene={scene} onSeek={onSeek} />
  );
});

const StageClock = memo(function StageClock({ clock, duration }: { clock: PlayheadClock; duration: number }) {
  const ms = useClockMs(clock);
  return (
    <Text variant="footnote" tone="muted" style={styles.clock}>
      {`${timecode(ms)} / ${duration > 0 ? timecode(duration) : "–"}`}
    </Text>
  );
});

const StageStudioTransport = memo(function StageStudioTransport({
  clock,
  full,
  player,
  duration,
  loop,
  toggle,
}: {
  clock: PlayheadClock;
  full?: () => void;
  player: VideoPlayer;
  duration: number;
  loop: boolean;
  toggle?: () => void;
}) {
  const ms = useClockMs(clock);
  return <StudioTransport full={full} player={player} ms={ms} duration={duration} loop={loop} toggle={toggle} />;
});

const StageComments = memo(function StageComments({
  clock,
  notes,
  version,
  jump,
  w,
  failed,
  seekNoteRef,
}: {
  clock: PlayheadClock;
  notes: VideoReviewNote[];
  version: number;
  jump: (ms: number) => void;
  w: ReviewWords;
  failed: boolean;
  seekNoteRef: MutableRefObject<(note: VideoReviewNote | undefined) => void>;
}) {
  const hasTimed = useMemo(() => notes.some((n) => n.version === version && n.atMs !== null), [notes, version]);
  const ms = useClockMs(clock, hasTimed);
  const comments = useCommentSteps(notes, version, ms, jump, w);
  seekNoteRef.current = comments.go;
  if (comments.count === 0 || failed) return null;
  return (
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
  );
});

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
  marks,
  label,
  onSeek,
  scene,
}: {
  scene?: { from: number; to: number };
  value: number;
  marks: number[];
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
      {marks.map((m, i) => (
        <View
          // biome-ignore lint/suspicious/noArrayIndexKey: the ticks of one timeline, in the notes' order
          key={i}
          pointerEvents="none"
          style={[styles.mark, { left: `${fraction(m) * 100}%`, backgroundColor: c.amber }]}
        />
      ))}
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
