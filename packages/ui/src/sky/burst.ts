/**
 * A short burst of light from a point on screen, for the moments that unblock work (an approval), and confetti for a
 * moment that ends something well. Soft round sparks in the identity's colors (the lime `--db-verde-acento`, the
 * silver, white), drawn at the screen's own resolution: no pixels (the owner, 27 November 2026, "troca tudo que é
 * pixel pela nossa ID visual"). Each draws for about a second on a fixed canvas (so the element that started it may
 * re-render or go away) and then removes it. Reduced motion or no 2D context: nothing happens.
 */
const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The identity's spark colors, read from the page's tokens (lime twice as often, silver, white). */
export function sparkTones(): string[] {
  const css = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
  const lime = css?.getPropertyValue("--db-verde-acento").trim() || "#c6f432";
  const silver = css?.getPropertyValue("--db-texto-3").trim() || "#a3a39e";
  return [lime, lime, silver, "#ffffff"];
}

/** A canvas over `box` (viewport pixels) at the screen's resolution, drawn in CSS pixels; null without a 2D context. */
function overlay(box: { left: number; top: number; width: number; height: number }) {
  if (prefersReducedMotion() || typeof requestAnimationFrame !== "function" || typeof document === "undefined")
    return null;
  const canvas = document.createElement("canvas");
  const ctx = context2d(canvas);
  if (!ctx) return null;
  const dpr = Math.min(2, typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1);
  canvas.className = "ac-sky-burst";
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = Math.round(box.width * dpr);
  canvas.height = Math.round(box.height * dpr);
  canvas.style.left = `${Math.round(box.left)}px`;
  canvas.style.top = `${Math.round(box.top)}px`;
  canvas.style.width = `${box.width}px`;
  canvas.style.height = `${box.height}px`;
  document.body.append(canvas);
  ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0);
  return { canvas, ctx };
}

/** One soft spark: a round core and a faint halo around it. */
function spark(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, alpha: number) {
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha * 0.25;
  ctx.beginPath();
  ctx.arc(x, y, r * 2.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * `at` in viewport coordinates. `_tones` and `_body` are kept for callers: the sparks are the identity's colors, the
 * same for every agent (an agent's color stays on its face).
 */
export function pixelBurst(at: { x: number; y: number }, _tones?: readonly string[], _body?: string) {
  const W = 420;
  const H = 300;
  const o = overlay({ left: at.x - W / 2, top: at.y - H * 0.75, width: W, height: H });
  if (!o) return;
  const { canvas, ctx } = o;
  const tones = sparkTones();
  const cx = W / 2;
  const cy = H * 0.75;
  const parts = Array.from({ length: 48 }, () => {
    const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.6;
    const sp = 60 + Math.random() * 200;
    return {
      x: cx,
      y: cy,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp,
      life: 0.6 + Math.random() * 0.7,
      color: tones[(Math.random() * tones.length) | 0] ?? "#ffffff",
      r: 1.2 + Math.random() * 1.8,
    };
  });
  let last = performance.now();
  let alive = parts;
  const frame = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    ctx.clearRect(0, 0, W, H);
    alive = alive.filter((p) => {
      p.life -= dt;
      return p.life > 0;
    });
    for (const p of alive) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.96;
      p.vy = p.vy * 0.96 - 18 * dt;
      spark(ctx, p.x, p.y, p.r, p.color, Math.min(1, p.life * 2.2));
    }
    ctx.globalAlpha = 1;
    if (alive.length) requestAnimationFrame(frame);
    else canvas.remove();
  };
  requestAnimationFrame(frame);
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext("2d");
  } catch {
    return null;
  }
}
