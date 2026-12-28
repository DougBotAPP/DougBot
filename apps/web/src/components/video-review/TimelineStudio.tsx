import {
  type ReviewWords,
  renderEngineLabel,
  smpteCode,
  timecode,
  useAddReviewNote,
  useDecideVideoReview,
  useVideoReviewTimeline,
  type VideoReview,
  type VideoReviewNote,
  type VideoReviewNoteKind,
  type VideoTimelineClip,
  type VideoTimelineMarker,
  type VideoTimelineProject,
  type VideoTimelineTrack,
  type VideoTimelineTrackKind,
} from "@dougbot/client";
import { timedScenes } from "@dougbot/client/lib/film-review";
import { useCommentSteps } from "@dougbot/client/lib/review-comments";
import { Button, Chip, Icon, Segmented, Textarea } from "@dougbot/ui";
import { memo, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { CommentSteps } from "./CommentSteps";
import { CurvePreview } from "./CurvePreview";
import { usePlaybackPosition, watchedAt } from "./playback";
import { WaveformCanvas } from "./WaveformCanvas";
import "./timeline-studio.css";

/*
 * A version's edit as an editor's timeline (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): the program
 * monitor with the Reels safe zone, the clip inspector beside it, and the tracks under both, their clips placed by
 * time, audio with its waveform, effects with their curves. Picking a clip seeks to it and shows what it does; "Comentar
 * este clipe" pins a note to its stretch, tagged by what it is. A version kept without a timeline shows the video and
 * its sound as two tracks, read from the file, until the editor brings its own.
 */

const RATES = [0.5, 1, 1.5, 2] as const;
const RATE_OPTIONS = RATES.map((r) => ({ value: String(r), label: `${r}×` }));
const DEFAULT_FPS = 25;
/** Until the video says how long it is. */
const DEFAULT_MS = 15_000;
/** Pixels per second the zoom steps through. */
const ZOOMS = [6, 10, 16, 24, 40, 64, 100, 160, 240, 400] as const;
/** The widest the tracks get, whatever the zoom: past it a long video's ticks and clips weigh on the page. */
const MAX_CANVAS_PX = 60_000;
/** Ruler steps, the first that leaves room for its label wins. */
const TICK_STEPS = [100, 250, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;
const AUDIO_KINDS = new Set<VideoTimelineTrackKind>(["audio", "sfx", "music"]);

/** The note a clip's comment is tagged with, from what the clip is. */
export function noteKindOf(clip: VideoTimelineClip, track: VideoTimelineTrack | undefined): VideoReviewNoteKind {
  const kind = track?.kind;
  if (kind && AUDIO_KINDS.has(kind)) return "sound";
  if (kind === "text" || clip.kind === "lettering") return "text";
  if (kind === "motion" || kind === "fx" || clip.kind === "motion" || clip.kind === "3d") return "motion";
  if (clip.kind === "broll") return "broll";
  if (clip.effects?.some((e) => e.category === "color")) return "color";
  return "cut";
}

/** A version kept with no timeline: the video and its sound as two tracks (the notes show on the ruler as ever). */
export function fallbackProject(durationMs: number, w: ReviewWords): VideoTimelineProject {
  const end = Math.max(1000, Math.round(durationMs));
  return {
    version: 1,
    fps: DEFAULT_FPS,
    durationMs: end,
    tracks: [
      { id: "v1", code: "V1", name: w.timeline.mainVideo, kind: "video" },
      { id: "a1", code: "A1", name: w.timeline.mainAudio, kind: "audio" },
    ],
    clips: [
      { id: "v1-main", trackId: "v1", label: w.timeline.mainVideo, kind: "footage", startMs: 0, endMs: end },
      { id: "a1-main", trackId: "a1", label: w.timeline.mainAudio, kind: "voice", startMs: 0, endMs: end },
    ],
    markers: [],
  };
}

const lufsText = (v: number) => `${v.toFixed(1)} LUFS`;
const dbText = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;

/** The ruler's step at this zoom: its labels never closer than 72 px. */
function tickStep(pps: number): number {
  return TICK_STEPS.find((s) => (s / 1000) * pps >= 72) ?? 300_000;
}

function tickLabel(ms: number, step: number, fps: number): string {
  if (step < 1000) return smpteCode(ms, fps).slice(3);
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ---------- the ruler ----------

interface MarksProps {
  totalMs: number;
  pps: number;
  fps: number;
  markers: VideoTimelineMarker[];
  notes: VideoReviewNote[];
  activeNote: string | null;
  w: ReviewWords;
}

/** The ruler's ticks and flags: drawn again only when the zoom or the marks change, never as the playhead moves. */
const RulerMarks = memo(function RulerMarks({ totalMs, pps, fps, markers, notes, activeNote, w }: MarksProps) {
  const step = tickStep(pps);
  const minor = (step / 5 / 1000) * pps >= 8 ? step / 5 : step / 2;
  const ticks: { at: number; major: boolean }[] = [];
  for (let at = 0; at <= totalMs; at += minor) ticks.push({ at, major: Math.round(at) % step === 0 });
  const x = (ms: number) => `${(ms / 1000) * pps}px`;
  const span = (from: number, to: number | null | undefined) =>
    to !== null && to !== undefined ? { width: `${Math.max(2, ((to - from) / 1000) * pps)}px` } : {};
  return (
    <>
      {ticks.map((t) => (
        <span key={t.at} className="vr-tl-tick" data-major={t.major || undefined} style={{ insetInlineStart: x(t.at) }}>
          {t.major && <span className="vr-tl-tick__label">{tickLabel(t.at, step, fps)}</span>}
        </span>
      ))}
      {markers.map((m) => (
        <span
          key={m.id}
          className="vr-tl-flag"
          data-kind={m.kind}
          style={{ insetInlineStart: x(m.atMs), ...span(m.atMs, m.endMs) }}
          title={`${w.timeline.markers[m.kind]} · ${m.label}`}
        />
      ))}
      {notes
        .filter((n) => n.atMs !== null)
        .map((n) => (
          <span
            key={n.id}
            className="vr-tl-flag vr-tl-flag--note"
            data-active={activeNote === n.id || undefined}
            data-sent={n.sent || undefined}
            style={{ insetInlineStart: x(n.atMs ?? 0), ...span(n.atMs ?? 0, n.endMs) }}
            title={n.body}
          />
        ))}
    </>
  );
});

const Ruler = memo(function Ruler({
  nowMs,
  onSeek,
  ...marks
}: MarksProps & { nowMs: number; onSeek: (ms: number) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const { totalMs, pps, w } = marks;
  const msAt = (clientX: number) => {
    const box = rectRef.current ?? track.current?.getBoundingClientRect();
    if (!box || box.width === 0) return 0;
    return Math.round(Math.min(1, Math.max(0, (clientX - box.left) / box.width)) * totalMs);
  };
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    rectRef.current = track.current?.getBoundingClientRect() ?? null;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    onSeek(msAt(e.clientX));
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) onSeek(msAt(e.clientX));
  };
  const clearRect = () => {
    rectRef.current = null;
  };
  return (
    <div className="vr-tl-row vr-tl-row--ruler">
      <div className="vr-tl-head vr-tl-head--ruler" aria-hidden="true" />
      <div
        ref={track}
        className="vr-tl-ruler"
        style={{ width: (totalMs / 1000) * pps }}
        role="slider"
        tabIndex={0}
        aria-label={w.timeline.ruler}
        aria-valuemin={0}
        aria-valuemax={Math.round(totalMs)}
        aria-valuenow={Math.round(nowMs)}
        aria-valuetext={`${timecode(nowMs)} / ${timecode(totalMs)}`}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={clearRect}
        onPointerCancel={clearRect}
        onLostPointerCapture={clearRect}
        onKeyDown={(e) => {
          const by = e.shiftKey ? 5000 : 1000;
          const next =
            e.key === "ArrowLeft"
              ? nowMs - by
              : e.key === "ArrowRight"
                ? nowMs + by
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? totalMs
                    : null;
          if (next === null) return;
          e.preventDefault();
          e.stopPropagation();
          onSeek(next);
        }}
      >
        <RulerMarks {...marks} />
      </div>
    </div>
  );
});

// ---------- the tracks ----------

interface LanesProps {
  project: VideoTimelineProject;
  totalMs: number;
  pps: number;
  selected: string | null;
  muted: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  waveSrc: string | undefined;
  onPick: (clip: VideoTimelineClip) => void;
  onMute: (track: VideoTimelineTrack) => void;
  onHide: (track: VideoTimelineTrack) => void;
  w: ReviewWords;
}

function ClipBody({
  clip,
  track,
  waveSrc,
  totalMs,
  w,
}: {
  clip: VideoTimelineClip;
  track: VideoTimelineTrack;
  waveSrc: string | undefined;
  totalMs: number;
  w: ReviewWords;
}) {
  const length = clip.endMs - clip.startMs;
  const audio = AUDIO_KINDS.has(track.kind);
  const fx = track.kind === "fx" || track.kind === "motion";
  return (
    <>
      <span className="vr-tl-clip__label">{clip.label}</span>
      {audio && (
        <WaveformCanvas
          className="vr-tl-clip__wave"
          peaks={clip.waveform}
          src={clip.waveform && clip.waveform.length > 0 ? undefined : waveSrc}
          startMs={clip.sourceInMs ?? clip.startMs}
          endMs={clip.sourceOutMs ?? clip.endMs}
          totalDurationMs={totalMs}
          cutSafe={clip.cutCheck?.safe}
          height={24}
        />
      )}
      {fx && clip.speedRamp && clip.speedRamp.points.length > 0 && (
        <CurvePreview
          kind="speedRamp"
          points={clip.speedRamp.points}
          durationMs={length}
          compact
          label={w.timeline.speedRamp}
        />
      )}
      {fx && !clip.speedRamp && clip.camera && (
        <CurvePreview
          kind="camera"
          fromScale={clip.camera.fromScale}
          toScale={clip.camera.toScale}
          easing={clip.camera.easing}
          compact
          label={w.timeline.camera}
          blurLabel={w.timeline.motionBlurAt}
        />
      )}
      {fx && !clip.speedRamp && !clip.camera && (clip.effects?.length ?? 0) > 0 && (
        <span className="vr-tl-clip__count">{`FX ${clip.effects?.length ?? 0}`}</span>
      )}
      {track.kind === "sfx" && clip.audio?.hitMs !== undefined && (
        <span
          className="vr-tl-clip__hit"
          aria-hidden="true"
          style={{ insetInlineStart: `${Math.min(100, Math.max(0, (clip.audio.hitMs / Math.max(1, length)) * 100))}%` }}
        />
      )}
      {clip.transitionIn && <span className="vr-tl-clip__ramp" data-side="in" aria-hidden="true" />}
      {clip.transitionOut && <span className="vr-tl-clip__ramp" data-side="out" aria-hidden="true" />}
    </>
  );
}

const Lanes = memo(function Lanes({
  project,
  totalMs,
  pps,
  selected,
  muted,
  hidden,
  waveSrc,
  onPick,
  onMute,
  onHide,
  w,
}: LanesProps) {
  const width = (totalMs / 1000) * pps;
  const clipsByTrack = useMemo(() => {
    const map = new Map<string, VideoTimelineClip[]>();
    for (let i = 0; i < project.clips.length; i++) {
      const clip = project.clips[i] as VideoTimelineClip;
      let list = map.get(clip.trackId);
      if (!list) {
        list = [];
        map.set(clip.trackId, list);
      }
      list.push(clip);
    }
    return map;
  }, [project.clips]);
  return (
    <>
      {project.tracks.map((track) => {
        const clips = clipsByTrack.get(track.id) ?? [];
        const audio = AUDIO_KINDS.has(track.kind);
        const off = muted.has(track.id);
        const gone = hidden.has(track.id);
        return (
          <div
            key={track.id}
            className="vr-tl-row"
            data-kind={track.kind}
            data-hidden={gone || undefined}
            data-muted={off || undefined}
          >
            <div className="vr-tl-head">
              <span className="vr-tl-head__code">{track.code}</span>
              <span className="vr-tl-head__name">{track.name}</span>
              <span className="vr-tl-head__acts">
                {audio ? (
                  <button
                    type="button"
                    className="vr-tl-toggle"
                    aria-pressed={off}
                    aria-label={off ? w.timeline.unmute(track.code) : w.timeline.mute(track.code)}
                    onClick={() => onMute(track)}
                  >
                    M
                  </button>
                ) : (
                  <button
                    type="button"
                    className="vr-tl-toggle"
                    aria-pressed={gone}
                    aria-label={gone ? w.timeline.show(track.code) : w.timeline.hide(track.code)}
                    onClick={() => onHide(track)}
                  >
                    <Icon name={gone ? "eyeOff" : "eye"} size={14} />
                  </button>
                )}
              </span>
            </div>
            <div className="vr-tl-lane" style={{ width }}>
              {clips.map((clip) => (
                <button
                  key={clip.id}
                  type="button"
                  className="vr-tl-clip"
                  data-kind={clip.kind}
                  data-selected={selected === clip.id || undefined}
                  data-cut={clip.cutCheck ? (clip.cutCheck.safe ? "safe" : "warn") : undefined}
                  aria-pressed={selected === clip.id}
                  aria-label={`${track.code} · ${clip.label} · ${timecode(clip.startMs)}–${timecode(clip.endMs)}`}
                  style={{
                    insetInlineStart: `${(clip.startMs / 1000) * pps}px`,
                    width: `${Math.max(3, ((clip.endMs - clip.startMs) / 1000) * pps)}px`,
                  }}
                  onClick={() => onPick(clip)}
                >
                  <ClipBody clip={clip} track={track} waveSrc={waveSrc} totalMs={totalMs} w={w} />
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
});

// ---------- the inspector ----------

function Fact({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="vr-tl-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function paramsText(params: Record<string, string | number | boolean> | undefined): string {
  if (!params) return "";
  return Object.entries(params)
    .map(([k, v]) => `${k} ${typeof v === "boolean" ? (v ? "on" : "off") : v}`)
    .join(", ");
}

function ClipInspector({
  clip,
  track,
  fps,
  canComment,
  onClose,
  onComment,
  saving,
  w,
}: {
  clip: VideoTimelineClip;
  track: VideoTimelineTrack | undefined;
  fps: number;
  canComment: boolean;
  onClose: () => void;
  onComment: (body: string) => void;
  saving: boolean;
  w: ReviewWords;
}) {
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  // Another clip: a fresh box.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the clip's id is what resets the box.
  useEffect(() => {
    setWriting(false);
    setText("");
  }, [clip.id]);
  const kind = noteKindOf(clip, track);
  const t = w.timeline;
  return (
    <div className="vr-tl-insp">
      <div className="vr-tl-insp__head">
        {track && <span className="vr-tl-code">{track.code}</span>}
        <h2 className="vr-tl-insp__title">{clip.label}</h2>
        <Button size="sm" variant="ghost" icon="close" iconOnly aria-label={t.closeClip} onClick={onClose} />
      </div>
      <dl className="vr-tl-facts">
        <Fact label={t.in} value={smpteCode(clip.startMs, fps)} />
        <Fact label={t.out} value={smpteCode(clip.endMs, fps)} />
        <Fact label={t.duration} value={smpteCode(clip.endMs - clip.startMs, fps)} />
      </dl>
      {clip.cutCheck && (
        <div className="vr-tl-chips">
          <Chip tone={clip.cutCheck.safe ? "done" : "waiting"} icon={clip.cutCheck.safe ? "check" : "alert"}>
            {clip.cutCheck.safe ? `${t.silence(clip.cutCheck.silenceMs)} · ${t.cleanCut}` : t.cutWarn}
          </Chip>
          {clip.cutCheck.note && <span className="vr-muted">{clip.cutCheck.note}</span>}
        </div>
      )}
      {clip.effects && clip.effects.length > 0 && (
        <section className="vr-tl-sec" aria-label={t.effects}>
          <h3 className="vr-tl-sec__title">{t.effects}</h3>
          <ul className="vr-tl-fx">
            {clip.effects.map((e, i) => (
              <li key={e.id ?? `${e.name}-${i}`}>
                <Chip>{e.name}</Chip>
                {e.params && <span className="vr-muted">{paramsText(e.params)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(clip.transitionIn || clip.transitionOut) && (
        <section className="vr-tl-sec" aria-label={t.transitions}>
          <h3 className="vr-tl-sec__title">{t.transitions}</h3>
          <dl className="vr-tl-facts">
            {clip.transitionIn && (
              <Fact
                label={t.transitionIn}
                value={[clip.transitionIn.type, `${clip.transitionIn.durationMs} ms`, clip.transitionIn.easing]
                  .filter(Boolean)
                  .join(" · ")}
              />
            )}
            {clip.transitionOut && (
              <Fact
                label={t.transitionOut}
                value={[clip.transitionOut.type, `${clip.transitionOut.durationMs} ms`, clip.transitionOut.easing]
                  .filter(Boolean)
                  .join(" · ")}
              />
            )}
          </dl>
        </section>
      )}
      {clip.camera && (
        <section className="vr-tl-sec" aria-label={t.camera}>
          <h3 className="vr-tl-sec__title">{t.camera}</h3>
          <p className="vr-tl-sec__line">{[clip.camera.move, clip.camera.easing].filter(Boolean).join(" · ")}</p>
          <CurvePreview
            kind="camera"
            fromScale={clip.camera.fromScale}
            toScale={clip.camera.toScale}
            easing={clip.camera.easing}
            motionBlur={clip.camera.motionBlur}
            shutterAngle={clip.camera.shutterAngle}
            label={t.camera}
            blurLabel={t.motionBlurAt}
          />
        </section>
      )}
      {clip.speedRamp && clip.speedRamp.points.length > 0 && (
        <section className="vr-tl-sec" aria-label={t.speedRamp}>
          <h3 className="vr-tl-sec__title">{t.speedRamp}</h3>
          <CurvePreview
            kind="speedRamp"
            points={clip.speedRamp.points}
            durationMs={clip.endMs - clip.startMs}
            label={t.speedRamp}
          />
        </section>
      )}
      {clip.text && (
        <section className="vr-tl-sec" aria-label={t.textSafe}>
          <h3 className="vr-tl-sec__title">{t.textSafe}</h3>
          <p className="vr-tl-quote">{clip.text.content}</p>
          <dl className="vr-tl-facts">
            {clip.text.font && <Fact label={t.font} value={clip.text.font} />}
            {clip.text.style && <Fact label={t.style} value={clip.text.style} />}
          </dl>
          {clip.text.safeZoneOk !== undefined && (
            <div className="vr-tl-chips">
              <Chip tone={clip.text.safeZoneOk ? "done" : "waiting"} icon={clip.text.safeZoneOk ? "check" : "alert"}>
                {clip.text.safeZoneOk ? t.safeOk : t.safeOut}
              </Chip>
            </div>
          )}
        </section>
      )}
      {clip.audio && (
        <section className="vr-tl-sec" aria-label={t.mix}>
          <h3 className="vr-tl-sec__title">{t.mix}</h3>
          <dl className="vr-tl-facts">
            {clip.audio.gainDb !== undefined && <Fact label={t.gain} value={dbText(clip.audio.gainDb)} />}
            {clip.audio.hitMs !== undefined && (
              <Fact label={t.hit} value={smpteCode(clip.startMs + clip.audio.hitMs, fps)} />
            )}
            {clip.audio.duckingDb !== undefined && <Fact label={t.ducking} value={dbText(clip.audio.duckingDb)} />}
            {clip.audio.lufs !== undefined && <Fact label={t.loudness} value={lufsText(clip.audio.lufs)} />}
            {clip.audio.sourceFile && <Fact label={t.source} value={clip.audio.sourceFile} />}
          </dl>
        </section>
      )}
      {clip.notes && (
        <section className="vr-tl-sec" aria-label={t.notes}>
          <h3 className="vr-tl-sec__title">{t.notes}</h3>
          <p className="vr-tl-sec__line">{clip.notes}</p>
        </section>
      )}
      {canComment &&
        (writing ? (
          <form
            className="vr-tl-comment"
            aria-label={t.comment}
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) onComment(text.trim());
            }}
          >
            <span className="vr-tl-comment__where">
              <span className="vr-tl-code">{w.kinds[kind]}</span>
              {`${timecode(clip.startMs)}–${timecode(clip.endMs)}`}
            </span>
            <Textarea
              aria-label={t.commentPlaceholder}
              placeholder={t.commentPlaceholder}
              value={text}
              rows={3}
              autoFocus
              onChange={(e) => setText(e.target.value)}
            />
            <div className="vr-tl-comment__acts">
              <Button size="sm" variant="ghost" onClick={() => setWriting(false)}>
                {w.cancel}
              </Button>
              <Button size="sm" variant="primary" type="submit" disabled={!text.trim()} loading={saving}>
                {t.commentSave}
              </Button>
            </div>
          </form>
        ) : (
          <Button icon="comment" onClick={() => setWriting(true)}>
            {t.comment}
          </Button>
        ))}
    </div>
  );
}

const Summary = memo(function Summary({
  project,
  notes,
  activeNote,
  onNote,
  open,
  canDecide,
  deciding,
  onDecide,
  unsent,
  w,
}: {
  project: VideoTimelineProject;
  notes: VideoReviewNote[];
  activeNote: string | null;
  onNote: (note: VideoReviewNote) => void;
  open: boolean;
  canDecide: boolean;
  deciding: "approve" | "changes" | null;
  onDecide: (decision: "approve" | "changes") => void;
  unsent: boolean;
  w: ReviewWords;
}) {
  const t = w.timeline;
  const { effects, letterings, sfx, music } = useMemo(() => {
    const trackKind = new Map<string, VideoTimelineTrackKind>();
    for (let i = 0; i < project.tracks.length; i++) {
      const tr = project.tracks[i] as VideoTimelineTrack;
      trackKind.set(tr.id, tr.kind);
    }
    let fxCount = 0;
    let letterCount = 0;
    let sfxCount = 0;
    let musicCount = 0;
    for (let i = 0; i < project.clips.length; i++) {
      const c = project.clips[i] as VideoTimelineClip;
      const k = trackKind.get(c.trackId);
      fxCount += c.effects?.length ?? 0;
      if (k === "text" || c.kind === "lettering") letterCount++;
      if (k === "sfx" || c.kind === "sfx") sfxCount++;
      if (k === "music" || c.kind === "music") musicCount++;
    }
    return { effects: fxCount, letterings: letterCount, sfx: sfxCount, music: musicCount };
  }, [project.tracks, project.clips]);
  const master = project.audioMaster;
  const masterText = master
    ? [
        master.integratedLufs !== undefined ? lufsText(master.integratedLufs) : "",
        master.truePeakDbtp !== undefined ? `${master.truePeakDbtp.toFixed(1)} dBTP` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <div className="vr-tl-insp">
      <h2 className="vr-tl-insp__title">{t.summary}</h2>
      <dl className="vr-tl-facts vr-tl-facts--two">
        <Fact label={t.tracks} value={project.tracks.length} />
        <Fact label={t.clips} value={project.clips.length} />
        <Fact label={t.effects} value={effects} />
        <Fact label={t.letterings} value={letterings} />
        <Fact label={t.kinds.sfx} value={sfx} />
        <Fact label={t.musicBed} value={music > 0 ? t.yes : t.none} />
        {masterText && <Fact label={t.audioMaster} value={masterText} />}
      </dl>
      <section className="vr-tl-sec" aria-label={w.notesTitle}>
        <h3 className="vr-tl-sec__title">
          {w.notesTitle} {notes.length > 0 && <span className="vr-muted">{notes.length}</span>}
        </h3>
        {notes.length === 0 ? (
          <p className="vr-muted">{t.noNotes}</p>
        ) : (
          <ul className="vr-tl-notes">
            {notes.map((n) => (
              <li key={n.id} data-active={activeNote === n.id || undefined} data-sent={n.sent || undefined}>
                <button type="button" className="vr-tl-note" onClick={() => onNote(n)}>
                  <span className="vr-tl-note__time">
                    {n.atMs === null
                      ? w.whole
                      : n.endMs !== null
                        ? `${timecode(n.atMs)}–${timecode(n.endMs)}`
                        : timecode(n.atMs)}
                  </span>
                  <span className="vr-tl-note__words">
                    {n.kind && <span className="vr-tl-code">{w.kinds[n.kind]}</span>}
                    {n.body}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {open && (
        <div className="vr-tl-decide">
          {!canDecide && <p className="vr-muted">{w.agentGone}</p>}
          <div className="vr-tl-decide__acts">
            <Button
              icon="edit"
              disabled={!canDecide || !unsent}
              loading={deciding === "changes"}
              onClick={() => onDecide("changes")}
            >
              {w.changes}
            </Button>
            <Button
              variant="primary"
              icon="check"
              disabled={!canDecide}
              loading={deciding === "approve"}
              onClick={() => onDecide("approve")}
            >
              {w.approve}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
});

/** Whether all audio clips sounding at `ms` belong to muted tracks. */
function isQuietByTracks(
  ms: number,
  audioClips: readonly VideoTimelineClip[],
  mutedTracks: ReadonlySet<string>,
): boolean {
  if (mutedTracks.size === 0 || audioClips.length === 0) return false;
  let sounding = 0;
  for (let i = 0; i < audioClips.length; i++) {
    const c = audioClips[i] as VideoTimelineClip;
    if (ms >= c.startMs && ms < c.endMs) {
      if (!mutedTracks.has(c.trackId)) return false;
      sounding++;
    }
  }
  return sounding > 0;
}

// ---------- the studio ----------

/** A set with `id` in or out. */
const flip = (set: ReadonlySet<string>, id: string) => {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
};

export function TimelineStudio({ review, w, studio }: { review: VideoReview; w: ReviewWords; studio?: boolean }) {
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const [version, setVersion] = useState(review.version);
  const latest = review.version;
  const shown = review.versions.find((v) => v.version === version) ?? review.versions.at(-1);
  const timelineQ = useVideoReviewTimeline(org.id, review.id, shown?.version ?? version, true);
  const addNote = useAddReviewNote(org.id, review.id);
  const decide = useDecideVideoReview(org.id, review.id);

  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const bindVideo = useCallback((el: HTMLVideoElement | null) => {
    video.current = el;
    setVideoEl(el);
  }, []);
  const [nowMs, setNowMs] = useState(0);
  const [videoMs, setVideoMs] = useState(0);
  const [aspect, setAspect] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<number>(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [hd, setHd] = useState(false);
  const [safeZone, setSafeZone] = useState(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const [laneWidth, setLaneWidth] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [mutedTracks, setMutedTracks] = useState<ReadonlySet<string>>(() => new Set());
  const [hiddenTracks, setHiddenTracks] = useState<ReadonlySet<string>>(() => new Set());
  const [activeNote, setActiveNote] = useState<string | null>(null);
  const resumeAt = useRef<number | null>(null);

  const notes = useMemo(() => review.notes.filter((n) => n.version === version), [review.notes, version]);
  const kept = timelineQ.data ?? null;
  // While the video loads, the timeline must already reach the last comment.
  const lastMark = useMemo(() => notes.reduce((end, n) => Math.max(end, n.endMs ?? n.atMs ?? 0), 0), [notes]);
  const fallback = useMemo(() => fallbackProject(videoMs || Math.max(DEFAULT_MS, lastMark), w), [videoMs, lastMark, w]);
  const project = kept ?? fallback;
  usePlaybackPosition(review.id, studio ? videoEl : null);
  const reviewMarks = useMemo(() => {
    const markers = project.markers ?? [];
    if (!studio) return markers;
    const scenes = shown?.scenes?.length ? shown.scenes : timedScenes(videoMs);
    if (!shown?.scenes?.length && (scenes.length < 2 || markers.some((m) => m.kind === "chapter"))) return markers;
    // Manual review chapters replace just this ruler's chapter marks. Leave source clips and other flags untouched.
    return [
      ...markers.filter((m) => m.kind !== "chapter"),
      ...scenes.map((scene, i) => ({
        id: `review-chapter-${i}`,
        kind: "chapter" as const,
        atMs: scene.startMs,
        label: scene.label || `${w.studio.scene} ${i + 1}`,
      })),
    ];
  }, [project.markers, shown?.scenes, videoMs, w.studio, studio]);
  const fps = Math.min(120, Math.max(12, project.fps || DEFAULT_FPS));
  const totalMs = Math.max(1000, project.durationMs, videoMs || lastMark);
  const open = version === review.version && review.status === "in_review";
  const maker = review.agent ?? review.sender ?? null;

  const original = !shown?.light || hd;
  const videoSrc = shown
    ? (api.videoReviews?.videoUrl(org.id, review.id, shown.version, { original }) ??
      api.artifacts.fileUrl(org.id, shown.artifactId))
    : undefined;
  // The waveform reads the lighter file: the same sound, a fraction of the bytes.
  const waveSrc = shown
    ? api.videoReviews?.videoUrl(org.id, review.id, shown.version, { original: !shown.light }) ||
      api.artifacts.fileUrl(org.id, shown.artifactId) ||
      undefined
    : undefined;

  // The zoom: "Ajustar" lays the whole edit in the tracks' width; the steps go in from there.
  const scroll = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLSpanElement>(null);
  const clockRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => {
      const head = el.querySelector<HTMLElement>(".vr-tl-head");
      setLaneWidth(Math.max(0, el.clientWidth - (head?.offsetWidth ?? 0)));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const maxPps = MAX_CANVAS_PX / (totalMs / 1000);
  const fitPps = Math.min(maxPps, laneWidth > 0 ? laneWidth / (totalMs / 1000) : 40);
  const pps = Math.min(maxPps, zoom ?? fitPps);
  const zoomBy = (dir: 1 | -1) => {
    const next = dir > 0 ? ZOOMS.find((z) => z > pps * 1.01) : [...ZOOMS].reverse().find((z) => z < pps * 0.99);
    setZoom(next ? Math.min(maxPps, next) : pps);
  };

  // A track muted on the timeline: the sound goes quiet while only its clips play.
  const trackById = useMemo(() => {
    const map = new Map<string, VideoTimelineTrack>();
    for (let i = 0; i < project.tracks.length; i++) {
      const tr = project.tracks[i] as VideoTimelineTrack;
      map.set(tr.id, tr);
    }
    return map;
  }, [project.tracks]);
  const trackOf = useCallback((id: string) => trackById.get(id), [trackById]);
  const audioClips = useMemo(
    () => project.clips.filter((c) => AUDIO_KINDS.has(trackById.get(c.trackId)?.kind ?? "video")),
    [project.clips, trackById],
  );
  const quietByTracks = useMemo(
    () => isQuietByTracks(nowMs, audioClips, mutedTracks),
    [nowMs, audioClips, mutedTracks],
  );
  useEffect(() => {
    if (!videoEl) return;
    videoEl.volume = volume;
    videoEl.muted = muted || quietByTracks;
  }, [videoEl, volume, muted, quietByTracks]);

  const playbackStateRef = useRef({ pps, totalMs, fps, laneWidth, muted, mutedTracks, audioClips });
  playbackStateRef.current = { pps, totalMs, fps, laneWidth, muted, mutedTracks, audioClips };

  // Playing, drive the playhead transform, SMPTE readout, track mute and auto-scroll imperatively at 60fps
  // instead of re-rendering the entire root studio tree 60 times a second; React state syncs on pause/seek/end.
  useEffect(() => {
    if (!playing || !videoEl) return;
    let frame = 0;
    let lastClock = "";
    let lastClockAt = -Infinity;
    const tick = (ts: number) => {
      const live = playbackStateRef.current;
      const ms = Math.round(videoEl.currentTime * 1000);
      const x = (Math.min(ms, live.totalMs) / 1000) * live.pps;
      if (playheadRef.current) {
        playheadRef.current.style.transform = `translate3d(${x}px, 0, 0)`;
      }
      if (clockRef.current && ts - lastClockAt >= 66) {
        const text = smpteCode(ms, live.fps);
        if (text !== lastClock) {
          clockRef.current.textContent = text;
          lastClock = text;
        }
        lastClockAt = ts;
      }
      const quiet = live.muted || isQuietByTracks(ms, live.audioClips, live.mutedTracks);
      if (videoEl.muted !== quiet) videoEl.muted = quiet;
      const el = scroll.current;
      if (el && live.laneWidth > 0) {
        if (x < el.scrollLeft || x > el.scrollLeft + live.laneWidth - 48) {
          el.scrollLeft = Math.max(0, x - 48);
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, videoEl]);

  const seek = useCallback(
    (ms: number) => {
      const to = Math.min(Math.max(0, ms), totalMs);
      const v = video.current;
      if (v) v.currentTime = to / 1000;
      setNowMs(Math.round(to));
    },
    [totalMs],
  );
  const comments = useCommentSteps(
    review.notes,
    version,
    nowMs,
    (ms) => {
      video.current?.pause();
      setSelected(null);
      setActiveNote(null);
      seek(ms);
    },
    w,
  );
  const changeVersion = useCallback((v: number) => {
    setVersion(v);
    setNowMs(0);
    setVideoMs(0);
    setPlaying(false);
    setActiveNote(null);
    resumeAt.current = null;
  }, []);
  useEffect(() => changeVersion(latest), [changeVersion, latest]);
  const step = useCallback(
    (frames: number) => {
      const v = video.current;
      if (!v) return;
      v.pause();
      const frame = Math.floor(v.currentTime * fps + 1e-3) + frames;
      seek(((Math.max(0, frame) + 0.5) / fps) * 1000);
    },
    [fps, seek],
  );
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) void v.play()?.catch(() => {});
    else v.pause();
  }, []);
  const setSpeed = useCallback((next: number) => {
    const v = video.current;
    if (v) v.playbackRate = next;
    setRate(next);
  }, []);

  const pick = useCallback(
    (clip: VideoTimelineClip) => {
      video.current?.pause();
      setSelected(clip.id);
      setActiveNote(null);
      seek(clip.startMs);
    },
    [seek],
  );

  const muteTrack = useCallback((t: VideoTimelineTrack) => setMutedTracks((s) => flip(s, t.id)), []);
  const hideTrack = useCallback((t: VideoTimelineTrack) => setHiddenTracks((s) => flip(s, t.id)), []);

  // The editor's keys, anywhere on the page but in a field or on a control that uses them.
  const keys = useRef({ toggle, step, setSpeed, rate, setMuted, deselect: () => setSelected(null) });
  keys.current = { toggle, step, setSpeed, rate, setMuted, deselect: () => setSelected(null) };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest("[role=dialog], [role=menu], [role=listbox], input, textarea, select, [contenteditable='true']"))
        return;
      if (
        el?.closest("button, a[href], [role=button], [role=radio], [role=slider], [role=tab]") &&
        [" ", "Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)
      )
        return;
      const k = keys.current;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const at = RATES.indexOf(k.rate as (typeof RATES)[number]);
      const handled = (() => {
        switch (key) {
          case " ":
          case "k":
            k.toggle();
            return true;
          case "j":
            k.setSpeed(RATES[Math.max(0, (at < 0 ? 1 : at) - 1)] ?? 1);
            return true;
          case "l":
            k.setSpeed(RATES[Math.min(RATES.length - 1, (at < 0 ? 1 : at) + 1)] ?? 1);
            return true;
          case "ArrowLeft":
            k.step(e.shiftKey ? -fps : -1);
            return true;
          case "ArrowRight":
            k.step(e.shiftKey ? fps : 1);
            return true;
          case "m":
            k.setMuted((m) => !m);
            return true;
          case "Escape":
            k.deselect();
            return true;
          default:
            return false;
        }
      })();
      if (handled) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fps]);

  const selectedClip = selected ? (project.clips.find((c) => c.id === selected) ?? null) : null;
  const comment = (body: string) => {
    if (!selectedClip) return;
    addNote.mutate(
      {
        version,
        atMs: Math.round(selectedClip.startMs),
        endMs: Math.round(selectedClip.endMs),
        kind: noteKindOf(selectedClip, trackOf(selectedClip.trackId)),
        body,
      },
      { onSuccess: () => setSelected(null), onError: () => toast.show(w.failed, "error") },
    );
  };
  const decideAs = useCallback(
    (decision: "approve" | "changes") => decide.mutate({ decision }, { onError: () => toast.show(w.failed, "error") }),
    [decide, toast, w.failed],
  );
  const onRulerSeek = useCallback(
    (ms: number) => {
      video.current?.pause();
      seek(ms);
    },
    [seek],
  );
  const versionOptions = useMemo(
    () => review.versions.map((v) => ({ value: String(v.version), label: w.version(v.version) })),
    [review.versions, w],
  );
  const unsent = useMemo(() => notes.some((n) => !n.sent), [notes]);
  const commentsGoRef = useRef(comments.go);
  commentsGoRef.current = comments.go;
  const onSummaryNote = useCallback((n: VideoReviewNote) => {
    if (n.atMs !== null) commentsGoRef.current(n);
    else {
      video.current?.pause();
      setActiveNote(n.id);
    }
  }, []);

  const resolution =
    project.resolution ?? (videoEl?.videoWidth ? { width: videoEl.videoWidth, height: videoEl.videoHeight } : null);
  const frameAspect = aspect ?? (project.resolution ? project.resolution.width / project.resolution.height : 9 / 16);
  const master = project.audioMaster;
  const masterText =
    master && (master.integratedLufs !== undefined || master.truePeakDbtp !== undefined)
      ? [
          master.integratedLufs !== undefined ? lufsText(master.integratedLufs) : "",
          master.truePeakDbtp !== undefined ? `${master.truePeakDbtp.toFixed(1)} dBTP` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : null;
  const engine = renderEngineLabel(w, project.renderEngine);
  const playheadX = (Math.min(nowMs, totalMs) / 1000) * pps;
  const t = w.timeline;

  return (
    <div className="vr-tl">
      <div className="vr-tl-bar" role="toolbar" aria-label={t.tabs.timeline}>
        <div className="vr-tl-bar__group">
          {review.versions.length > 1 && (
            <Segmented
              label={w.versionsLabel}
              size="sm"
              value={String(version)}
              onValueChange={(v) => {
                setSelected(null);
                if (Number(v) !== version) changeVersion(Number(v));
              }}
              options={versionOptions}
            />
          )}
          {shown?.light && (
            <Button
              size="sm"
              variant={original ? "default" : "ghost"}
              aria-pressed={original}
              title={original ? w.hdOn : w.hdOff}
              onClick={() => {
                resumeAt.current = video.current?.currentTime ?? null;
                setHd(!hd);
              }}
            >
              {t.hd}
            </Button>
          )}
          <Button
            size="sm"
            variant={safeZone ? "default" : "ghost"}
            icon="frame"
            aria-pressed={safeZone}
            onClick={() => setSafeZone(!safeZone)}
          >
            {t.safeZone}
          </Button>
        </div>
        <div className="vr-tl-bar__group">
          <Button size="sm" variant="ghost" icon="zoomOut" iconOnly aria-label={t.zoomOut} onClick={() => zoomBy(-1)} />
          <span className="vr-tl-pill vr-tl-pill--num">{`${Math.round((pps / Math.max(0.0001, fitPps)) * 100)}%`}</span>
          <Button size="sm" variant="ghost" icon="zoomIn" iconOnly aria-label={t.zoomIn} onClick={() => zoomBy(1)} />
          <Button
            size="sm"
            variant={zoom === null ? "default" : "ghost"}
            aria-pressed={zoom === null}
            onClick={() => setZoom(null)}
          >
            {t.fit}
          </Button>
        </div>
        <ul className="vr-tl-meta" aria-label={t.timecode}>
          <li ref={clockRef} className="vr-tl-pill vr-tl-pill--clock">
            {smpteCode(nowMs, fps)}
          </li>
          <li className="vr-tl-pill">{t.fps(fps)}</li>
          {resolution && <li className="vr-tl-pill vr-tl-pill--num">{`${resolution.width}×${resolution.height}`}</li>}
          {masterText && <li className="vr-tl-pill vr-tl-pill--num">{masterText}</li>}
          {project.styleName && <li className="vr-tl-pill">{project.styleName}</li>}
          {engine && <li className="vr-tl-pill">{engine}</li>}
        </ul>
      </div>

      {!kept && (
        <p className="vr-tl-banner" role="status">
          <Icon name="info" size={14} />
          <span>
            {timelineQ.isPending && timelineQ.fetchStatus !== "idle" ? t.loading : `${t.fallback} ${t.fallbackMore}`}
          </span>
        </p>
      )}

      <div className="vr-tl-upper">
        <section className="vr-tl-monitor" aria-label={t.monitor}>
          <div className="vr-tl-frame" style={{ "--tl-ar": String(frameAspect) } as React.CSSProperties}>
            {shown && (
              // biome-ignore lint/a11y/useMediaCaption: an edit in review has no captions yet; the notes say what is in it.
              <video
                key={`${shown.version}:${shown.artifactId}:${original ? "original" : "light"}`}
                data-version={shown.version}
                ref={bindVideo}
                className="vr-tl-video"
                src={videoSrc || undefined}
                playsInline
                preload="auto"
                onClick={toggle}
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (Number.isFinite(v.duration)) setVideoMs(v.duration * 1000);
                  if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight);
                  v.playbackRate = rate;
                  if (resumeAt.current !== null) {
                    v.currentTime = resumeAt.current;
                    resumeAt.current = null;
                  } else if (studio) {
                    const back = watchedAt(review.id, version);
                    if (back > 0 && back < v.duration * 1000 - 1000) v.currentTime = back / 1000;
                  }
                }}
                onPlay={() => setPlaying(true)}
                onPause={(e) => {
                  setPlaying(false);
                  setNowMs(Math.round(e.currentTarget.currentTime * 1000));
                }}
                onEnded={(e) => {
                  setPlaying(false);
                  setNowMs(Math.round(e.currentTarget.currentTime * 1000));
                }}
                onSeeked={(e) => setNowMs(Math.round(e.currentTarget.currentTime * 1000))}
                onTimeUpdate={(e) => {
                  if (!playing) setNowMs(Math.round(e.currentTarget.currentTime * 1000));
                }}
              />
            )}
            {safeZone && (
              <div className="vr-tl-safe" aria-hidden="true">
                <span className="vr-tl-safe__top" />
                <span className="vr-tl-safe__bottom" />
                <span className="vr-tl-safe__rail" />
              </div>
            )}
          </div>
          <div className="vr-tl-transport">
            <div className="vr-tl-transport__group">
              <Button
                size="sm"
                icon={playing ? "pause" : "play"}
                iconOnly
                aria-label={playing ? w.pause : w.play}
                onClick={toggle}
              />
              <Button size="sm" variant="ghost" onClick={() => step(-fps)} aria-label={w.back1s}>
                −1s
              </Button>
              <Button size="sm" variant="ghost" onClick={() => step(-1)} aria-label={w.back1f}>
                −1f
              </Button>
              <Button size="sm" variant="ghost" onClick={() => step(1)} aria-label={w.fwd1f}>
                +1f
              </Button>
              <Button size="sm" variant="ghost" onClick={() => step(fps)} aria-label={w.fwd1s}>
                +1s
              </Button>
            </div>
            <div className="vr-tl-transport__group">
              <Button
                size="sm"
                variant="ghost"
                icon={muted || volume === 0 ? "mute" : "volume"}
                iconOnly
                aria-label={muted ? w.unmute : w.mute}
                aria-pressed={muted}
                onClick={() => setMuted(!muted)}
              />
              <input
                type="range"
                className="vr-volume"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                aria-label={w.volume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  setMuted(v === 0);
                }}
              />
              <Segmented
                label={w.speed}
                size="sm"
                value={String(rate)}
                onValueChange={(v) => setSpeed(Number(v))}
                options={RATE_OPTIONS}
              />
            </div>
          </div>
          {shown && <CommentSteps steps={comments} w={w} />}
          <p className="vr-muted vr-tl-keys">{t.keys}</p>
        </section>

        <aside className="vr-tl-side" aria-label={t.inspector}>
          {selectedClip ? (
            <ClipInspector
              clip={selectedClip}
              track={trackOf(selectedClip.trackId)}
              fps={fps}
              canComment={open}
              saving={addNote.isPending}
              onClose={() => setSelected(null)}
              onComment={comment}
              w={w}
            />
          ) : (
            <Summary
              project={project}
              notes={notes}
              activeNote={activeNote ?? comments.current?.id ?? null}
              onNote={onSummaryNote}
              open={open}
              canDecide={!!maker}
              deciding={decide.isPending ? (decide.variables?.decision ?? null) : null}
              onDecide={decideAs}
              unsent={unsent}
              w={w}
            />
          )}
        </aside>
      </div>

      <section className="vr-tl-tracks" aria-label={t.lanes}>
        <div ref={scroll} className="vr-tl-scroll">
          <div className="vr-tl-canvas">
            <Ruler
              totalMs={totalMs}
              pps={pps}
              fps={fps}
              markers={reviewMarks}
              notes={notes}
              activeNote={activeNote ?? comments.current?.id ?? null}
              nowMs={nowMs}
              onSeek={onRulerSeek}
              w={w}
            />
            <Lanes
              project={project}
              totalMs={totalMs}
              pps={pps}
              selected={selected}
              muted={mutedTracks}
              hidden={hiddenTracks}
              waveSrc={waveSrc}
              onPick={pick}
              onMute={muteTrack}
              onHide={hideTrack}
              w={w}
            />
            <span
              ref={playheadRef}
              className="vr-tl-playhead"
              aria-hidden="true"
              style={{
                insetInlineStart: "var(--tl-head)",
                transform: `translate3d(${playheadX}px, 0, 0)`,
              }}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
