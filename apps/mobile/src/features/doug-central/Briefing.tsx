import { useDougCentralAudioUrl, useDougCentralBriefing } from "@dougbot/client";
import type { DougCentralBriefing, DougCentralChapter } from "@dougbot/client/lib/doug-central";
import { briefingSeconds, clockOf } from "@dougbot/client/lib/doug-central-view";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { appHeaders, readCookie } from "@/lib/auth";
import { haptics, Icon, IconButton, PressScale, SkeletonList, Text, useTheme } from "@/ui";
import { glassLook } from "@/ui/glass-look";
import { playingId, startPlayback, stopPlayback, subscribePlayback } from "../voice/playback";
import { DougId } from "./DougMark";
import { CentralSheet, Notice, SheetTitle } from "./Sheets";

/**
 * The header's "▶ Ouvir ronda" (docs/adr/doug-0212-doug-central.md §5, addendum of the phone): a compact pill with the
 * round's length, or its chapters where there is no voice.
 */
export function RondaButton({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const { colors, scheme } = useTheme();
  const briefing = useDougCentralBriefing(true);
  const seconds = briefingSeconds(briefing.data);
  const chapters = briefing.data?.chapters.length ?? 0;
  const length = briefing.data
    ? briefing.data.audioAvailable && seconds > 0
      ? clockOf(seconds)
      : t("dougCentral.listen.chapters", { count: chapters })
    : null;
  const look = glassLook(scheme, "plate");
  return (
    <PressScale
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel={length ? `${t("dougCentral.listen.button")}, ${length}` : t("dougCentral.listen.button")}
      hitSlop={6}
      style={[styles.pill, { backgroundColor: look.solid, borderColor: colors.line }]}
      contentStyle={styles.pillIn}
    >
      <View style={[styles.play, { backgroundColor: colors.green }]}>
        <Icon name="play" size={12} color={colors.greenInk} />
      </View>
      <Text variant="footnote" numberOfLines={1} style={styles.pillText}>
        {t("dougCentral.listen.button")}
      </Text>
      {length ? (
        <Text variant="caption" tone="muted" numberOfLines={1}>
          {length}
        </Text>
      ) : null}
    </PressScale>
  );
}

/**
 * The round: each Doug's chapter, read aloud one after the other by the app's one player (expo-audio, the session's
 * cookie with each request), with play and pause, how far it got, and each chapter pressed to start there; ↗ opens
 * that Doug. Where the voice isn't available it reads instead, and a chapter whose audio didn't load says so.
 */
export function BriefingSheet({
  open,
  onClose,
  onGoTo,
}: {
  open: boolean;
  onClose: () => void;
  onGoTo: (orgId: string) => void;
}) {
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  const handleGone = useCallback(() => setRendered(false), []);
  return (
    <CentralSheet open={open} onClose={onClose} onGone={handleGone}>
      {rendered ? <BriefingBody open={open} onClose={onClose} onGoTo={onGoTo} /> : null}
    </CentralSheet>
  );
}

function BriefingBody({
  open,
  onClose,
  onGoTo,
}: {
  open: boolean;
  onClose: () => void;
  onGoTo: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const briefing = useDougCentralBriefing(true);
  const data = briefing.data;
  const handleGoTo = useCallback(
    (orgId: string) => {
      onClose();
      onGoTo(orgId);
    },
    [onClose, onGoTo],
  );
  return (
    <View style={styles.body}>
      <SheetTitle title={t("dougCentral.listen.title")} subtitle={t("dougCentral.listen.subtitle")} />
      {briefing.isPending ? (
        <View accessibilityLabel={t("dougCentral.listen.loading")}>
          <SkeletonList rows={3} />
        </View>
      ) : briefing.isError || !data ? (
        <Notice icon="info" tone="danger" text={t("dougCentral.listen.failed")} />
      ) : data.chapters.length === 0 ? (
        <Text variant="footnote" tone="muted">
          {t("dougCentral.listen.empty")}
        </Text>
      ) : open ? (
        <Chapters briefing={data} onGoTo={handleGoTo} />
      ) : null}
    </View>
  );
}

/** Isolated progress bar so playback ticks never re-render the chapter list or sheet header. */
function BriefingProgress({
  index,
  total,
  subscribe,
}: {
  index: number;
  total: number;
  subscribe: (listener: (value: number) => void) => () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [progress, setProgress] = useState(0);
  useEffect(() => subscribe(setProgress), [subscribe]);
  const overall = total > 0 ? Math.min(1, (index + progress) / total) : 0;
  return (
    <View
      style={[styles.track, { backgroundColor: colors.line }]}
      accessibilityRole="progressbar"
      accessibilityLabel={t("dougCentral.listen.progress")}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(overall * 100) }}
    >
      <View style={[styles.fill, { width: `${overall * 100}%`, backgroundColor: colors.green }]} />
    </View>
  );
}

function Chapters({ briefing, onGoTo }: { briefing: DougCentralBriefing; onGoTo: (orgId: string) => void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const playable = briefing.audioAvailable;
  const total = briefing.chapters.length;
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  // Current chapter fraction kept outside React state so progress events only update `BriefingProgress`.
  const progressRef = useRef(0);
  const progressListener = useRef<((value: number) => void) | null>(null);
  const setProgress = useCallback((value: number) => {
    progressRef.current = value;
    progressListener.current?.(value);
  }, []);
  const subscribeProgress = useCallback((listener: (value: number) => void) => {
    progressListener.current = listener;
    listener(progressRef.current);
    return () => {
      if (progressListener.current === listener) progressListener.current = null;
    };
  }, []);
  // Where a paused chapter goes on from (a fraction of it), read when it plays again.
  const resumeAt = useRef(0);
  const chapter = briefing.chapters[index] ?? null;
  const src = useDougCentralAudioUrl(playable && chapter?.audio ? chapter.orgId : null);
  const id = `doug-central-round:${chapter?.orgId ?? ""}`;

  // Plays the chapter in front while `playing`; the next one starts when it ends. Only these three start or stop it:
  // the rest is read as it is when it starts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only playing, the chapter and its address drive the player
  useEffect(() => {
    if (!playing || !chapter) return;
    if (!src) {
      // A chapter with no voice of its own: read here, and the round goes on.
      setFailed((f) => new Set([...f, chapter.orgId]));
      if (index + 1 < total) setIndex(index + 1);
      else setPlaying(false);
      return;
    }
    let alive = true;
    const from = resumeAt.current;
    resumeAt.current = 0;
    void readCookie().then((cookie) => {
      if (!alive) return;
      void startPlayback({
        id,
        source: { uri: src, headers: appHeaders(cookie) },
        durationMs: 0,
        from,
        speed: 1,
        title: chapter.name,
        onProgress: (f) => {
          if (alive) setProgress(f);
        },
        onEnd: () => {
          if (!alive) return;
          if (index + 1 < total) {
            setProgress(0);
            setIndex(index + 1);
          } else {
            setPlaying(false);
            setProgress(1);
          }
        },
        onError: () => {
          if (!alive) return;
          setFailed((f) => new Set([...f, chapter.orgId]));
          setPlaying(false);
        },
      });
    });
    return () => {
      alive = false;
      if (playingId() === id) stopPlayback();
    };
  }, [playing, src, index]);

  // Another sound taking the player (a voice message) pauses the round; the player stopping between two chapters
  // doesn't.
  useEffect(
    () =>
      subscribePlayback(() => {
        const now = playingId();
        if (now !== null && now !== id) setPlaying(false);
      }),
    [id],
  );
  // The sheet closed: the round stops with it.
  useEffect(
    () => () => {
      if (playingId()?.startsWith("doug-central-round:")) stopPlayback();
    },
    [],
  );

  const toggle = () => {
    haptics.light();
    if (playing) {
      resumeAt.current = progressRef.current < 0.998 ? progressRef.current : 0;
      setPlaying(false);
    } else setPlaying(true);
  };
  const start = useCallback(
    (i: number) => {
      haptics.selection();
      resumeAt.current = 0;
      setProgress(0);
      setIndex(i);
      setPlaying(true);
    },
    [setProgress],
  );
  return (
    <View style={styles.chapters}>
      {playable ? (
        <View style={[styles.player, { borderColor: colors.line }]}>
          <IconButton
            icon={playing ? "pause" : "play"}
            plate
            label={playing ? t("dougCentral.listen.pause") : t("dougCentral.listen.play")}
            onPress={toggle}
          />
          <View style={styles.playerLine}>
            <View style={styles.now}>
              {chapter ? (
                <DougId color={chapter.color} name={t("dougCentral.dougFallback")} workspace={chapter.name} size={22} />
              ) : null}
              <Text variant="caption" tone="muted">
                {`${index + 1}/${total}`}
              </Text>
            </View>
            <BriefingProgress index={index} total={total} subscribe={subscribeProgress} />
          </View>
        </View>
      ) : (
        <Notice icon="info" text={t("dougCentral.listen.readInstead")} />
      )}
      {briefing.chapters.map((c, i) => (
        <ChapterRow
          key={c.orgId}
          index={i}
          chapter={c}
          current={playable && i === index}
          failed={failed.has(c.orgId)}
          canPlay={playable && Boolean(c.audio)}
          onPlayIndex={start}
          onGoTo={onGoTo}
        />
      ))}
    </View>
  );
}

const ChapterRow = memo(function ChapterRow({
  index,
  chapter,
  current,
  failed,
  canPlay,
  onPlayIndex,
  onGoTo,
}: {
  index: number;
  chapter: DougCentralChapter;
  current: boolean;
  failed: boolean;
  canPlay: boolean;
  onPlayIndex: (index: number) => void;
  onGoTo: (orgId: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const head = <DougId color={chapter.color} name={t("dougCentral.dougFallback")} workspace={chapter.name} size={24} />;
  return (
    <View
      style={[styles.chapter, { borderColor: current ? colors.green : colors.line }]}
      accessibilityState={{ selected: current }}
    >
      <View style={styles.chapterHead}>
        {canPlay ? (
          <PressScale
            onPress={() => onPlayIndex(index)}
            accessibilityRole="button"
            accessibilityLabel={`${t("dougCentral.listen.play")}: ${chapter.name}`}
            style={styles.chapterPlay}
            contentStyle={styles.chapterPlayIn}
          >
            {head}
            <Icon name="play" size={14} color={colors.ink2} />
          </PressScale>
        ) : (
          <View style={styles.chapterPlay}>{head}</View>
        )}
        <IconButton small icon="out" label={t("dougCentral.listen.goTo")} onPress={() => onGoTo(chapter.orgId)} />
      </View>
      {failed ? (
        <Text variant="caption" style={{ color: colors.amber }}>
          {t("dougCentral.listen.audioFailed")}
        </Text>
      ) : null}
      <Text variant="footnote" tone="ink2">
        {chapter.state === "unavailable" ? t("dougCentral.listen.unavailable") : chapter.text}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  pill: { height: 32, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  pillIn: { flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 4, paddingRight: 10 },
  play: { width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  pillText: { fontWeight: "600" },
  body: { gap: 16, paddingTop: 4 },
  chapters: { gap: 10 },
  player: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: 12,
  },
  playerLine: { flex: 1, minWidth: 0, gap: 8 },
  now: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  track: { height: 4, borderRadius: 2, overflow: "hidden" },
  fill: { height: 4, borderRadius: 2 },
  chapter: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 12, gap: 6 },
  chapterHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  chapterPlay: { flex: 1, minWidth: 0, minHeight: 36 },
  chapterPlayIn: { flexDirection: "row", alignItems: "center", gap: 8 },
});
