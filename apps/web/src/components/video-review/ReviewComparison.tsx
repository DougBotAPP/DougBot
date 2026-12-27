import { cacheMessage, keys, type VideoReview, type VideoReviewNote } from "@dougbot/client";
import { mayAsk } from "@dougbot/client/lib/audience";
import { can } from "@dougbot/client/lib/permissions";
import { rightHandOf } from "@dougbot/client/lib/right-hand-id";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, Dialog, DialogBody, Segmented, Select, Spinner } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { NoteAttachments } from "./Attachments";
import { ComparisonSource } from "./ComparisonSource";
import { askForComparison, MAX_PAIRS, type Pair, pageImage } from "./comparison";
import { type FrameBox, FrameMark } from "./FrameMark";
import { usePairedVideo } from "./usePairedVideo";
import { type ReviewWords, timecode } from "./words";
import "./review-comparison.css";

type Props = { review: VideoReview; w: ReviewWords };

/** Kept over the review so closing it returns to the same decision, draft and position. */
export function ReviewComparison({
  review,
  w,
  video,
  version,
}: Props & { video?: RefObject<HTMLVideoElement | null>; version?: number }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (review.versions.length < 2) return null;
  return (
    <>
      <Button
        size="sm"
        icon="layers"
        onClick={() => {
          video?.current?.pause();
          setOpen(true);
        }}
      >
        {w.compare.title}
      </Button>
      {open && (
        <Dialog open width={1120} onOpenChange={setOpen} title={w.compare.title} closeLabel={t("common.close")}>
          <DialogBody className="vr-compare">
            <Versions key={`${review.id}:${review.version}`} review={review} w={w} version={version} />
          </DialogBody>
        </Dialog>
      )}
    </>
  );
}

function Versions({ review, w, version }: Props & { version?: number }) {
  const list = review.versions;
  const [left, setLeft] = useState(version && version < review.version ? version : list.at(-2)?.version);
  const [right, setRight] = useState(review.version);
  const before = list.find((v) => v.version === left);
  const after = list.find((v) => v.version === right);
  const [mode, setMode] = useState<"side" | "wipe">("side");
  const [attempt, retry] = useState(0);
  if (!before || !after) return <p>{w.feed.stale}</p>;
  const labels = [w.compare.before, w.compare.after];
  const choices = [
    list.filter((v) => v.version < after.version),
    list.filter((v) => v.version > before.version),
  ] as const;
  return (
    <div className="vr-compare__body">
      <div className="vr-compare__tools">
        <div className="vr-compare__versions">
          {labels.map((label, i) =>
            list.length === 2 ? (
              <strong key={label}>
                {label} · {w.version(i ? after.version : before.version)}
              </strong>
            ) : (
              <Select
                key={label}
                size="sm"
                aria-label={label}
                value={String(i ? right : left)}
                options={choices[i ? 1 : 0].map((v) => ({
                  value: String(v.version),
                  label: `${label} · ${w.version(v.version)}`,
                }))}
                onValueChange={(v) => (i ? setRight(Number(v)) : setLeft(Number(v)))}
              />
            ),
          )}
        </div>
        <Segmented
          size="sm"
          block
          label={w.compare.mode}
          value={mode}
          onValueChange={setMode}
          options={[
            { value: "side", label: w.compare.side },
            { value: "wipe", label: w.compare.wipe },
          ]}
        />
      </div>
      <Comparison
        key={`${left}:${right}:${attempt}`}
        review={review}
        w={w}
        pair={[before, after]}
        overlay={mode === "wipe"}
        retry={() => retry(attempt + 1)}
      />
    </div>
  );
}

function place(note: VideoReviewNote, video: boolean, w: ReviewWords) {
  if (note.page !== null) return w.design.slideShort(note.page);
  if (note.atMs !== null)
    return [timecode(note.atMs), note.endMs !== null ? timecode(note.endMs) : ""].filter(Boolean).join(" – ");
  return video ? w.whole : w.design.whole;
}

/** The point is a fraction of the actual picture, excluding the bars around a differently shaped cut. */
function Locator({ note, box }: { note: VideoReviewNote; box: RefObject<HTMLDivElement | null> }) {
  const [frame, setFrame] = useState<FrameBox>();
  useEffect(() => {
    const parent = box.current;
    const media = parent?.querySelector("img,video");
    if (!parent || !media || !(media instanceof HTMLVideoElement || media instanceof HTMLImageElement)) return;
    function measure() {
      if (!parent || !media || note.x === null || note.y === null) return;
      const [width, height] =
        media instanceof HTMLVideoElement
          ? [media.videoWidth, media.videoHeight]
          : media instanceof HTMLImageElement
            ? [media.naturalWidth, media.naturalHeight]
            : [0, 0];
      if (!width || !height) return;
      const scale = Math.min(parent.clientWidth / width, parent.clientHeight / height);
      setFrame({
        boxWidth: parent.clientWidth,
        boxHeight: parent.clientHeight,
        left: (parent.clientWidth - width * scale) / 2,
        top: (parent.clientHeight - height * scale) / 2,
        width: width * scale,
        height: height * scale,
      });
    }
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    media.addEventListener("load", measure);
    media.addEventListener("loadedmetadata", measure);
    measure();
    return () => {
      observer.disconnect();
      media.removeEventListener("load", measure);
      media.removeEventListener("loadedmetadata", measure);
    };
  }, [note, box]);
  return frame ? <FrameMark frame={frame} spot={note} /> : null;
}

