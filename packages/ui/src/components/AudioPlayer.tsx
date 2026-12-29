import { type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { cx } from "../cx";
import { Icon } from "../icons/Icon";
import { nextVideoSpeed } from "../video-speed";
import { clamp, clock } from "./MediaRail";
import { claimPlayback, releasePlayback } from "./media-playback";
import type { VideoPlayerLabels } from "./VideoPlayer";
import { drawVoiceWave, useWaveRepaint } from "./voice-wave";

export type AudioPlayerLabels = Pick<
  VideoPlayerLabels,
  "play" | "pause" | "replay" | "seek" | "speed" | "mute" | "unmute"
>;

export interface AudioPlayerProps {
  /** Where it plays from (a URL that answers in parts). */
  src: string;
  /** The file's name, in the play button's name. */
  name: string;
  /**
   * `tile` in the chat: the play key beside its name and wave, the clock under them. `viewer`: the wave across the whole box, its
   * controls in the middle under it.
   */
  variant?: "tile" | "viewer";
  /** Its loudness over time, 0 to 1. Until it is known (or can't be read) the wave is a line of dots. */
  peaks?: readonly number[] | null;
  labels: AudioPlayerLabels;
  /** It can't play here (a format this browser lacks, the file gone): the caller shows the file instead. */
  onFailed?: () => void;
  /** Over the wave of a tile: the file's name. */
  children?: ReactNode;
  className?: string;
}

const STEP_S = 5;
const QUIET: readonly number[] = [];
const MIN_FRACTION_DELTA = 0.0005;

const changedMeaningfully = (prev: number | null, next: number, width: number) => {
  if (prev === null) return true;
  if (next === prev) return false;
  if (next === 0 || next === 1) return true;
  const minDelta = width > 0 ? Math.max(MIN_FRACTION_DELTA, 0.5 / width) : MIN_FRACTION_DELTA;
  return Math.abs(next - prev) >= minDelta;
};

/**
 * A sound file as the upper half of its own wave: what played is lit, a click or a drag goes anywhere, and the time
 * under the pointer shows on it. Its length loads with it, the sound itself when it plays. One thing plays at a time,
 * voices and videos included.
 */
export function AudioPlayer({
  src,
  name,
  variant = "tile",
  peaks,
  labels,
  onFailed,
  children,
  className,
}: AudioPlayerProps) {
  const audio = useRef<HTMLAudioElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const frame = useRef(0);
  const pos = useRef(0);
  const lastPaintedPos = useRef<number | null>(null);
  const hiddenDirty = useRef(false);
  const visCleanupRef = useRef<(() => void) | null>(null);
  const rectRef = useRef<{ left: number; width: number } | null>(null);
  const hoverRaf = useRef(0);
  const pendingHoverX = useRef<number | null>(null);
  const dragRaf = useRef(0);
  const pendingDragX = useRef<number | null>(null);
  const dragging = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [phase, setPhase] = useState<"paused" | "playing" | "ended">("paused");
  // Whole seconds: the wave moves on its canvas, the clock is all React redraws.
  const [second, setSecond] = useState(0);
  const secondRef = useRef(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [muted, setMuted] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const hoverRef = useRef<number | null>(null);
  const durationRef = useRef(0);
  durationRef.current = duration;

  const wave = peaks ?? QUIET;
  const paintForceRef = useRef<() => void>(() => {});
  const paintForce = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) {
      hiddenDirty.current = true;
      if (!visCleanupRef.current) {
        const onVisible = () => {
          if (document.hidden) return;
          visCleanupRef.current?.();
          if (hiddenDirty.current) paintForceRef.current();
        };
        document.addEventListener("visibilitychange", onVisible);
        visCleanupRef.current = () => {
          document.removeEventListener("visibilitychange", onVisible);
          visCleanupRef.current = null;
        };
      }
      return;
    }
    hiddenDirty.current = false;
    rectRef.current = null;
    lastPaintedPos.current = pos.current;
    drawVoiceWave(canvas.current, wave, { progress: pos.current, half: true });
  }, [wave]);
  paintForceRef.current = paintForce;

  const paintIfChanged = useCallback(() => {
    if (typeof document !== "undefined" && document.hidden) {
      hiddenDirty.current = true;
      return;
    }
    const el = canvas.current;
    const next = pos.current;
    if (!hiddenDirty.current && !changedMeaningfully(lastPaintedPos.current, next, el?.clientWidth ?? 0)) return;
    hiddenDirty.current = false;
    lastPaintedPos.current = next;
    drawVoiceWave(el, wave, { progress: next, half: true });
  }, [wave]);
  useWaveRepaint(canvas, paintForce);

  const follow = useCallback(
    (repaint = true) => {
      const el = audio.current;
      if (!el) return;
      pos.current = el.duration > 0 ? clamp(el.currentTime / el.duration) : 0;
      const nextSecond = Math.floor(el.currentTime);
      if (nextSecond !== secondRef.current) {
        secondRef.current = nextSecond;
        setSecond(nextSecond);
      }
      if (repaint) paintIfChanged();
    },
    [paintIfChanged],
  );
  const pause = useCallback(() => audio.current?.pause(), []);
  useEffect(() => {
    const el = audio.current;
    return () => {
      cancelAnimationFrame(frame.current);
      cancelAnimationFrame(hoverRaf.current);
      dragCleanupRef.current?.();
      visCleanupRef.current?.();
      el?.pause();
      releasePlayback(pause);
    };
  }, [pause]);
  // The wave runs with the screen while it plays and pauses while the tab is hidden.
  useEffect(() => {
    if (phase !== "playing") return;
    const tick = () => {
      frame.current = 0;
      if (typeof document !== "undefined" && document.hidden) return;
      follow(true);
      frame.current = requestAnimationFrame(tick);
    };
    const schedule = () => {
      if (typeof document !== "undefined" && document.hidden) {
        cancelAnimationFrame(frame.current);
        frame.current = 0;
        return;
      }
      if (frame.current === 0) frame.current = requestAnimationFrame(tick);
    };
    const onVisibility = () => {
      if (document.hidden) {
        cancelAnimationFrame(frame.current);
        frame.current = 0;
      } else {
        if (hiddenDirty.current) {
          follow(false);
          paintForceRef.current();
        } else {
          follow(true);
        }
        schedule();
      }
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [phase, follow]);

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused || el.ended) el.play().catch(() => undefined);
    else el.pause();
  };
  const seekTo = useCallback(
    (seconds: number) => {
      const el = audio.current;
      const totalDuration = durationRef.current;
      if (!el || totalDuration <= 0) return;
      el.currentTime = Math.max(0, Math.min(totalDuration, seconds));
      setPhase((p) => (p === "ended" ? "paused" : p));
      follow(true);
    },
    [follow],
  );
  const readRect = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const next = { left: r.left, width: r.width };
    rectRef.current = next;
    return next;
  };
  const at = (el: HTMLElement, x: number) => {
    const r = rectRef.current ?? readRect(el);
    return r.width > 0 ? clamp((x - r.left) / r.width) : 0;
  };
  const cancelHover = () => {
    if (hoverRaf.current !== 0) {
      cancelAnimationFrame(hoverRaf.current);
      hoverRaf.current = 0;
    }
    pendingHoverX.current = null;
  };
  const clearHover = () => {
    if (hoverRef.current !== null) {
      hoverRef.current = null;
      setHover(null);
    }
  };
  const updateHover = (next: number, width: number) => {
    if (!changedMeaningfully(hoverRef.current, next, width)) return;
    hoverRef.current = next;
    setHover(next);
  };
  const onHoverMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse" || dragging.current) return;
    const el = e.currentTarget;
    pendingHoverX.current = e.clientX;
    if (hoverRaf.current !== 0) return;
    hoverRaf.current = requestAnimationFrame(() => {
      hoverRaf.current = 0;
      const x = pendingHoverX.current;
      if (x === null) return;
      pendingHoverX.current = null;
      const r = rectRef.current ?? readRect(el);
      const next = r.width > 0 ? clamp((x - r.left) / r.width) : 0;
      updateHover(next, r.width);
    });
  };
  const onHoverLeave = () => {
    cancelHover();
    if (!dragging.current) {
      rectRef.current = null;
      clearHover();
    }
  };
  const grab = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    cancelHover();
    const el = e.currentTarget;
    el.focus({ preventScroll: true });
    dragging.current = true;
    const rect = readRect(el);
    const initial = rect.width > 0 ? clamp((e.clientX - rect.left) / rect.width) : 0;
    seekTo(initial * durationRef.current);
    const move = (ev: globalThis.PointerEvent) => {
      pendingDragX.current = ev.clientX;
      if (dragRaf.current !== 0) return;
      dragRaf.current = requestAnimationFrame(() => {
        dragRaf.current = 0;
        const x = pendingDragX.current;
        if (x === null) return;
        pendingDragX.current = null;
        const r = rectRef.current ?? readRect(el);
        const to = r.width > 0 ? clamp((x - r.left) / r.width) : 0;
        updateHover(to, r.width);
        seekTo(to * durationRef.current);
      });
    };
    const teardown = () => {
      if (dragRaf.current !== 0) {
        cancelAnimationFrame(dragRaf.current);
        dragRaf.current = 0;
      }
      pendingDragX.current = null;
      dragging.current = false;
      rectRef.current = null;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (dragCleanupRef.current === teardown) dragCleanupRef.current = null;
    };
    const up = () => {
      const finalTo = pendingDragX.current !== null ? at(el, pendingDragX.current) : null;
      teardown();
      if (finalTo !== null) seekTo(finalTo * durationRef.current);
      clearHover();
    };
    dragCleanupRef.current = teardown;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const keys = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const step = e.key === "ArrowRight" ? STEP_S : e.key === "ArrowLeft" ? -STEP_S : 0;
    if (!step && e.key !== " ") return;
    e.preventDefault();
    e.stopPropagation();
    if (step) seekTo((audio.current?.currentTime ?? 0) + step);
    else toggle();
  };
  const length = (el: HTMLAudioElement) => {
    if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
  };

  const playLabel = phase === "ended" ? labels.replay : phase === "playing" ? labels.pause : labels.play;
  const play = (
    <button
      type="button"
      className="ac-audio__play"
      data-phase={phase}
      aria-label={`${playLabel}: ${name}`}
      title={playLabel}
      onClick={toggle}
    >
      <Icon name={phase === "ended" ? "replay" : phase === "playing" ? "pause" : "play"} />
    </button>
  );
  const rate = (
    <button
      type="button"
      className="ac-audio__speed tabular"
      aria-label={labels.speed(speed)}
      title={labels.speed(speed)}
      onClick={() => {
        const next = nextVideoSpeed(speed);
        setSpeed(next);
        const el = audio.current;
        if (!el) return;
        // The default too: a new source (the file's next version) starts again at the default, not at the rate.
        el.defaultPlaybackRate = next;
        el.playbackRate = next;
      }}
    >
      {speed}×
    </button>
  );
  const line = (
    <div className="ac-audio__line">
      <canvas
        ref={canvas}
        className="ac-audio__wave"
        role="slider"
        tabIndex={0}
        aria-label={labels.seek}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={second}
        aria-valuetext={clock(second)}
        onPointerEnter={(e) => {
          if (!dragging.current) readRect(e.currentTarget);
        }}
        onPointerDown={grab}
        onPointerMove={onHoverMove}
        onPointerLeave={onHoverLeave}
        onKeyDown={keys}
      />
      {hover !== null && duration > 0 && (
        <span className="ac-audio__at" style={{ left: `${hover * 100}%` }} aria-hidden="true">
          <span className="ac-video__tip">{clock(hover * duration)}</span>
        </span>
      )}
    </div>
  );
  const total = duration > 0 ? clock(duration) : "";

  return (
    <div className={cx("ac-audio", `ac-audio--${variant}`, className)} data-phase={phase}>
      {/* biome-ignore lint/a11y/useMediaCaption: people's own uploads carry no captions track */}
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => length(e.currentTarget)}
        onDurationChange={(e) => length(e.currentTarget)}
        onTimeUpdate={() => follow(phase !== "playing")}
        onSeeked={() => follow(true)}
        onPlay={() => {
          claimPlayback(pause);
          setPhase("playing");
        }}
        onPause={(e) => {
          releasePlayback(pause);
          setPhase(e.currentTarget.ended ? "ended" : "paused");
          follow(true);
        }}
        onEnded={() => {
          setPhase("ended");
          follow(true);
        }}
        onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
        onError={() => onFailed?.()}
      />
      {variant === "tile" ? (
        <>
          <div className="ac-audio__head">
            {play}
            <div className="ac-audio__body">
              {children}
              {line}
            </div>
          </div>
          <div className="ac-audio__foot">
            <span className="ac-audio__time tabular">
              {clock(second)}
              {total && <span className="ac-audio__total"> / {total}</span>}
            </span>
            {rate}
          </div>
        </>
      ) : (
        <>
          {line}
          <div className="ac-audio__foot">
            <span className="ac-audio__time tabular">{clock(second)}</span>
            <span className="ac-audio__time tabular">{total}</span>
          </div>
          <div className="ac-audio__keys">
            {rate}
            {play}
            <button
              type="button"
              className="ac-audio__speed"
              aria-label={muted ? labels.unmute : labels.mute}
              title={muted ? labels.unmute : labels.mute}
              onClick={() => {
                if (audio.current) audio.current.muted = !audio.current.muted;
              }}
            >
              <Icon name={muted ? "mute" : "volume"} size={18} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
