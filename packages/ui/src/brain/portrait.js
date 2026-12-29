/**
 * The engines' portraits, defined once: what an agent thinks and works with
 * (ADR 0032).
 * Every place that shows an engine at 48 px and up draws it from here: the
 * agent page's "Motor", the desktop app's Ferramentas, the phone app, and
 * plain HTML pages that import this file as is (so it stays plain JavaScript
 * with types in portrait.d.ts; its only import is the agent engine, by a
 * relative path).
 *
 * Our own drawings, never the vendors' marks: each engine is told apart by its
 * tool, its temperature and what the screen shows, with the agent's own small
 * pixel self beside the tool, using it.
 *   claude_code  a warm console; a line written by hand grows on its screen
 *   codex        a cool terminal over a stacked code block, the code between braces
 *   agent        the agent alone, thinking (a thought bubble): no tool, through the API
 * The agent is drawn from the agent engine in its own look (color, eyes,
 * accessory) when one is given, the default look otherwise.
 * States: idle · working (the line writes / the code types / the agent looks
 * around and thinks) · off (not installed or computer offline: the screen goes
 * dark and the agent sleeps; the caller also desaturates).
 * Drawn on a 48×48 grid (one canvas pixel per cell), scaled by whole numbers so
 * every pixel stays crisp.
 */
import {
  ACCESSORIES,
  ACCESSORY_CHECK,
  ACCESSORY_PALETTE,
  bodyFrame,
  bodyTones,
  eyeShapes,
  gradientOf,
  idlePose,
  inBody,
  mixHex,
  rgbOf,
  spriteBody,
  toneAt,
} from "../agent/engine.js";

/** The grid's side, in cells. */
export const BRAIN_GRID = 48;
export const BRAIN_KINDS = ["claude_code", "codex", "agent"];
export const BRAIN_STATES = ["idle", "working", "off"];

