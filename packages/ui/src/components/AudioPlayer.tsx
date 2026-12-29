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
  const [phase, setPhase] = useState<"paused" | "playing" | "ended">("paused");
  // Whole seconds: the wave moves on its canvas, the clock is all React redraws.
  const [second, setSecond] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [muted, setMuted] = useState(false);
  const [hover, setHover] = useState<number | null>(null);

  const wave = peaks ?? QUIET;
  const paint = useCallback(() => drawVoiceWave(canvas.current, wave, { progress: pos.current, half: true }), [wave]);
  useWaveRepaint(canvas, paint);

  const follow = useCallback(() => {
    const el = audio.current;
    if (!el) return;
    pos.current = el.duration > 0 ? clamp(el.currentTime / el.duration) : 0;
    setSecond(Math.floor(el.currentTime));
    paint();
  }, [paint]);
  const pause = useCallback(() => audio.current?.pause(), []);
  useEffect(() => {
    const el = audio.current;
    return () => {
      cancelAnimationFrame(frame.current);
      el?.pause();
      releasePlayback(pause);
    };
  }, [pause]);
  // The wave runs with the screen while it plays; a loudness that arrives meanwhile goes on being drawn.
  useEffect(() => {
    if (phase !== "playing") return;
    const tick = () => {
      follow();
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame.current);
  }, [phase, follow]);

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused || el.ended) el.play().catch(() => undefined);
    else el.pause();
  };
  const seekTo = (seconds: number) => {
    const el = audio.current;
    if (!el || duration <= 0) return;
    el.currentTime = Math.max(0, Math.min(duration, seconds));
    if (phase === "ended") setPhase("paused");
    follow();
  };
  const at = (el: HTMLElement, x: number) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 ? clamp((x - r.left) / r.width) : 0;
  };
  const grab = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.focus({ preventScroll: true });
    seekTo(at(el, e.clientX) * duration);
    const move = (ev: globalThis.PointerEvent) => {
      const to = at(el, ev.clientX);
      setHover(to);
      seekTo(to * duration);
    };
    const up = () => {
      setHover(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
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
        onPointerDown={grab}
        onPointerMove={(e) => e.pointerType === "mouse" && setHover(at(e.currentTarget, e.clientX))}
        onPointerLeave={() => setHover(null)}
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
        onTimeUpdate={follow}
        onSeeked={follow}
        onPlay={() => {
          claimPlayback(pause);
          setPhase("playing");
        }}
        onPause={(e) => {
          releasePlayback(pause);
          setPhase(e.currentTarget.ended ? "ended" : "paused");
        }}
        onEnded={() => setPhase("ended")}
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
