import {
  useAddReviewNote,
  useDecideVideoReview,
  useVideoReview,
  type VideoReview,
  type VideoReviewNote,
  type VideoReviewSummary,
} from "@dougbot/client";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { useCommentSteps } from "@dougbot/client/lib/review-comments";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, Dialog, DialogBody, Icon, Spinner, Textarea } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { CommentSteps } from "@/components/video-review/CommentSteps";
import { ReviewComparison } from "@/components/video-review/ReviewComparison";
import type { ReviewWords } from "@/components/video-review/words";
import { useToast } from "@/lib/toast";
import "@/components/video-review/timeline-studio.css";
import "./review-home.css";

/** `48000` → `0:48`: the mock's short clock (the full page keeps frames). */
export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function ReviewPreview({
  summary,
  w,
  asking,
  onClose,
}: {
  summary: VideoReviewSummary;
  w: ReviewWords;
  asking: boolean;
  onClose: () => void;
}) {
  const { org } = useOrg();
  const { t } = useTranslation();
  const review = useVideoReview(org.id, summary.id);
  return (
    <Dialog
      open
      title={summary.title}
      width={640}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
      closeLabel={t("common.close")}
    >
      <DialogBody>
        {review.isError ? (
          <ErrorState error={review.error} onRetry={() => void review.refetch()} />
        ) : !review.data ? (
          <Spinner />
        ) : review.data.version !== summary.version ? (
          <p>{w.feed.stale}</p>
        ) : (
          <FeaturedBody review={review.data} w={w} asking={asking} onClose={onClose} />
        )}
      </DialogBody>
    </Dialog>
  );
}

/**
 * Sent notes from the previous round keep their version number until a person checks the new work.
 */
export function shownNotes(review: VideoReview): VideoReviewNote[] {
  const now = review.notes.filter((n) => n.version === review.version);
  const before = review.notes.filter((n) => n.version === review.version - 1 && n.sent);
  const at = (n: VideoReviewNote) => n.atMs ?? n.page ?? Number.POSITIVE_INFINITY;
  return [...now, ...before].sort((a, b) => at(a) - at(b));
}

/**
 * Where this person stopped watching a version, kept in this browser (a convenience: nothing anyone else sees): the
 * piece opens there again and the timeline's lime shows how far they got, as the mock's. Seconds, per version.
 */
const watchedKey = (reviewId: string, version: number) => `agentes.review.watched.${reviewId}.${version}`;
export function watchedAt(reviewId: string, version: number): number {
  try {
    const ms = Number(localStorage.getItem(watchedKey(reviewId, version)));
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  } catch {
    return 0;
  }
}
function keepWatched(reviewId: string, version: number, ms: number) {
  try {
    if (ms > 0) localStorage.setItem(watchedKey(reviewId, version), String(Math.round(ms)));
    else localStorage.removeItem(watchedKey(reviewId, version));
  } catch {
    // No storage here (a private window): the piece opens at its start, as before.
  }
}