const N = BRAIN_GRID;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const ALU = ["#fbfbf9", "#eeeeea", "#dcdcd7", "#c4c4be", "#a3a39d", "#7d7d77"];
/* Claude Code: warm paper frame, a warm dark screen, clay ink. */
const WARM = ["#fdfaf5", "#f5ede2", "#e8dccb", "#d2c1a9", "#ae977d", "#806b56"];
const WSCR = ["#1d1815", "#251f1a", "#30271f"];
const CLAY = { hi: "#f2a982", mid: "#d4744a", lo: "#9c4b2a" };
/* Codex: cool slate frame, a cold screen, mint and ice code. */
const COOL = ["#f7f9fb", "#eaeef2", "#d6dde4", "#b9c3cd", "#8f9ba8", "#67737f"];
const COOL_BACK = ["#eef2f5", "#e0e6eb", "#cbd3db", "#b1bbc6", "#8f9ba8", "#67737f"];
const CSCR = ["#0e1317", "#131a1f", "#19232a"];
const MINT = "#6fd6bf";
const ICE = "#9cc0d8";
const SLATE = "#5f7b90";

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const hexCache = new Map();
function hexToU32(hex) {
  let v = hexCache.get(hex);
  if (v !== undefined) return v;
  const n = Number.parseInt(hex.slice(1, 7), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  v = IS_LE ? (0xff000000 | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
  if (hexCache.size >= 256) hexCache.clear();
  hexCache.set(hex, v);
  return v;
}

/** Checks for native 2D canvas or explicit own `putImageData`/`createImageData` without triggering Proxy `get` traps. */
function isNativeCanvasCtx(ctx) {
  return (
    (typeof CanvasRenderingContext2D !== "undefined" && ctx instanceof CanvasRenderingContext2D) ||
    (typeof OffscreenCanvasRenderingContext2D !== "undefined" && ctx instanceof OffscreenCanvasRenderingContext2D)
  );
}

function canPutImageData(ctx) {
  if (!ctx || typeof ctx !== "object") return false;
  if (isNativeCanvasCtx(ctx)) return true;
  return (
    Object.hasOwn(ctx, "putImageData") &&
    Object.hasOwn(ctx, "createImageData") &&
    typeof ctx.putImageData === "function" &&
    typeof ctx.createImageData === "function"
  );
}

function u32Painter(u32) {
  const set = (x, y, c) => {
    if (c && x >= 0 && y >= 0 && x < N && y < N) u32[y * N + x] = hexToU32(c);
  };
  const box = (x, y, w, h, c) => {
    if (!c) return;
    const v = hexToU32(c);
    const x0 = x < 0 ? 0 : x;
    const y0 = y < 0 ? 0 : y;
    const x1 = x + w > N ? N : x + w;
    const y1 = y + h > N ? N : y + h;
    for (let j = y0; j < y1; j++) {
      const row = j * N;
      for (let i = x0; i < x1; i++) u32[row + i] = v;
    }
  };
  const clear = (...pts) => {
    for (const [x, y] of pts) if (x >= 0 && y >= 0 && x < N && y < N) u32[y * N + x] = 0;
  };
  const bits = (x, y, rows, colors) => {
    for (let j = 0; j < rows.length; j++) {
      const r = rows[j];
      for (let i = 0; i < r.length; i++) {
        const c = colors[r[i]];
        if (c) set(x + i, y + j, c);
      }
    }
  };
  return { set, box, clear, bits };
}

function painter(ctx) {
  const set = (x, y, c) => {
    if (c && x >= 0 && y >= 0 && x < N && y < N) {
      ctx.fillStyle = c;
      ctx.fillRect(x, y, 1, 1);
    }
  };
  /* A dithered ramp across a box: `f(x, y)` from 0 to 1 picks between the tones (ordered dither). */
  const ramp = (x0, y0, w, h, tones, f) => {
    for (let y = y0; y < y0 + h; y++)
      for (let x = x0; x < x0 + w; x++) {
        const v = Math.max(0, Math.min(1, f((x - x0) / Math.max(1, w - 1), (y - y0) / Math.max(1, h - 1))));
        const k = v * (tones.length - 1);
        const lo = Math.floor(k);
        set(x, y, tones[Math.min(tones.length - 1, lo + (k - lo > BAYER[(x & 3) + (y & 3) * 4] ? 1 : 0))]);
      }
  };
  const box = (x, y, w, h, c) => {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) set(i, j, c);
  };
  const clear = (...pts) => {
    for (const [x, y] of pts) ctx.clearRect(x, y, 1, 1);
  };
  const bits = (x, y, rows, colors) =>
    rows.forEach((r, j) => {
      for (let i = 0; i < r.length; i++) if (colors[r[i]]) set(x + i, y + j, colors[r[i]]);
    });
  return { set, ramp, box, clear, bits };
}

/* A soft floor shadow: sparse dither that fades out to the sides. */
function shadow(p, cx, y, w, dark) {
  const c = dark ? "rgba(0,0,0,.55)" : "rgba(23,23,22,.16)";
  for (let x = cx - w; x <= cx + w; x++)
    for (let j = 0; j < 2; j++) {
      const edge = 1 - Math.abs(x - cx) / w;
      if (edge > BAYER[(x & 3) + ((y + j) & 3) * 4] * (j ? 1.6 : 1)) p.set(x, y + j, c);
    }
}

/* A window: dithered frame, rounded corners, three title dots; returns the screen box. */
function windowFrame(p, x, y, w, h, tones) {
  p.ramp(x, y, w, h, tones, (u, v) => 0.04 + 0.28 * v + 0.08 * u);
  for (let i = x + 1; i < x + w - 1; i++) {
    p.set(i, y, tones[3]);
    p.set(i, y + h - 1, tones[4]);
  }
  for (let j = y + 1; j < y + h - 1; j++) {
    p.set(x, j, tones[3]);
    p.set(x + w - 1, j, tones[4]);
  }
  p.clear([x, y], [x + w - 1, y], [x, y + h - 1], [x + w - 1, y + h - 1]);
  for (const k of [0, 1, 2]) p.set(x + 3 + k * 2, y + 2, tones[3]);
  return { sx: x + 2, sy: y + 5, sw: w - 4, sh: h - 7 };
}

const screenFill = (p, s, tones, state) =>
  p.ramp(s.sx, s.sy, s.sw, s.sh, tones, (u, v) => (state === "off" ? 0.04 : 0.1 + 0.8 * u * v));

/* Claude Code's screen: static prompt and output lines, then the animated cursor and hand-written line. */
function ccScreenStatic(p, s, isOff) {
  screenFill(p, s, WSCR, isOff ? "off" : "idle");
  if (isOff) return;
  const x = s.sx + 2;
  const y = s.sy + 2;
  p.set(x, y, CLAY.mid);
  p.set(x + 1, y + 1, CLAY.mid);
  p.set(x, y + 2, CLAY.mid);
  p.box(x + 3, y + 1, Math.min(9, s.sw - 9), 1, "rgba(245,237,226,.72)");
  p.box(x, y + 5, Math.min(15, s.sw - 6), 1, "rgba(174,151,125,.55)");
  p.box(x, y + 7, Math.min(11, s.sw - 6), 1, "rgba(174,151,125,.55)");
}

function ccScreenDynamic(p, s, state, t) {
  if (state === "off") return;
  const x = s.sx + 2;
  const y = s.sy + 2;
  if (state === "idle" && t % 1.6 < 0.9) p.box(x + 4 + Math.min(9, s.sw - 9), y, 2, 3, CLAY.mid);
  const base = s.sy + s.sh - 5;
  const full = s.sw - 7;
  const len = state === "working" ? 3 + Math.floor((t * 7) % (full - 2)) : full - 4;
  let tip = [x, base];
  for (let i = 0; i <= len; i++) {
    const yy = base + Math.round(Math.sin(i * 0.75) * 1.3);
    p.set(x + i, yy, CLAY.hi);
    tip = [x + i, yy];
  }
  if (state === "working" && t % 0.5 < 0.3) p.box(tip[0] + 2, base - 1, 1, 3, CLAY.mid);
}

/* Codex's screen: static fill and braces, then indented code that types in while working and a cursor. */
const BRACE_L = ["..XX", ".X..", ".X..", ".X..", ".X..", "X...", ".X..", ".X..", ".X..", ".X..", "..XX"];
const BRACE_R = BRACE_L.map((r) => [...r].reverse().join(""));
const CX_LINES = [
  [0, 9, ICE],
  [2, 11, SLATE],
  [2, 7, MINT],
  [4, 8, SLATE],
  [0, 5, ICE],
];

function cxScreenStatic(p, s, isOff) {
  screenFill(p, s, CSCR, isOff ? "off" : "idle");
  if (isOff) return;
  const top = s.sy + Math.floor((s.sh - 11) / 2);
  p.bits(s.sx + 2, top, BRACE_L, { X: MINT });
  p.bits(s.sx + s.sw - 6, top, BRACE_R, { X: MINT });
}

function cxScreenDynamic(p, s, state, t) {
  if (state === "off") return;
  const top = s.sy + Math.floor((s.sh - 11) / 2);
  const x0 = s.sx + 8;
  const maxw = s.sw - 16;
  const typed = (t * 3.2) % (CX_LINES.length + 2);
  let end = null;
  for (let i = 0; i < CX_LINES.length; i++) {
    const [ind, len, c] = CX_LINES[i];
    let L = Math.min(len, maxw - ind);
    if (state === "working") {
      const k = typed - i;
      if (k <= 0) continue;
      if (k < 1) L = Math.max(1, Math.round(L * k));
    }
    const y = top + 1 + i * 2;
    p.box(x0 + ind, y, L, 1, c);
    end = [x0 + ind + L + 1, y];
  }
  if (end && (state === "working" || t % 1.6 < 0.9)) p.box(end[0], end[1] - 1, 1, 2, MINT);
}

/*
 * The agent's accessory on its n-cell body: the engine's 16×16 accessory grid
 * sampled down to whole cells (nearest), so it stays pixel art at any size.
 */
function pixAccessory(p, x0, y0, n, name, frame, t, active) {
  const a = ACCESSORIES[name];
  if (!a) return;
  const k = n / 16;
  const hx = Math.round((frame.head?.[0] ?? 0) * n);
  const hy = Math.round((frame.head?.[1] ?? 0) * n);
  const w = Math.max(...a.rows.map((r) => r.length));
  for (let dy = Math.floor(a.oy * k); dy < Math.ceil((a.oy + a.rows.length) * k); dy++)
    for (let dx = Math.floor(a.ox * k); dx < Math.ceil((a.ox + w) * k); dx++) {
      const gx = Math.floor((dx + 0.5) / k);
      const gy = Math.floor((dy + 0.5) / k);
      let ch = a.rows[gy - a.oy]?.[gx - a.ox];
      if (!ch || ch === " ") continue;
      if (ACCESSORY_CHECK[ch]) ch = ACCESSORY_CHECK[ch][(gx + gy) & 1];
      const c =
        ch === "A" ? (active && Math.floor(t * 3) % 2 ? "#ffd0c9" : "#ff6b5e") : (ACCESSORY_PALETTE[ch] ?? "#000000");
      p.set(x0 + dx + hx, y0 + dy + hy, c);
    }
}

/* Our pixel agent, from the engine's body, dither and eyes (n odd keeps the eyes symmetric). */
function pixAgent(p, x0, y0, n, me, look, t, active) {
  const tones = bodyTones(me.color);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      if (inBody((x + 0.5) / n, (y + 0.5) / n)) p.set(x0 + x, y0 + y, tones[toneAt(x, y, n, look.pose.turn)]);
    }
  for (const e of eyeShapes(look.style, look.pose)) {
    const ew = Math.max(1, Math.round(e.w * n));
    const eh = Math.max(1, Math.round(e.h * n));
    p.box(
      x0 + Math.round((e.x + e.w / 2) * n - ew / 2),
      y0 + Math.round((e.y + e.h / 2) * n - eh / 2),
      ew,
      eh,
      "#ffffff",
    );
  }
  if (me.accessory && me.accessory !== "none")
    pixAccessory(p, x0, y0, n, me.accessory, bodyFrame(look.pose), t, active);
}

