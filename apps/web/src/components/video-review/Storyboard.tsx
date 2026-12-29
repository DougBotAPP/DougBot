import type { ReviewScene, VideoReview, VideoReviewNote } from "@dougbot/client";
import { type FilmSlot, inScene, joinScene, splitScene } from "@dougbot/client/lib/film-review";
import { Button, Dialog, DialogBody, DialogFooter, Icon, Input, Segmented, Select } from "@dougbot/ui";
import { memo, useEffect, useId, useRef, useState } from "react";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useStoryFrames } from "./StoryFrames";
import { type ReviewWords, timecode } from "./words";
import "./storyboard.css";

const two = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => timecode(ms).split(".")[0];
type Words = ReviewWords["studio"];
export function sceneName(scene: ReviewScene, index: number, w: Words) {
  return scene.label || `${w.scene} ${two(index + 1)}`;
}

type Status = "approved" | "in_review" | "changes" | "noted" | "missing";
type Tile = {
  key: string;
  title: string;
  time: string;
  status: Status;
  count: number;
  src?: string;
  atMs: number;
  index: number;
};
const statusIcon = {
  approved: "check",
  in_review: "eye",
  changes: "edit",
  noted: "message",
  missing: "clock",
} as const;

const Rail = memo(function Rail({
  items,
  index,
  go,
  parts,
  w,
  disabled,
}: {
  items: Tile[];
  index: number;
  go: (index: number) => void;
  parts: boolean;
  w: Words;
  disabled: boolean;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const sources = items.map((i) => i.key).join("|");
  useStoryFrames(rail, sources);
  useEffect(() => {
    const row = rail.current;
    const tile = row?.children[index] as HTMLElement | undefined;
    if (!row || !tile) return;
    if (!sources) return;
    const reveal = () => {
      const delta = tile.getBoundingClientRect().left - row.getBoundingClientRect().left;
      if (delta < 0 || delta + tile.offsetWidth > row.clientWidth)
        row.scrollLeft += delta - (row.clientWidth - tile.offsetWidth) / 2;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(row);
    observer.observe(tile);
    return () => observer.disconnect();
  }, [index, sources]);
  const statusText = {
    approved: parts ? w.donePart : w.done,
    in_review: w.review,
    changes: w.adjust,
    noted: w.noted,
    missing: w.unavailable,
  };
  return (
    <div ref={rail} className="vr-story__rail" data-few={items.length === 2 || items.length === 3 ? "" : undefined}>
      {items.map((item) => (
        <button
          type="button"
          className="vr-shot"
          key={item.key}
          aria-current={item.index === index ? "step" : undefined}
          title={item.title}
          disabled={disabled || item.status === "missing"}
          onClick={() => go(item.index)}
        >
          <span className="vr-shot__frame">
            <Icon name={item.src ? "video" : "clock"} />
            {item.src && <canvas key={item.key} width={320} height={180} data-src={item.src} data-time={item.atMs} />}
            {item.count > 0 && (
              <span className="vr-shot__badge">
                <Icon name="message" size={14} />
                {item.count}
              </span>
            )}
            {item.time && <span className="vr-shot__clock">{item.time}</span>}
          </span>
          <span className="vr-shot__name">{item.title}</span>
          <span className="vr-shot__state" data-status={item.status}>
            <Icon name={statusIcon[item.status]} size={14} />
            {statusText[item.status]}
          </span>
        </button>
      ))}
    </div>
  );
});

export const Storyboard = memo(function Storyboard({
  review,
  slots,
  src,
  scenes,
  notes,
  index,
  parts,
  showParts,
  jump,
  visit,
  busy,
  w,
  continuous,
  latest,
  onContinuous,
  auto,
}: {
  review: VideoReview;
  slots: FilmSlot[];
  src: string;
  scenes: ReviewScene[];
  notes: VideoReviewNote[];
  index: number;
  parts: boolean;
  showParts: (on: boolean) => void;
  jump: (ms: number) => void;
  visit: (id: string) => void;
  busy: boolean;
  w: ReviewWords;
  continuous: boolean;
  latest: boolean;
  onContinuous: () => void;
  auto: boolean;
}) {
  const api = useApi();
  const { org } = useOrg();
  const s = w.studio;
  const at = parts ? slots.findIndex((slot) => slot.review?.id === review.id) : index;
  const items: Tile[] = parts
    ? slots.map(({ part, review: r }, i) => {
        const source = r?.artifactId
          ? (api.videoReviews?.videoUrl(org.id, r.id, r.version, { original: false }) ??
            api.artifacts.fileUrl(org.id, r.artifactId))
          : undefined;
        return {
          key: `${part}-${source ?? "missing"}`,
          index: i,
          src: source,
          atMs: 450,
          title: `${two(part)}  ${r?.title ?? s.part}`,
          count: r?.openNotes ?? 0,
          time: r ? w.version(r.version) : "",
          status:
            !r?.artifactId || r.status === "archived"
              ? "missing"
              : r.status === "in_review" && r.openNotes
                ? "noted"
                : r.status,
        };
      })
    : scenes.map((scene, i) => {
        const subset = notes.filter((n) => inScene(n, scene, i === scenes.length - 1));
        const atMs = scene.startMs + Math.min(800, Math.floor((scene.endMs - scene.startMs) / 3));
        return {
          key: `${src}#${atMs}`,
          index: i,
          src,
          atMs,
          title: scene.label ? `${two(i + 1)}  ${scene.label}` : sceneName(scene, i, s),
          count: subset.length,
          time: clock(scene.startMs) ?? "",
          status: scene.approved
            ? "approved"
            : subset.length
              ? review.status === "changes"
                ? "changes"
                : "noted"
              : "in_review",
        };
      });
  const go = (i: number) => {
    if (parts) {
      const id = slots[i]?.review?.id;
      if (id === review.id) jump(0);
      else if (id) visit(id);
    } else {
      const scene = scenes[i];
      if (scene) jump(scene.startMs);
    }
  };
  const progress = items.filter((i) => i.status === "approved").length;
  const pending = items
    .slice(at + 1)
    .concat(items.slice(0, at))
    .find((i) => i.status !== "approved" && i.status !== "missing");
  const prev = parts ? s.prevPart : s.prevScene;
  const next = parts ? s.nextPart : s.nextScene;
  return (
    <section className="vr-story" aria-label={s.board}>
      <div className="vr-story__header">
        <h2 className="vr-notes__title">{s.board}</h2>
        {slots.length > 1 && scenes.length > 1 && (
          <Segmented
            size="sm"
            label={s.board}
            value={parts ? "film" : "scenes"}
            options={[
              { value: "film", label: s.film },
              { value: "scenes", label: s.scenes },
            ]}
            disabled={busy}
            onValueChange={(v) => showParts(v === "film")}
          />
        )}
        <span className="vr-story__progress">
          <span className="vr-story__meter" aria-hidden="true">
            {items.length <= 24 ? (
              items.map((item) => <i key={item.key} data-done={item.status === "approved" || undefined} />)
            ) : (
              <i
                style={{
                  background: `linear-gradient(to right, var(--ok) ${(progress / items.length) * 100}%, var(--line2) 0)`,
                }}
              />
            )}
          </span>
          {parts ? s.partsProgress(progress, items.length) : s.progress(progress, items.length)}
        </span>
        {!parts && auto && <span className="vr-muted">{s.manual}</span>}
        <div className="vr-story__nav">
          {parts && latest && (
            <Button
              size="sm"
              icon="play"
              variant={continuous ? "default" : "ghost"}
              aria-pressed={continuous}
              disabled={busy}
              onClick={onContinuous}
            >
              {s.playAll}
            </Button>
          )}
          {items.length > 9 && (
            <Select
              size="sm"
              aria-label={parts ? s.part : s.scene}
              value={String(at)}
              options={items.map((item) => ({
                value: String(item.index),
                label: item.title,
                disabled: item.status === "missing",
              }))}
              disabled={busy}
              onValueChange={(v) => go(Number(v))}
            />
          )}
          {pending && (
            <Button variant="ghost" size="sm" onClick={() => go(pending.index)} disabled={busy}>
              {s.next}
            </Button>
          )}
          <Button
            size="sm"
            icon="chevronLeft"
            iconOnly
            aria-label={prev}
            disabled={busy || at <= 0 || items[at - 1]?.status === "missing"}
            onClick={() => go(at - 1)}
          />
          <Button
            size="sm"
            icon="chevronRight"
            iconOnly
            aria-label={next}
            disabled={busy || at >= items.length - 1 || items[at + 1]?.status === "missing"}
            onClick={() => go(at + 1)}
          />
        </div>
      </div>
      <Rail items={items} index={at} go={go} parts={parts} w={s} disabled={busy} />
    </section>
  );
});

export function SceneEdit({
  scenes,
  index,
  nowMs,
  save,
  w,
  busy,
  close,
}: {
  scenes: ReviewScene[];
  index: number;
  nowMs: number;
  save: (next: ReviewScene[], done: () => void) => void;
  w: ReviewWords;
  busy: boolean;
  close: () => void;
}) {
  const s = w.studio;
  const scene = scenes[index];
  const nameId = useId();
  const [title, setTitle] = useState(scene?.label ?? "");
  if (!scene) return null;
  const renamed = scenes.map((item, i) => (i === index ? { ...item, label: title.trim() } : item));
  const split = splitScene(renamed, nowMs);
  return (
    <Dialog open title={s.edit} closeLabel={w.cancel} width={440} onOpenChange={(v) => !v && !busy && close()}>
      <DialogBody>
        <div className="vr-story__edit">
          <label htmlFor={nameId}>{s.name}</label>
          <Input
            id={nameId}
            maxLength={120}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={sceneName(scene, index, s)}
          />
          <span>
            {timecode(scene.startMs)} – {timecode(scene.endMs)}
          </span>
          <p className="vr-muted">
            {s.splitHint} {s.reset}
          </p>
          <Button icon="plus" disabled={busy || split === renamed} onClick={() => save(split, close)}>
            {s.split} · {timecode(nowMs)}
          </Button>
          {index > 0 && (
            <Button disabled={busy} onClick={() => save(joinScene(renamed, index), close)}>
              {s.join}
            </Button>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button disabled={busy} onClick={close}>
          {w.cancel}
        </Button>
        <Button variant="primary" loading={busy} onClick={() => save(renamed, close)}>
          {s.save}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
