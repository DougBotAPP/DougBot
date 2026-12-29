/**
 * The connected computers' portraits, defined once.
 * Every place that shows a computer at 48 px and up draws it from here: the
 * computers list, the computer page, `/conectar`, the agent's computer, the
 * desktop app, and plain HTML pages that import this file as is (so it stays
 * plain JavaScript with types in portrait.d.ts and no imports).
 *
 * Our own drawings, never the vendors' marks: each system is told apart by its
 * device and what its screen shows.
 *   mac      an aluminum laptop with the screen notch; the screen shows our sky with a pixel agent
 *   windows  a light monitor on a stand; a window and a taskbar over the sky
 *   linux    a server tower: drive bays, vents, a green light (most Linux machines are servers)
 *   android  a phone with a silver rail and a punch-hole camera (a phone reached through a computer)
 *   iphone   a phone with a darker rail, rounder corners and the island
 * The screen goes dark when the computer is offline and dims when it's paused.
 * Drawn on a 48×48 grid (one canvas pixel per cell), scaled by whole numbers so
 * every pixel stays crisp.
 */

/** The grid's side, in cells. */
export const COMPUTER_GRID = 48;
export const COMPUTER_KINDS = ["mac", "windows", "linux"];
/** Phones people plug into a computer: drawn by the same engine, told apart by the camera and the rail. */
export const PHONE_KINDS = ["android", "iphone"];
export const COMPUTER_STATES = ["online", "paused", "offline"];
/**
 * The columns each drawing covers, shadow included, in every state and frame: [first, count]. A portrait's box
 * is this wide, so its pixels meet the row's edge like any other lead (the tower is half the grid's width).
 */
export const COMPUTER_ART = {
  mac: [3, 42],
  windows: [4, 40],
  linux: [12, 25],
  android: [13, 23],
  iphone: [13, 23],
};
/**
 * The rows each drawing covers, in every state and frame: [first, count]. The box keeps the whole grid's height, so
 * a row that starts text at a picture's top (`.ac-faceline`) starts it at the drawing's first row instead.
 */
export const COMPUTER_ROWS = { mac: [6, 33], windows: [5, 39], linux: [3, 42], android: [4, 42], iphone: [4, 42] };

const N = COMPUTER_GRID;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const ALU = ["#fbfbf9", "#eeeeea", "#dcdcd7", "#c4c4be", "#a3a39d", "#7d7d77"];
const GRAPHITE = ["#3a3a37", "#262624", "#161615"];
const SKY = ["#0a2f5e", "#0b4590", "#0063d1", "#2f80e0", "#5ea0ee", "#8cc3ff", "#c6e1ff"];
const NIGHT = ["#141413", "#1b1b1a", "#222220"];
/* A dark screen on a dark surface: a step lighter than the surface, so the switched-off computer keeps its shape. */
const NIGHT_ON_DARK = ["#2a2a28", "#323230", "#3b3b38"];
const OK = "#5fc48a";
const WARN = "#e0a84a";

/* Reusable scratch buffers for dynamic ramps: zero per-frame allocations, strictly Proxy-safe (`fillStyle`/`fillRect`). */
const SKY_WAVE = new Float64Array(N);
const TONE_COUNTS = new Int32Array(8);
const ROW_MAJ = new Uint8Array(N);
const RAMP_GRID = new Uint8Array(N * N);

/**
 * Emits a dithered tone grid using majority-tone horizontal bands first, then minority pixel runs.
 * Cuts canvas `fillRect` calls dramatically while preserving bit-identical output (0 pixel diff).
 */
