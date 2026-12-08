import { useEffect, useRef, useState } from "react";
import { clamp, drawField, FRAME_MS } from "./generation-field";

/**
 * Where a picture or a video an agent is making will show, while it is made (ADR doug-0011): a field of dots in the
 * box the file will take, two glows drifting through it and growing with the time it has taken, the words of what it
 * makes at the top and the time so far at the bottom. The service tells no progress, so the glow grows with the time a
 * generation of its kind usually takes and never reaches the end by itself: it says "on its way", never a percent.
 */
export function GenerationLoader({
  label,
  since,
  expectedMs,
  ratio = "1 / 1",
  className,
}: {
  /** "Criando a imagem…" */
  label: string;
  /** When it started (ms since the epoch). */
  since: number;
  /** How long one usually takes: the glow is near its full size by then. */
  expectedMs: number;
  /** Its shape, as CSS (`16 / 9`). */
  ratio?: string;
  className?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const elapsed = Math.max(0, now - since);
  const s = Math.floor(elapsed / 1000);
  const time = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  // Near 0.8 at the usual time, creeping on after it, never 1.
  const progress = 0.9 * (1 - Math.exp(-elapsed / (expectedMs / 1.6)));
  return (
    <div
      className={className ? `gen-loader ${className}` : "gen-loader"}
      style={{ "--gen-ratio": ratio } as React.CSSProperties}
      role="status"
    >
      <DotField progress={progress} />
      <span className="gen-loader__label">
        <span className="gen-loader__ping" aria-hidden="true" />
        {label}
      </span>
      <span className="gen-loader__time" aria-hidden="true">
        {time}
      </span>
    </div>
  );
}

/** The dots, drawn at 30 frames a second in the text's color; still, redrawn once a second, with reduced motion. */
function DotField({ progress }: { progress: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const progressRef = useRef(progress);
  progressRef.current = progress;
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const start = performance.now();
    let frame = 0;
    let timer = 0;
    let last = Number.NEGATIVE_INFINITY;
    let width = 0;
    let height = 0;
    const resize = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      const w = Math.round(width * ratio);
      const h = Math.round(height * ratio);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    const draw = (at: number) => {
      if (at - last >= FRAME_MS) {
        drawField(ctx, {
          color: getComputedStyle(canvas).color,
          ms: at - start,
          width,
          height,
          progress: clamp(progressRef.current),
          still,
        });
        last = at;
      }
      if (still) timer = window.setTimeout(() => draw(performance.now()), 1000);
      else frame = window.requestAnimationFrame(draw);
    };
    resize();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(canvas);
    frame = window.requestAnimationFrame(draw);
    return () => {
      observer?.disconnect();
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, []);
  return (
    <span className="gen-loader__dots" aria-hidden="true">
      <canvas ref={ref} />
    </span>
  );
}