/* Idle: blinks, glances a little. Working: looks around (or at its tool). Off: sleepy. */
function lookFor(state, t, eyes, seed = 0, toward = null) {
  if (state === "off") return { style: "sleepy", pose: { turn: [0, 0.2] } };
  const ip = idlePose(t, seed, { active: state === "working", expressions: [] });
  const k = state === "working" ? 0.11 : 0.05;
  let look = [ip.turn[0] * k, ip.turn[1] * k * 0.7];
  let turn = ip.turn.map((v) => v * (state === "working" ? 0.6 : 0.3));
  if (toward) {
    // Keeps its eyes on the tool, glancing back now and then.
    const glance = state === "working" && (t + seed) % 4 > 3.2;
    look = glance
      ? [0.02, -0.02]
      : [toward[0] * 0.09, toward[1] * 0.05 + (state === "working" ? 0.02 * Math.sin(t * 6) : 0)];
    turn = glance ? [0.1, 0] : toward.map((v) => v * 0.55);
  }
  return { style: eyes || "round", pose: { look, turn, blink: ip.blink } };
}

/* A soft glow behind the thinking agent, in its own color. */
function halo(p, cx, cy, r, dark, color) {
  const [top, bottom] = gradientOf(color);
  const [R, G, B] = rgbOf(bottom);
  const tones = dark ? [`rgba(${R},${G},${B},.13)`, `rgba(${R},${G},${B},.26)`] : [mixHex(top, "#ffffff", 0.5), top];
  for (let y = cy - r; y <= cy + r; y++)
    for (let x = cx - r; x <= cx + r; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > r) continue;
      const k = 1 - d / r;
      if (k * 0.7 > BAYER[(x & 3) + (y & 3) * 4]) p.set(x, y, tones[k > 0.6 ? 1 : 0]);
    }
}