function emitToneGrid(emit, cx0, cy0, cw, ch, tones, toneCount, grid, rowMaj) {
  // 1. Emit vertical bands of consecutive rows sharing the same majority tone.
  let bandTone = rowMaj[0];
  let bandY = 0;
  for (let ry = 1; ry < ch; ry++) {
    const t = rowMaj[ry];
    if (t !== bandTone) {
      emit(cx0, cy0 + bandY, cw, ry - bandY, tones[bandTone]);
      bandTone = t;
      bandY = ry;
    }
  }
  emit(cx0, cy0 + bandY, cw, ch - bandY, tones[bandTone]);

  // 2. Emit minority pixels per row grouped into horizontal runs (batched by tone order to minimize fillStyle writes).
  for (let tone = 0; tone < toneCount; tone++) {
    const color = tones[tone];
    for (let ry = 0; ry < ch; ry++) {
      if (rowMaj[ry] === tone) continue;
      const off = ry * cw;
      let runStart = -1;
      for (let rx = 0; rx < cw; rx++) {
        if (grid[off + rx] === tone) {
          if (runStart < 0) runStart = rx;
        } else if (runStart >= 0) {
          emit(cx0 + runStart, cy0 + ry, rx - runStart, 1, color);
          runStart = -1;
        }
      }
      if (runStart >= 0) emit(cx0 + runStart, cy0 + ry, cw - runStart, 1, color);
    }
  }
}

/** Computes a dithered ramp into `grid`/`rowMaj` and emits minimal merged `fillRect` commands. */
function buildRamp(emit, x0, y0, w, h, tones, f, hole) {
  const cx0 = x0 < 0 ? 0 : x0;
  const cy0 = y0 < 0 ? 0 : y0;
  const cx1 = x0 + w > N ? N : x0 + w;
  const cy1 = y0 + h > N ? N : y0 + h;
  if (cx1 <= cx0 || cy1 <= cy0) return;
  const cw = cx1 - cx0;
  const ch = cy1 - cy0;
  const toneCount = tones.length;
  const maxTone = toneCount - 1;
  const invW = 1 / Math.max(1, w - 1);
  const invH = 1 / Math.max(1, h - 1);
  const hx0 = hole ? hole[0] : -1;
  const hy0 = hole ? hole[1] : -1;
  const hx1 = hole ? hole[0] + hole[2] : -1;
  const hy1 = hole ? hole[1] + hole[3] : -1;

  for (let ry = 0; ry < ch; ry++) {
    const y = cy0 + ry;
    const vNorm = (y - y0) * invH;
    const bayerRow = (y & 3) * 4;
    const off = ry * cw;
    const inHoleY = hole && y >= hy0 && y < hy1;
    for (let t = 0; t < toneCount; t++) TONE_COUNTS[t] = 0;
    for (let rx = 0; rx < cw; rx++) {
      const x = cx0 + rx;
      if (inHoleY && x >= hx0 && x < hx1) {
        RAMP_GRID[off + rx] = 255;
        continue;
      }
      const raw = f((x - x0) * invW, vNorm);
      const v = raw < 0 ? 0 : raw > 1 ? 1 : raw;
      const k = v * maxTone;
      const lo = k | 0;
      let idx = lo + (k - lo > BAYER[(x & 3) + bayerRow] ? 1 : 0);
      if (idx > maxTone) idx = maxTone;
      RAMP_GRID[off + rx] = idx;
      TONE_COUNTS[idx]++;
    }
    let maj = 0;
    let best = TONE_COUNTS[0];
    for (let t = 1; t < toneCount; t++) {
      if (TONE_COUNTS[t] > best) {
        best = TONE_COUNTS[t];
        maj = t;
      }
    }
    ROW_MAJ[ry] = maj;
  }

  if (!hole) {
    emitToneGrid(emit, cx0, cy0, cw, ch, tones, toneCount, RAMP_GRID, ROW_MAJ);
    return;
  }

  // With an opaque interior hole (e.g. monitor bezel around screen), emit only the visible border strips.
  for (let tone = 0; tone < toneCount; tone++) {
    const color = tones[tone];
    for (let ry = 0; ry < ch; ry++) {
      const off = ry * cw;
      let runStart = -1;
      for (let rx = 0; rx < cw; rx++) {
        if (RAMP_GRID[off + rx] === tone) {
          if (runStart < 0) runStart = rx;
        } else if (runStart >= 0) {
          emit(cx0 + runStart, cy0 + ry, rx - runStart, 1, color);
          runStart = -1;
        }
      }
      if (runStart >= 0) emit(cx0 + runStart, cy0 + ry, cw - runStart, 1, color);
    }
  }
}