function FeaturedBody({
  review,
  w,
  asking,
  onClose,
}: {
  review: VideoReview;
  w: ReviewWords;
  asking: boolean;
  onClose: () => void;
}) {
  const { org, me } = useOrg();
  const api = useApi();
  const toast = useToast();
  const { t } = useTranslation();
  const video = useRef<HTMLVideoElement | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [portrait, setPortrait] = useState(false);
  const [nowMs, setNowMs] = useState(() => watchedAt(review.id, review.version));
  const [duration, setDuration] = useState(0);
  const [draft, setDraft] = useState<{ atMs: number | null } | null>(asking ? { atMs: null } : null);
  const [text, setText] = useState("");
  const addNote = useAddReviewNote(org.id, review.id);
  const decide = useDecideVideoReview(org.id, review.id);
  const design = review.medium === "design";
  const latest = review.versions.find((v) => v.version === review.version) ?? review.versions.at(-1);
  const image = latest?.pages[0] ?? review.cover;
  const imageVersion = latest?.pages[0] ? latest.version : (review.coverVersion ?? review.version);
  const notes = shownNotes(review);
  const unsent = review.notes.filter((n) => n.version === review.version && !n.sent).length;
  const maker = review.agent ?? review.sender ?? null;
  const makerShown = review.agent ? shownName(review.agent.name) : (review.sender?.name ?? "");
  const open = review.status === "in_review" && review.sender?.id !== me.user.id;
  const failed = () => toast.show(w.failed, "error");
  // Until the video says how long it is, the comments' own times stand in, so the pins have a place.
  const span = Math.max(duration, ...notes.map((n) => (n.endMs ?? n.atMs ?? 0) + 1000));

  // Playing, a fast clock for the timeline's lime (`timeupdate` comes only four times a second).
  useEffect(() => {
    const v = video.current;
    if (!playing || !v) return;
    let frame = 0;
    const tick = () => {
      setNowMs(Math.round(v.currentTime * 1000));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) void v.play()?.catch(() => {});
    else v.pause();
  }, []);
  const seek = useCallback(
    (ms: number) => {
      const to = Math.min(Math.max(0, ms), span);
      const v = video.current;
      if (v) v.currentTime = to / 1000;
      setNowMs(Math.round(to));
    },
    [span],
  );

  const comments = useCommentSteps(
    review.notes,
    review.version,
    nowMs,
    (ms) => {
      video.current?.pause();
      seek(ms);
    },
    w,
  );
  const startComment = () => {
    video.current?.pause();
    setDraft({ atMs: design ? null : Math.round((video.current?.currentTime ?? nowMs / 1000) * 1000) });
  };
  const closeDraft = () => {
    setDraft(null);
    setText("");
  };
  const busy = addNote.isPending || decide.isPending;
  const decideAs = async (decision: "approve" | "changes") => {
    try {
      await decide.mutateAsync({ decision, version: review.version });
      onClose();
    } catch {
      failed();
    }
  };
  const save = async (send: boolean) => {
    const body = text.trim();
    if (!draft || !body || busy) return;
    try {
      // Keep the requested send running even if the person closes the preview while the note saves.
      await addNote.mutateAsync({ version: review.version, atMs: draft.atMs, body });
    } catch {
      failed();
      return;
    }
    closeDraft();
    if (send) await decideAs("changes");
  };

  const who = (n: VideoReviewNote) => {
    const name = n.author?.id === me.user.id ? t("reviewHome.you") : (n.author?.name ?? "");
    const said = n.fromClient
      ? w.editor.fromPortal
      : n.sent && n.version < review.version
        ? w.version(n.version)
        : n.sent && makerShown
          ? t("reviewHome.sentTo", agentGrammar(makerShown))
          : n.voice
            ? w.voice
            : "";
    return [name, said].filter(Boolean).join(" · ");
  };
  const where = (n: VideoReviewNote) =>
    n.atMs !== null
      ? clock(n.atMs)
      : n.page !== null
        ? t("reviewHome.slide", { n: n.page })
        : design
          ? w.design.whole
          : w.whole;
  const timed = notes.filter((n) => n.atMs !== null);

  const fullLink = (
    <Link to="/org/$orgId/review/$reviewId" params={{ orgId: org.id, reviewId: review.id }} className="rh-more__link">
      {design ? t("reviewHome.openPiece") : t("reviewHome.openFull")}
      <Icon name="chevronRight" size={14} />
    </Link>
  );
  // A video also opens straight on the editor's timeline (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md).
  const full =
    design && review.versions.length < 2 ? (
      fullLink
    ) : (
      <span className="vr-tl-links">
        <ReviewComparison review={review} w={w} video={video} />
        {fullLink}
        {!design && (
          <Link
            to="/org/$orgId/review/$reviewId"
            params={{ orgId: org.id, reviewId: review.id }}
            search={{ tab: "timeline" }}
            className="rh-more__link"
          >
            {w.timeline.tabs.timeline}
            <Icon name="chevronRight" size={14} />
          </Link>
        )}
      </span>
    );

  return (
    <section className="rh-feature" aria-label={review.title}>
      <div
        className="rh-player"
        data-playing={playing || undefined}
        data-design={design || undefined}
        data-portrait={portrait || undefined}
      >
        {design ? (
          image ? (
            <img
              className="rh-player__media"
              src={
                api.videoReviews?.pageUrl?.(org.id, review.id, imageVersion, 1, { w: 1080 }) ??
                api.artifacts.fileUrl(org.id, image)
              }
              alt=""
            />
          ) : null
        ) : (
          latest && (
            // biome-ignore lint/a11y/useMediaCaption: a cut in review has no captions yet; its comments say what is in it.
            <video
              ref={video}
              className="rh-player__media"
              src={
                api.videoReviews?.videoUrl(org.id, review.id, latest.version, { original: false }) ??
                api.artifacts.fileUrl(org.id, latest.artifactId)
              }
              playsInline
              preload="metadata"
              onClick={toggle}
              onLoadedMetadata={(e) => {
                setDuration(e.currentTarget.duration * 1000 || 0);
                // Back where this person stopped (`watchedAt`), unless that was its end.
                const back = watchedAt(review.id, review.version);
                if (back > 0 && back < e.currentTarget.duration * 1000 - 500) e.currentTarget.currentTime = back / 1000;
                // A cut taller than wide (a reel) gets a frame of its own shape, never pillarboxed in a 16:9 box.
                setPortrait(e.currentTarget.videoHeight > e.currentTarget.videoWidth);
              }}
              onPlay={() => setPlaying(true)}
              onPause={(e) => {
                setPlaying(false);
                setNowMs(Math.round(e.currentTarget.currentTime * 1000));
                keepWatched(review.id, review.version, e.currentTarget.currentTime * 1000);
              }}
              onEnded={() => {
                setPlaying(false);
                keepWatched(review.id, review.version, 0);
              }}
              onSeeked={(e) => setNowMs(Math.round(e.currentTarget.currentTime * 1000))}
            />
          )
        )}
        {!design && (
          <button type="button" className="rh-player__play" aria-label={playing ? w.pause : w.play} onClick={toggle}>
            <Icon name={playing ? "pause" : "play"} size={20} />
          </button>
        )}
        <div className="rh-player__caption">
          {/* The title opens the full review too (on a phone it is the way there: phone.html has no link under it). */}
          <Link
            to="/org/$orgId/review/$reviewId"
            params={{ orgId: org.id, reviewId: review.id }}
            className="rh-player__title"
          >
            {/* The dot stays with the title: a narrow frame breaks before the version, never before the dot. */}
            {review.title}
            {"\u00a0· "}
            {t("reviewHome.version", { n: review.version })}
          </Link>
          <span>{[makerShown, review.client, duration > 0 ? clock(duration) : ""].filter(Boolean).join(" · ")}</span>
        </div>
      </div>

      {!design && (
        <>
          <Timeline nowMs={nowMs} span={span} notes={timed} all={notes} onSeek={seek} onNote={comments.go} w={w} />
          {latest && <CommentSteps steps={comments} w={w} />}
        </>
      )}

      <div className="rh-notes vd-card">
        {notes.length === 0 ? (
          <p className="rh-notes__none">{open ? t("reviewHome.noComments") : t("reviewHome.noCommentsClosed")}</p>
        ) : (
          <ul className="rh-notes__list" aria-label={t("reviewHome.comments")}>
            {notes.map((n) => (
              <li key={n.id} className="rh-note" data-previous={(n.sent && n.version < review.version) || undefined}>
                {n.atMs !== null && !design ? (
                  <button
                    type="button"
                    className="rh-tc"
                    onClick={() => comments.go(n)}
                    aria-current={comments.current?.id === n.id || undefined}
                  >
                    {where(n)}
                  </button>
                ) : (
                  <span className="rh-tc rh-tc--whole">{where(n)}</span>
                )}
                <span className="rh-note__text">
                  <span className="rh-note__body">{n.body || (n.kind ? w.kinds[n.kind] : "")}</span>
                  <small>{who(n)}</small>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {draft && open && (
        <div className="rh-draft vd-card">
          <span className="rh-tc">{draft.atMs !== null ? clock(draft.atMs) : design ? w.design.whole : w.whole}</span>
          <Textarea
            autoFocus
            disabled={busy}
            rows={2}
            value={text}
            aria-label={
              draft.atMs !== null ? t("reviewHome.commentAt", { time: clock(draft.atMs) }) : t("reviewHome.comment")
            }
            placeholder={t("reviewHome.commentPlaceholder")}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                save(false);
              }
              if (e.key === "Escape") closeDraft();
            }}
          />
          <div className="rh-draft__acts">
            <Button size="sm" variant="ghost" disabled={busy} onClick={closeDraft}>
              {w.cancel}
            </Button>
            <Button size="sm" disabled={!text.trim() || busy} onClick={() => save(false)}>
              {w.save}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!maker || !text.trim()}
              loading={busy}
              onClick={() => save(true)}
            >
              {w.feed.changes}
            </Button>
          </div>
        </div>
      )}

      {open ? (
        <>
          {!maker && <p className="rh-more__line">{w.agentGone}</p>}
          {confirming && <p className="rh-more__line">{w.feed.approveConfirm}</p>}
          {!draft && (
            <div className="rh-acts">
              <Button
                variant="primary"
                className="rh-act rh-act--go"
                disabled={!maker || busy}
                loading={decide.isPending && decide.variables?.decision === "approve"}
                onClick={() => {
                  if (confirming) void decideAs("approve");
                  else {
                    video.current?.pause();
                    setConfirming(true);
                  }
                }}
              >
                {w.approve}
              </Button>
              <Button
                variant="default"
                className="rh-act"
                disabled={busy}
                onClick={confirming ? () => setConfirming(false) : startComment}
              >
                {confirming ? w.cancel : design ? w.design.comment : t("reviewHome.comment")}
              </Button>
            </div>
          )}
          <div className="rh-more">
            {unsent > 0 && maker && !draft && !confirming && (
              <Button
                size="sm"
                variant="ghost"
                icon="edit"
                loading={decide.isPending && decide.variables?.decision === "changes"}
                onClick={() => decideAs("changes")}
              >
                {t("reviewHome.askChanges", { count: unsent })}
              </Button>
            )}
            {full}
          </div>
        </>
      ) : (
        <div className="rh-more">
          <span className="rh-more__line">
            {review.status === "archived"
              ? w.status.archived
              : review.status === "in_review"
                ? w.status.in_review
                : review.status === "changes"
                  ? review.sender
                    ? w.editor.waitingNext(review.sender.name, review.version + 1)
                    : w.waitingNext(review.version + 1)
                  : review.decidedBy
                    ? w.approvedBy(review.decidedBy.name)
                    : w.status.approved}
          </span>
          {full}
        </div>
      )}
    </section>
  );
}

/** Under the picture: the lime up to where it plays, each timed comment as a numbered pin; a press seeks. */
function Timeline({
  nowMs,
  span,
  notes,
  all,
  onSeek,
  onNote,
  w,
}: {
  nowMs: number;
  span: number;
  notes: VideoReviewNote[];
  all: VideoReviewNote[];
  onSeek: (ms: number) => void;
  onNote: (note: VideoReviewNote) => void;
  w: ReviewWords;
}) {
  const { t } = useTranslation();
  const bar = useRef<HTMLDivElement>(null);
  const pct = (ms: number) => `${span > 0 ? Math.min(100, Math.max(0, (ms / span) * 100)) : 0}%`;
  const msAt = (clientX: number) => {
    const box = bar.current?.getBoundingClientRect();
    if (!box || box.width === 0) return 0;
    return Math.round(Math.min(1, Math.max(0, (clientX - box.left) / box.width)) * span);
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    onSeek(msAt(e.clientX));
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) onSeek(msAt(e.clientX));
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      onSeek(nowMs + (e.key === "ArrowLeft" ? -1000 : 1000));
    }
  };
  return (
    <div className="rh-tl">
      <div
        ref={bar}
        className="rh-tl__bar"
        role="slider"
        tabIndex={0}
        aria-label={w.scrub}
        aria-valuemin={0}
        aria-valuemax={Math.round(span)}
        aria-valuenow={Math.round(nowMs)}
        aria-valuetext={clock(nowMs)}
        onPointerDown={down}
        onPointerMove={move}
        onKeyDown={key}
      >
        <span className="rh-tl__line" />
        <span className="rh-tl__done" style={{ width: pct(nowMs) }} />
      </div>
      <ul className="rh-tl__pins" aria-label={t("reviewHome.pins")}>
        {notes.map((n) => {
          const number = all.indexOf(n) + 1;
          return (
            <li key={n.id} style={{ insetInlineStart: pct(n.atMs ?? 0) }}>
              <button
                type="button"
                className="rh-pin"
                aria-label={t("reviewHome.pin", { n: number, time: clock(n.atMs ?? 0) })}
                onClick={() => onNote(n)}
              >
                {number}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