/* A thought bubble with three dots; while working one dot after the other lights up. */
function bubble(p, x, y, state, t, color) {
  if (state === "off") return;
  const w = 14;
  const h = 8;
  p.box(x, y, w, h, "#ffffff");
  for (let i = x + 1; i < x + w - 1; i++) {
    p.set(i, y, ALU[3]);
    p.set(i, y + h - 1, ALU[4]);
  }
  for (let j = y + 1; j < y + h - 1; j++) {
    p.set(x, j, ALU[3]);
    p.set(x + w - 1, j, ALU[4]);
  }
  p.clear([x, y], [x + w - 1, y], [x, y + h - 1], [x + w - 1, y + h - 1]);
  p.box(x, y + h + 1, 2, 2, "#ffffff");
  p.set(x, y + h + 1, ALU[3]);
  p.set(x - 1, y + h + 4, ALU[4]);
  const on = Math.floor(t * 3) % 3;
  for (let i = 0; i < 3; i++)
    p.box(
      x + 3 + i * 3,
      y + 3,
      2,
      2,
      state === "working" && i === on ? spriteBody(color) : ALU[state === "working" ? 3 : 4],
    );
}

const bobAt = (state, t, phase = 0) => (state === "working" && Math.sin(t * 5 + phase) > 0.5 ? -1 : 0);

const CC_SCREEN = { sx: 4, sy: 12, sw: 29, sh: 24 };
const CX_SCREEN = { sx: 4, sy: 13, sw: 28, sh: 23 };

const DRAW_BG = {
  claude_code(p, isOff, dark) {
    shadow(p, 23, 40, 21, dark);
    const s = windowFrame(p, 2, 7, 33, 31, WARM);
    ccScreenStatic(p, s, isOff);
  },
  codex(p, isOff, dark) {
    shadow(p, 23, 40, 21, dark);
    windowFrame(p, 6, 3, 31, 28, COOL_BACK);
    const s = windowFrame(p, 2, 8, 32, 30, COOL);
    cxScreenStatic(p, s, isOff);
  },
  agent(p, isOff, dark, color) {
    if (!isOff) halo(p, 22, 25, 20, dark, color);
    shadow(p, 23, 39, 14, dark);
  },
};