/** Records a static sequence of `(x, y, w, h, color)` rects once at module init so per-frame drawing does zero math. */
function compileRects(record) {
  const ops = [];
  record((x, y, w, h, c) => ops.push([x, y, w, h, c]));
  // Coalesce vertically adjacent identical-width, same-color rects.
  const merged = [];
  for (let i = 0; i < ops.length; i++) {
    const cur = ops[i];
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && prev[4] === cur[4] && prev[0] === cur[0] && prev[2] === cur[2] && prev[1] + prev[3] === cur[1]) {
      prev[3] += cur[3];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/* Whether cell (x, y)'s centre is inside the rounded box at (x0, y0), w×h, corner radius r. */
function inRounded(x, y, x0, y0, w, h, r) {
  const qx = Math.max(x0 + r - (x + 0.5), 0, x + 0.5 - (x0 + w - r));
  const qy = Math.max(y0 + r - (y + 0.5), 0, y + 0.5 - (y0 + h - r));
  return qx * qx + qy * qy <= r * r;
}

/* The phones' shared body, standing on its foot (cols 14..33, rows 4..43): a metal rail lit from the top left, a
   black bezel, the rounded screen. `rail` is [lit, turning, shaded]. */
const PHONE = { x: 14, y: 4, w: 20, h: 40 };

function compilePhoneBezel(rail, r) {
  const { x: x0, y: y0, w, h } = PHONE;
  const sx = x0 + 2;
  const sy = y0 + 2;
  const palette = [rail[0], rail[1], rail[2], GRAPHITE[2]];
  // Build color index grid once, then emit batched by color + vertical merge.
  const grid = new Uint8Array(w * h);
  grid.fill(255);
  for (let ry = 0; ry < h; ry++) {
    const y = y0 + ry;
    for (let rx = 0; rx < w; rx++) {
      const x = x0 + rx;
      if (inRounded(x, y, x0, y0, w, h, r) && !inRounded(x, y, sx, sy, w - 4, h - 4, r - 2)) {
        const lit = !inRounded(x - 1, y, x0, y0, w, h, r) || !inRounded(x, y - 1, x0, y0, w, h, r);
        const shaded = !inRounded(x + 1, y, x0, y0, w, h, r) || !inRounded(x, y + 1, x0, y0, w, h, r);
        grid[ry * w + rx] = lit && shaded ? 1 : lit ? 0 : shaded ? 2 : 3;
      }
    }
  }
  return compileRects((emit) => {
    for (let ci = 0; ci < palette.length; ci++) {
      const color = palette[ci];
      // Extract maximal vertical strips on left/right edges and horizontal strips on top/bottom.
      const seen = new Uint8Array(w * h);
      for (let ry = 0; ry < h; ry++) {
        for (let rx = 0; rx < w; rx++) {
          const idx = ry * w + rx;
          if (grid[idx] !== ci || seen[idx]) continue;
          let rw = 1;
          while (rx + rw < w && grid[ry * w + rx + rw] === ci && !seen[ry * w + rx + rw]) rw++;
          let rh = 1;
          outer: while (ry + rh < h) {
            const base = (ry + rh) * w;
            for (let k = 0; k < rw; k++) {
              if (grid[base + rx + k] !== ci || seen[base + rx + k]) break outer;
            }
            rh++;
          }
          for (let dy = 0; dy < rh; dy++) {
            const base = (ry + dy) * w;
            for (let dx = 0; dx < rw; dx++) seen[base + rx + dx] = 1;
          }
          emit(x0 + rx, y0 + ry, rw, rh, color);
        }
      }
    }
  });
}

function compileShadow(cx, y, w) {
  const rects = [];
  for (let j = 0; j < 2; j++) {
    const yy = y + j;
    const mult = j ? 1.6 : 1;
    let runStart = -1;
    for (let x = cx - w; x <= cx + w; x++) {
      const edge = 1 - Math.abs(x - cx) / w;
      const hit = edge > BAYER[(x & 3) + (yy & 3) * 4] * mult;
      if (hit) {
        if (runStart < 0) runStart = x;
      } else if (runStart >= 0) {
        rects.push([runStart, yy, x - runStart, 1]);
        runStart = -1;
      }
    }
    if (runStart >= 0) rects.push([runStart, yy, cx + w + 1 - runStart, 1]);
  }
  return rects;
}

const SHADOW_MAC = compileShadow(24, 37, 21);
const SHADOW_WIN = compileShadow(24, 42, 14);
const SHADOW_LINUX = compileShadow(24, 43, 13);
const SHADOW_PHONE = compileShadow(24, PHONE.y + PHONE.h, 11);

const STATIC_MAC_BASE = compileRects((emit) => {
  buildRamp(emit, 3, 33, 42, 3, ALU, (u, v) => 0.15 + 0.55 * v + 0.15 * Math.abs(u - 0.5), null);
});
const STATIC_WIN_BEZEL = compileRects((emit) => {
  buildRamp(emit, 4, 5, 40, 28, ALU, (_u, v) => 0.05 + 0.25 * v, [6, 7, 36, 22]);
});
const STATIC_WIN_STAND = compileRects((emit) => {
  buildRamp(emit, 21, 33, 6, 6, ALU, (u) => 0.25 + 0.4 * u, null);
  buildRamp(emit, 13, 39, 22, 3, ALU, (u, v) => 0.1 + 0.45 * v + 0.15 * Math.abs(u - 0.5), null);
});
const STATIC_LINUX_BODY = compileRects((emit) => {
  buildRamp(emit, 13, 3, 22, 40, ALU, (u, v) => 0.05 + 0.35 * u + 0.1 * v, null);
});
const STATIC_ANDROID_BEZEL = compilePhoneBezel([ALU[3], ALU[4], ALU[5]], 4);
const STATIC_IPHONE_BEZEL = compilePhoneBezel([ALU[5], GRAPHITE[0], GRAPHITE[1]], 5);

const STATIC_OFFLINE_SCREEN = {
  macLight: compileRects((emit) => buildRamp(emit, 9, 8, 30, 22, NIGHT, (u, v) => 0.2 + 0.6 * u * v, null)),
  macDark: compileRects((emit) => buildRamp(emit, 9, 8, 30, 22, NIGHT_ON_DARK, (u, v) => 0.2 + 0.6 * u * v, null)),
  winLight: compileRects((emit) => buildRamp(emit, 6, 7, 36, 22, NIGHT, (u, v) => 0.2 + 0.6 * u * v, null)),
  winDark: compileRects((emit) => buildRamp(emit, 6, 7, 36, 22, NIGHT_ON_DARK, (u, v) => 0.2 + 0.6 * u * v, null)),
  phoneLight: compileRects((emit) => buildRamp(emit, 16, 6, 16, 36, NIGHT, (u, v) => 0.2 + 0.6 * u * v, null)),
  phoneDark: compileRects((emit) => buildRamp(emit, 16, 6, 16, 36, NIGHT_ON_DARK, (u, v) => 0.2 + 0.6 * u * v, null)),
};

function painter(ctx) {
  let lastFill = "";
  const fill = (c) => {
    if (c !== lastFill) {
      lastFill = c;
      ctx.fillStyle = c;
    }
  };
  const set = (x, y, c) => {
    if (c && x >= 0 && y >= 0 && x < N && y < N) {
      fill(c);
      ctx.fillRect(x, y, 1, 1);
    }
  };
  const box = (x, y, w, h, c) => {
    if (!c) return;
    const x0 = x < 0 ? 0 : x;
    const y0 = y < 0 ? 0 : y;
    const x1 = x + w > N ? N : x + w;
    const y1 = y + h > N ? N : y + h;
    if (x1 <= x0 || y1 <= y0) return;
    fill(c);
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  };
  const emit = (x, y, w, h, c) => {
    fill(c);
    ctx.fillRect(x, y, w, h);
  };
  const stamp = (ops) => {
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      fill(op[4]);
      ctx.fillRect(op[0], op[1], op[2], op[3]);
    }
  };
  const shadow = (rects, dark) => {
    fill(dark ? "rgba(0,0,0,.55)" : "rgba(23,23,22,.16)");
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      ctx.fillRect(r[0], r[1], r[2], r[3]);
    }
  };
  const clear = (...pts) => {
    for (let i = 0; i < pts.length; i++) ctx.clearRect(pts[i][0], pts[i][1], 1, 1);
  };
  const sky = (x0, y0, w, h, state, t) => {
    const maxTone = SKY.length - 1;
    const invW = 1 / Math.max(1, w - 1);
    const invH = 1 / Math.max(1, h - 1);
    // Precompute horizontal shimmer wave once for all rows (w Math.sin calls instead of w*h).
    for (let rx = 0; rx < w; rx++) SKY_WAVE[rx] = 0.06 * Math.sin(rx * invW * 6 + t);
    for (let ry = 0; ry < h; ry++) {
      const y = y0 + ry;
      const vNorm = ry * invH;
      const base = 0.1 + 0.85 * vNorm * vNorm;
      const bayerRow = (y & 3) * 4;
      const off = ry * w;
      for (let k = 0; k < 7; k++) TONE_COUNTS[k] = 0;
      for (let rx = 0; rx < w; rx++) {
        const raw = base + SKY_WAVE[rx];
        const v = raw < 0 ? 0 : raw > 1 ? 1 : raw;
        const k = v * maxTone;
        const lo = k | 0;
        let idx = lo + (k - lo > BAYER[((x0 + rx) & 3) + bayerRow] ? 1 : 0);
        if (idx > maxTone) idx = maxTone;
        RAMP_GRID[off + rx] = idx;
        TONE_COUNTS[idx]++;
      }
      let maj = 0;
      let best = TONE_COUNTS[0];
      for (let k = 1; k < 7; k++) {
        if (TONE_COUNTS[k] > best) {
          best = TONE_COUNTS[k];
          maj = k;
        }
      }
      ROW_MAJ[ry] = maj;
    }
    emitToneGrid(emit, x0, y0, w, h, SKY, 7, RAMP_GRID, ROW_MAJ);
    if (state === "paused") {
      fill("rgba(20,20,19,.55)");
      for (let j = y0; j < y0 + h; j++) {
        let i = x0 + ((x0 + j) & 1 ? 0 : 1);
        for (; i < x0 + w; i += 2) ctx.fillRect(i, j, 1, 1);
      }
    }
  };
  return { set, box, stamp, shadow, sky, clear };
}

