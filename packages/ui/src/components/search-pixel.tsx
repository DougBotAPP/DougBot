import {
  ACCESSORY_PALETTE,
  bodyTones,
  drawAgent,
  drawEyes,
  EYE_X,
  eyeShapes,
  mixHex,
  toneAt,
} from "../agent/engine.js";
import { cx } from "../cx";
import { reduced, useCanvas } from "./canvas-kit";

const GLASS = [
  "..KKK......",
  ".KoooK.....",
  "K*ooooK....",
  "K*ooooK....",
  "KoooooK....",
  "KoooooK....",
  ".KoooKK....",
  "..KKKKMg...",
  ".......Mg..",
  "........Mg.",
  ".........Mg",
];
const PANES = GLASS.flatMap((row, y) =>
  [...row].flatMap((ch, x) => (ch === "o" || ch === "*" ? [[x, y] as const] : [])),
);
const COLS = 22;
const ROWS = 16;
const AGENT_X = 3;
const GLASS_AT = [8, 3] as const;
const ZOOM = [1.5, 1.15] as const;
const CELL = 4;

export function PixelSearching({ className }: { className?: string }) {
  const ref = useCanvas((ctx, canvas, tt) => {
    const dpr = (typeof devicePixelRatio === "number" && devicePixelRatio) || 1;
    const P = Math.max(1, Math.round(CELL * dpr));
    if (canvas.width !== COLS * P) {
      canvas.width = COLS * P;
      canvas.height = ROWS * P;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const still = reduced();
    const t = still ? 0 : tt;
    const bob = still ? 0 : Math.round((Math.sin(t * 1.4) + 1) / 2);
    const pose = {
      blink: !still && t % 4.3 > 4.15,
      look: [still ? 0 : 0.015 * Math.sin(t * 0.9), 0] as [number, number],
    };
    const s = 16 * P;
    const tones = bodyTones("sky");
    drawAgent(ctx, AGENT_X * P, 0, s, { color: "sky", cells: 16, pose, withEyes: false });
    const [left, right] = eyeShapes("round", pose);
    if (left) drawEyes(ctx, AGENT_X * P, 0, s, [left]);

    const [gx, gy] = [GLASS_AT[0], GLASS_AT[1] + bob];
    const cell = (x: number, y: number, color: string) => {
      ctx.fillStyle = color;
      ctx.fillRect((AGENT_X + gx + x) * P, (gy + y) * P, P, P);
    };
    for (const [x, y] of PANES)
      cell(x, y, mixHex(tones[toneAt((gx + x) >> 1, (gy + y) >> 1, 8)] ?? "#8cc3ff", "#ffffff", 0.18));
    if (right) {
      ctx.save();
      ctx.beginPath();
      for (const [x, y] of PANES) ctx.rect((AGENT_X + gx + x) * P, (gy + y) * P, P, P);
      ctx.clip();
      const w = right.w * ZOOM[0];
      const h = right.h * ZOOM[1];
      const mx = (gx + 3.5) / 16 + (right.x + right.w / 2 - EYE_X[1]) * ZOOM[0];
      drawEyes(ctx, AGENT_X * P, 0, s, [{ ...right, x: mx - w / 2, y: (gy + 4) / 16 - h / 2, w, h }]);
      ctx.restore();
    }
    const shine = mixHex(tones[4] ?? "#c6e1ff", "#ffffff", 0.6);
    GLASS.forEach((row, y) => {
      [...row].forEach((ch, x) => {
        const color = ch === "*" ? shine : ACCESSORY_PALETTE[ch];
        if (color) cell(x, y, color);
      });
    });
  }, true);
  return (
    <canvas
      ref={ref}
      className={cx("ac-searchpx", className)}
      width={COLS * CELL}
      height={ROWS * CELL}
      style={{ width: COLS * CELL, height: ROWS * CELL }}
    />
  );
}