const DRAW_FG = {
  claude_code(p, state, t, me) {
    ccScreenDynamic(p, CC_SCREEN, state, t);
    pixAgent(p, 33, 27 + bobAt(state, t), 13, me, lookFor(state, t, me.eyes, 2, [-1, -0.3]), t, state === "working");
  },
  codex(p, state, t, me) {
    cxScreenDynamic(p, CX_SCREEN, state, t);
    pixAgent(p, 33, 27 + bobAt(state, t, 1), 13, me, lookFor(state, t, me.eyes, 3, [-1, -0.3]), t, state === "working");
  },
  agent(p, state, t, me) {
    pixAgent(p, 12, 16 + bobAt(state, t), 21, me, lookFor(state, t, me.eyes, 1), t, state === "working");
    bubble(p, 33, 2, state, t, me.color);
  },
};

const BG_CACHE_MAX = 32;
const bgCache = new Map();
let offCtx;
let scratchImg = null;
let scratchU32 = null;

function getOffscreenCtx() {
  if (offCtx !== undefined) return offCtx;
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const c = new OffscreenCanvas(N, N);
      const g = c.getContext("2d", { willReadFrequently: true });
      if (g && typeof g.getImageData === "function") {
        const probe = g.getImageData(0, 0, 1, 1);
        if (probe?.data?.length === 4) {
          offCtx = g;
          return offCtx;
        }
      }
    }
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      c.width = N;
      c.height = N;
      const g = c.getContext("2d", { willReadFrequently: true });
      if (g && canPutImageData(g) && typeof g.getImageData === "function") {
        const probe = g.getImageData(0, 0, 1, 1);
        if (probe?.data?.length === 4) {
          offCtx = g;
          return offCtx;
        }
      }
    }
  } catch {}
  offCtx = null;
  return offCtx;
}

function backdropFor(kind, isOff, dark, color, off) {
  const key = `${kind}|${isOff ? 1 : 0}|${dark ? 1 : 0}|${kind === "agent" && !isOff ? (color ?? "") : ""}`;
  let bg = bgCache.get(key);
  if (bg) return bg;
  off.clearRect(0, 0, N, N);
  DRAW_BG[kind](painter(off), isOff, dark, color);
  const data = off.getImageData(0, 0, N, N).data;
  bg = new Uint32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  if (bgCache.size >= BG_CACHE_MAX) bgCache.delete(bgCache.keys().next().value);
  bgCache.set(key, bg);
  return bg;
}

/**
 * Draws an engine's portrait on a 48×48 context (one cell per canvas pixel).
 * `agentLook` is the agent's own look ({ color, eyes, accessory }); without
 * it, the default agent (sky, round eyes).
 */
export function drawBrain(ctx, kind, state, { dark = false, t = 0, agentLook } = {}) {
  const k = kind in DRAW_BG ? kind : "agent";
  const st = BRAIN_STATES.includes(state) ? state : "idle";
  const me = agentLook ?? {};
  if (canPutImageData(ctx)) {
    const off = getOffscreenCtx();
    if (off) {
      const bg = backdropFor(k, st === "off", dark, me.color, off);
      let img;
      let u32;
      if (isNativeCanvasCtx(ctx)) {
        if (!scratchImg) {
          scratchImg = off.createImageData(N, N);
          scratchU32 = new Uint32Array(scratchImg.data.buffer);
        }
        img = scratchImg;
        u32 = scratchU32;
      } else {
        img = ctx.createImageData(N, N);
        if (!img?.data?.buffer) {
          ctx.clearRect(0, 0, N, N);
          const p = painter(ctx);
          DRAW_BG[k](p, st === "off", dark, me.color);
          DRAW_FG[k](p, st, t, me);
          return;
        }
        u32 = new Uint32Array(img.data.buffer, img.data.byteOffset, N * N);
      }
      u32.set(bg);
      DRAW_FG[k](u32Painter(u32), st, t, me);
      ctx.putImageData(img, 0, 0);
      return;
    }
  }
  ctx.clearRect(0, 0, N, N);
  const p = painter(ctx);
  DRAW_BG[k](p, st === "off", dark, me.color);
  DRAW_FG[k](p, st, t, me);
}