/* The brand's pixel agent: a 5×4 deep body with white eyes (they close while paused). */
function agent(p, x, y, state, t) {
  const body = "#04203f";
  const bob = state === "online" && Math.sin(t * 2) > 0.3 ? -1 : 0;
  p.box(x, y + bob, 5, 4, body);
  const closed = state !== "online" || t % 4 > 3.85;
  if (closed) {
    p.set(x + 1, y + 2 + bob, "#fff");
    p.set(x + 3, y + 2 + bob, "#fff");
  } else {
    p.box(x + 1, y + 1 + bob, 1, 2, "#fff");
    p.box(x + 3, y + 1 + bob, 1, 2, "#fff");
  }
}

const light = (state) => (state === "offline" ? ALU[4] : state === "paused" ? WARN : OK);

function phone(p, state, dark, t, bezel) {
  p.shadow(SHADOW_PHONE, dark);
  if (state === "offline") {
    p.stamp(dark ? STATIC_OFFLINE_SCREEN.phoneDark : STATIC_OFFLINE_SCREEN.phoneLight);
  } else {
    p.sky(16, 6, 16, 36, state, t);
  }
  p.stamp(bezel);
  if (state === "offline") return;
  // The status bar (the time on the left, the battery on the right) and the home bar.
  p.box(17, 7, 2, 1, "rgba(255,255,255,.85)");
  p.box(29, 7, 2, 1, "rgba(255,255,255,.85)");
  p.box(21, 40, 6, 1, "rgba(4,32,63,.5)");
  agent(p, 22, 17, state, t);
}