function Comparison({ review, w, pair, overlay, retry }: Props & { pair: Pair; overlay: boolean; retry: () => void }) {
  const api = useApi();
  const { org } = useOrg();
  const query = useQueryClient();
  const dir = useDirectory(org.id);
  const [a, b] = pair;
  const video = review.medium === "video";
  const requests = review.notes.filter((note) => note.version === a.version && note.sent);
  const [selected, select] = useState<string>();
  const picked = requests.find((n) => n.id === selected);
  const [slide, setSlide] = useState(1);
  const [countA, setCountA] = useState(a.pages.length);
  const [countB, setCountB] = useState(b.pages.length);
  const count = Math.max(1, countA, countB, a.pages.length, b.pages.length);
  const [split, setSplit] = useState(50);
  const transport = usePairedVideo();
  const oldBox = useRef<HTMLDivElement>(null);
  const newBox = useRef<HTMLDivElement>(null);
  const agents = dir.agents.filter((agent) => mayAsk(org, agent) && !agent.former);
  const [choice, choose] = useState<string>();
  const agent =
    agents.find((item) => item.id === choice) ??
    rightHandOf(agents) ??
    agents.find((item) => item.id === review.agent?.id) ??
    agents[0];
  const check = useMutation({
    mutationFn: async (agentId: string) => {
      transport.pause();
      return askForComparison({
        api,
        orgId: org.id,
        review,
        pair,
        requests,
        agentId,
        words: w,
        current: video ? transport.now : slide,
        players: transport.players.current.filter((v): v is HTMLVideoElement => !!v),
      });
    },
    onSuccess: (message) => {
      cacheMessage(query, org.id, message);
      void query.invalidateQueries({ queryKey: keys.dms(org.id) });
    },
  });
  const comparable = video
    ? transport.ready && !transport.failed
    : a.pages.some((_, i) => pair.every((v) => v.pages[i] && !v.missingPages?.includes(i + 1)));
  function visit(note: VideoReviewNote) {
    select(note.id);
    if (video) transport.seek(note.atMs ?? transport.now);
    else if (note.page) setSlide(note.page);
  }
  const pin =
    picked &&
    picked.x !== null &&
    picked.y !== null &&
    (video
      ? picked.atMs !== null && transport.now >= picked.atMs && transport.now <= (picked.endMs ?? picked.atMs + 400)
      : picked.page === slide)
      ? picked
      : null;
  const c = w.compare;
  return (
    <>
      <div className="vr-compare__stage" data-overlay={overlay || undefined}>
        {pair.map((v, i) => {
          const title = `${i ? c.after : c.before} · ${w.version(v.version)}`;
          const url = video ? null : pageImage(api, org.id, review.id, v, slide);
          const box = i ? newBox : oldBox;
          const ended = video && transport.ready && transport.now >= (transport.lengths[i] ?? 0);
          return (
            <div
              key={v.version}
              className="vr-compare__frame"
              ref={box}
              style={overlay ? { clipPath: i ? `inset(0 0 0 ${split}%)` : `inset(0 ${100 - split}% 0 0)` } : undefined}
            >
              {video ? (
                <video
                  ref={(el) => {
                    transport.players.current[i] = el;
                  }}
                  aria-label={title}
                  playsInline
                  preload="auto"
                  muted={transport.sound !== i}
                  src={api.videoReviews?.videoUrl(org.id, review.id, v.version)}
                  onLoadedMetadata={(event) => transport.metadata(i, event.currentTarget)}
                  onError={() => {
                    transport.pause();
                    transport.setFailed(true);
                  }}
                />
              ) : url ? (
                <img key={url} src={url} alt={title} onError={() => transport.setFailed(true)} />
              ) : !v.pages.length && v.source ? (
                <ComparisonSource
                  reviewId={review.id}
                  version={v.version}
                  w={w}
                  slide={slide}
                  onCount={i ? setCountB : setCountA}
                />
              ) : (
                <span>{v.missingPages?.includes(slide) ? c.removed : c.missing}</span>
              )}
              {ended && (
                <span className="vr-compare__end">
                  {c.ended} · {w.version(v.version)}
                </span>
              )}
              {pin && !ended && (video || url) && <Locator key={pin.id} note={pin} box={box} />}
            </div>
          );
        })}
        {video && check.isPending && (
          <div className="vr-compare__sampling">
            <Spinner />
          </div>
        )}
        {overlay && <span className="vr-compare__line" style={{ left: `${split}%` }} aria-hidden="true" />}
      </div>
      {overlay && (
        <input
          type="range"
          min={0}
          max={100}
          value={split}
          aria-label={c.divider}
          onChange={(e) => setSplit(Number(e.target.value))}
        />
      )}
      {transport.failed && (
        <div className="vr-compare__row" role="alert">
          {c.removed}
          <Button size="sm" onClick={retry}>
            {c.retry}
          </Button>
        </div>
      )}
      {video ? (
        <div className="vr-compare__row">
          <Button
            size="sm"
            iconOnly
            icon={transport.playing ? "pause" : "play"}
            aria-label={transport.playing ? w.pause : w.play}
            onClick={transport.toggle}
            disabled={!comparable || check.isPending}
          />
          <input
            type="range"
            min={0}
            max={transport.duration}
            step={1}
            value={transport.now}
            aria-label={w.scrub}
            aria-valuetext={timecode(transport.now)}
            onChange={(e) => {
              select(undefined);
              transport.seek(Number(e.target.value));
            }}
            disabled={!comparable || check.isPending}
          />
          <span className="vr-compare__time">
            {timecode(transport.now)} / {timecode(transport.duration)}
          </span>
          <div className="vr-compare__row">
            <span className="small">{c.audio}</span>
            <Segmented
              label={c.audio}
              size="sm"
              value={String(transport.sound)}
              onValueChange={(v) => transport.setSound(Number(v))}
              options={pair.map((v, i) => ({ value: String(i), label: w.version(v.version) }))}
            />
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon={transport.sound === -1 ? "mute" : "volume"}
              aria-label={transport.sound === -1 ? w.unmute : w.mute}
              onClick={() => transport.setSound(transport.sound === -1 ? 1 : -1)}
            />
          </div>
        </div>
      ) : (
        count > 1 && (
          <div className="vr-compare__row vr-compare__slides">
            <Button
              size="sm"
              icon="chevronLeft"
              iconOnly
              aria-label={w.design.prev}
              disabled={slide === 1}
              onClick={() => {
                setSlide(slide - 1);
                select(undefined);
              }}
            />
            <span>{w.design.slide(slide, count)}</span>
            <Button
              size="sm"
              icon="chevronRight"
              iconOnly
              aria-label={w.design.next}
              disabled={slide >= count}
              onClick={() => {
                setSlide(slide + 1);
                select(undefined);
              }}
            />
          </div>
        )
      )}
      {b.note && (
        <p className="vr-compare__change">
          <strong>
            {w.versionNote} · {w.version(b.version)}
          </strong>{" "}
          {b.note}
        </p>
      )}
      <section className="vr-compare__requests">
        <strong>
          {c.requested} · {w.version(a.version)}
        </strong>
        {!requests.length ? (
          <p className="vr-muted">{c.none}</p>
        ) : (
          <>
            <ul>
              {requests.map((note) => (
                <li key={note.id}>
                  <button
                    type="button"
                    className="vr-compare__note"
                    aria-pressed={note.id === selected}
                    disabled={check.isPending}
                    onClick={() => visit(note)}
                  >
                    <strong>{place(note, video, w)}</strong>
                    <span>
                      {note.kind && <b>{w.kinds[note.kind]} · </b>}
                      {note.body || w.attachments}
                    </span>
                  </button>
                  <NoteAttachments items={note.attachments} w={w} />
                </li>
              ))}
            </ul>
            {agent && can(org, "upload_files") && can(org, "post") && !org.deletion && (
              <div className="vr-compare__ai">
                <div className="vr-compare__row">
                  <Select
                    size="sm"
                    value={agent.id}
                    aria-label={c.agent}
                    disabled={check.isPending}
                    onValueChange={(next) => {
                      choose(next);
                      check.reset();
                    }}
                    options={agents.map((item) => ({
                      value: item.id,
                      label: shownName(item.name),
                      leading: <AgentAvatar agentId={item.id} name={item.name} size="xs" state="idle" />,
                    }))}
                  />
                  {check.data && check.variables ? (
                    <Button size="sm" icon="chevronRight" asChild>
                      <Link
                        to="/org/$orgId/dm/agent/$agentId"
                        params={{ orgId: org.id, agentId: check.variables }}
                        search={{ m: check.data.id }}
                      >
                        {c.open}
                      </Link>
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      icon="sparkle"
                      disabled={!comparable}
                      loading={check.isPending}
                      onClick={() => check.mutate(agent.id)}
                    >
                      {check.isError ? c.retry : c.ask}
                    </Button>
                  )}
                </div>
                {check.isError ? (
                  <p className="vr-muted" role="alert">
                    {w.failed}
                  </p>
                ) : (
                  !check.data && <p className="vr-muted">{!video && !comparable ? c.unavailable : c.hint(MAX_PAIRS)}</p>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}
