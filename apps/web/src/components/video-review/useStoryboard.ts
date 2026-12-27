import {
  type ReviewScene,
  useReviewScenes,
  useVideoReviews,
  type VideoReview,
  type VideoReviewNote,
  type VideoReviewVersion,
} from "@dougbot/client";
import { filmSlots, inScene, sceneIndex, timedScenes } from "@dougbot/client/lib/film-review";
import { useNavigate } from "@tanstack/react-router";
import { type RefObject, useCallback, useMemo, useState } from "react";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import type { ReviewWords } from "./words";

function setPlayerRef(ref: RefObject<string | null>, value: string | null) {
  ref.current = value;
}

function seekVideo(el: HTMLVideoElement, seconds: number) {
  el.currentTime = seconds;
}

export function useStoryboard(
  review: VideoReview,
  shown: VideoReviewVersion | undefined,
  notes: VideoReviewNote[],
  duration: number,
  nowMs: number,
  video: RefObject<HTMLVideoElement | null>,
  asking: boolean,
  w: ReviewWords,
  player: RefObject<string | null>,
  enabled: boolean,
  project?: string,
) {
  const { org } = useOrg();
  const recent = useVideoReviews(org.id, enabled && !!review.taskId && !review.filmParts);
  const slots = useMemo(() => (enabled ? filmSlots(review, recent.data ?? []) : []), [enabled, review, recent.data]);
  const slot = slots.findIndex((p) => p.review?.id === review.id);
  const shownScenes = shown?.scenes;
  const scenes = useMemo(
    () => (!enabled ? [] : shownScenes?.length ? shownScenes : timedScenes(duration)),
    [shownScenes, duration, enabled],
  );
  const index = sceneIndex(scenes, nowMs);
  const [whole, setWhole] = useState(false);
  const [showParts, setParts] = useState(true);
  const parts = slots.length > 1 && (showParts || scenes.length < 2);
  const segmented = !parts && scenes.length > 1;
  const scene = scenes[index];
  const inView = useMemo(
    () => (scene && segmented && !whole ? notes.filter((n) => inScene(n, scene, index === scenes.length - 1)) : notes),
    [index, notes, scene, scenes.length, segmented, whole],
  );
  const [looping, setLoop] = useState<ReviewScene | null>(null);
  const loop = scenes.find((s) => s.startMs === looping?.startMs && s.endMs === looping.endMs) ?? null;
  const [continuous, setContinuous] = useState(() => player.current === review.id);
  const [editing, setEditing] = useState<{
    scenes: ReviewScene[];
    index: number;
    nowMs: number;
    version: number;
    previous: ReviewScene[];
  } | null>(null);
  const edit = () => {
    if (!shown) return;
    video.current?.pause();
    setLoop(null);
    setEditing({ scenes, index, nowMs, version: shown.version, previous: shown.scenes ?? [] });
  };
  const toast = useToast();
  const navigate = useNavigate();
  const save = useReviewScenes(org.id, review.id);
  const update = (next: ReviewScene[], done?: () => void) => {
    const end = next.at(-1)?.endMs;
    if (!shown || !end || save.isPending) return;
    save.mutate(
      {
        version: editing?.version ?? shown.version,
        scenes: next,
        durationMs: end,
        previous: editing?.previous ?? shown.scenes ?? [],
      },
      {
        onSuccess: () => {
          setLoop(null);
          done?.();
        },
        onError: (e) =>
          toast.show(
            (e as { code?: string })?.code === "video_review.stale_scenes" ? w.studio.stale : w.failed,
            "error",
          ),
      },
    );
  };
  const visit = useCallback(
    (id: string, play = false) => {
      if (asking) {
        toast.show(w.studio.unsaved, "error");
        return;
      }
      video.current?.pause();
      setPlayerRef(player, play ? id : null);
      void navigate({
        to: "/org/$orgId/video-studio/review/$reviewId",
        params: { orgId: org.id, reviewId: id },
        search: { project },
        replace: play,
      });
    },
    [asking, toast, video, player, navigate, org.id, w, project],
  );
  const advance = () => {
    if (!continuous || !parts || shown?.version !== review.version || asking) return;
    const next = slots[slot + 1];
    if (next?.review?.artifactId && next.review.status !== "archived") visit(next.review.id, true);
    else {
      setContinuous(false);
      if (next) toast.show(w.studio.gap, "error");
    }
  };
  const jump = useCallback(
    (ms: number) => {
      const v = video.current;
      if (!v) return;
      v.pause();
      setLoop(null);
      seekVideo(v, ms / 1000);
    },
    [video],
  );
  const show = useCallback((film: boolean) => {
    setParts(film);
    setLoop(null);
    setContinuous(false);
  }, []);
  const toggleLoop = () => {
    if (!scene || loop) {
      setLoop(null);
      return;
    }
    jump(scene.startMs);
    setLoop(scene);
    void video.current?.play()?.catch(() => {});
  };
  const sequence = useCallback(() => {
    if (shown?.version !== review.version) return;
    if (continuous) {
      setContinuous(false);
      return;
    }
    setContinuous(true);
    setLoop(null);
    void video.current?.play()?.catch(() => {});
  }, [continuous, video, shown?.version, review.version]);
  return {
    scenes,
    scene,
    index,
    slots,
    slot,
    parts,
    segmented,
    show,
    inView,
    whole,
    setWhole,
    loop,
    setLoop,
    toggleLoop,
    continuous,
    sequence,
    advance,
    edit,
    editing,
    setEditing,
    busy: save.isPending,
    update,
    visit,
    jump,
  };
}