const DRAW = {
  mac(p, state, dark, t) {
    p.shadow(SHADOW_MAC, dark);
    // Lid: a graphite bezel with rounded corners, the screen inside.
    p.box(7, 6, 34, 26, GRAPHITE[2]);
    p.clear([7, 6], [40, 6]);
    if (state === "offline") {
      p.stamp(dark ? STATIC_OFFLINE_SCREEN.macDark : STATIC_OFFLINE_SCREEN.macLight);
    } else {
      p.sky(9, 8, 30, 22, state, t);
      p.box(9, 8, 30, 1, "rgba(255,255,255,.55)");
      agent(p, 22, 18, state, t);
    }
    p.box(22, 8, 4, 2, GRAPHITE[2]); // the notch
    // Hinge and base: brushed aluminum, the thumb scoop in the front, rounded ends.
    p.box(7, 32, 34, 1, ALU[5]);
    p.stamp(STATIC_MAC_BASE);
    p.box(20, 33, 8, 1, ALU[3]);
    p.clear([3, 35], [44, 35]);
    p.box(5, 36, 38, 1, ALU[5]);
  },
  windows(p, state, dark, t) {
    p.shadow(SHADOW_WIN, dark);
    // A light monitor: rounded frame with a thin edge, a deeper chin with a power light.
    p.stamp(STATIC_WIN_BEZEL);
    p.box(5, 5, 38, 1, ALU[3]);
    p.box(5, 32, 38, 1, ALU[4]);
    p.box(4, 6, 1, 26, ALU[3]);
    p.box(43, 6, 1, 26, ALU[4]);
    p.clear([4, 5], [43, 5], [4, 32], [43, 32]);
    if (state === "offline") {
      p.stamp(dark ? STATIC_OFFLINE_SCREEN.winDark : STATIC_OFFLINE_SCREEN.winLight);
    } else {
      p.sky(6, 7, 36, 22, state, t);
      // A window over the sky, and the taskbar with its start mark.
      p.box(11, 10, 17, 11, "#ffffff");
      p.box(11, 10, 17, 2, "#dfe3e8");
      p.box(25, 10, 2, 1, ALU[4]);
      p.box(13, 14, 12, 1, "#c9ced6");
      p.box(13, 16, 12, 1, "#c9ced6");
      p.box(13, 18, 8, 1, "#c9ced6");
      p.box(6, 26, 36, 3, "rgba(236,240,245,.92)");
      p.box(8, 27, 2, 1, GRAPHITE[0]);
      p.box(11, 27, 2, 1, GRAPHITE[0]);
      p.box(15, 27, 3, 1, ALU[4]);
      p.box(19, 27, 3, 1, ALU[4]);
      agent(p, 32, 16, state, t);
    }
    p.set(39, 30, light(state));
    // Neck and foot.
    p.stamp(STATIC_WIN_STAND);
    p.clear([13, 41], [34, 41]);
  },
  linux(p, state, dark, t) {
    p.shadow(SHADOW_LINUX, dark);
    // A server tower: light body shaded from the left, a darker side edge.
    p.stamp(STATIC_LINUX_BODY);
    p.box(13, 4, 1, 38, ALU[3]);
    p.box(34, 4, 1, 38, ALU[5]);
    p.box(14, 3, 20, 1, ALU[3]);
    p.box(14, 42, 20, 1, ALU[5]);
    p.clear([13, 3], [34, 3], [13, 42], [34, 42]);
    // Two drive bays with slots and a light each.
    for (const y of [7, 11]) {
      p.box(16, y, 16, 3, ALU[2]);
      p.box(16, y, 16, 1, ALU[1]);
      p.box(18, y + 1, 9, 1, ALU[4]);
      const on = state === "online" && (t * 3 + y) % 2 > 0.7;
      p.set(30, y + 1, state === "offline" ? ALU[4] : on ? OK : "#2f7a4f");
    }
    // A small status screen: a prompt on black (the terminal, Linux's face).
    p.box(16, 17, 16, 7, state === "offline" ? NIGHT[1] : "#141413");
    if (state !== "offline") {
      p.set(18, 19, OK);
      p.set(19, 20, OK);
      p.set(18, 21, OK);
      if (state === "online" ? t % 1 > 0.5 : true) p.box(21, 21, 3, 1, OK);
      p.box(21, 19, 7, 1, "rgba(95,196,138,.45)");
    }
    // Vents.
    for (let y = 27; y < 36; y += 2) for (let x = 16; x < 32; x += 2) p.set(x, y, ALU[4]);
    // Power button and light.
    p.box(22, 38, 3, 2, ALU[3]);
    p.set(23, 38, ALU[5]);
    p.set(27, 39, light(state));
  },
  /* A modern Android phone: a silver rail, a punch-hole camera, app icons over a search bar, buttons on the right. */
  android(p, state, dark, t) {
    phone(p, state, dark, t, STATIC_ANDROID_BEZEL);
    p.box(23, 7, 2, 2, GRAPHITE[2]);
    if (state !== "offline") {
      for (const x of [17, 21, 25, 29]) p.box(x, 31, 2, 2, "#ffffff");
      p.box(17, 35, 14, 2, "rgba(255,255,255,.9)");
    }
    p.box(34, 13, 1, 3, ALU[5]);
    p.box(34, 18, 1, 6, ALU[5]);
  },
  /* An iPhone: a darker rail, rounder corners, the Dynamic Island, a dock, the action and volume buttons on the left. */
  iphone(p, state, dark, t) {
    phone(p, state, dark, t, STATIC_IPHONE_BEZEL);
    p.box(21, 7, 6, 2, GRAPHITE[2]);
    if (state !== "offline") {
      p.box(17, 32, 14, 1, "rgba(255,255,255,.25)");
      p.box(16, 33, 16, 2, "rgba(255,255,255,.25)");
      p.box(17, 35, 14, 1, "rgba(255,255,255,.25)");
      for (const x of [17, 21, 25, 29]) p.box(x, 33, 2, 2, "#ffffff");
    }
    p.box(13, 11, 1, 2, GRAPHITE[0]);
    p.box(13, 14, 1, 4, GRAPHITE[0]);
    p.box(13, 19, 1, 4, GRAPHITE[0]);
    p.box(34, 15, 1, 6, GRAPHITE[1]);
  },
};

/**
 * Draws a computer's portrait on `ctx`, one cell per unit (a 48×48 canvas, or
 * any context scaled to that grid). Clears the grid first. `t` is the time in
 * seconds (the screen's shimmer, the agent's bob and blink, the drive lights);
 * pass 0 for a still frame. `dark` deepens the floor shadow and lifts a switched-off screen off the dark surface.
 */
export function drawComputer(ctx, kind, state, { dark = false, t = 0 } = {}) {
  ctx.clearRect(0, 0, N, N);
  const draw = DRAW[kind] ?? DRAW.linux;
  draw(painter(ctx), COMPUTER_STATES.includes(state) ? state : "offline", dark, t);
}
