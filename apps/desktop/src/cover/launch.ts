/**
 * The opening of the main window (docs/adr/doug-0055-redesign-vidro.md, the approved "abertura" frames): one timeline,
 * a pure function of the time, that the cover plays over the site while it loads.
 *
 * The green glass tile appears small, pops up to its size on a spring with a soft lime glow around it; the Doug rises
 * into it from below until his head fills it, peeking from the bottom right (the official logo), and the name shows
 * under it. As soon as the page painted (cover.rs `hide`, at any moment: nothing waits for the intro) the tile lifts
 * and fades while the stage under it thins into the app; a Doug not yet in finishes rising on the way. The cover is a
 * window of its own over the page, so the tile can't land in the page's logo: it lifts and goes, as the phone's does
 * where it opens without a header. Under it the page is already laid out as the workspace (its skeleton, apps/web
 * `ShellGhost`, or the workspace itself), so the cover thins into the final layout, never into an empty window.
 */

export const LAUNCH = {
  /** The tile's pop from its small size, on a spring that settles by this. */
  pop: 260,
  /** The glow around the tile: in, then gone by this. */
  glowMs: 440,
  /** The Doug rising into the tile, from below it to his place, with a little overshoot. */
  riseFrom: 140,
  riseTo: 400,
  /** The name fades in from here, over `nameMs`. */
  nameFrom: 260,
  nameMs: 300,
  /** The intro is over: nothing moves until the page painted (no loop while the cover waits). */
  intro: 560,
  /** The way out: as long as cover.rs's fade (FADE) before it hides the cover, inside the kit's 150 to 250 ms. */
  exit: 240,
  /** The stage starts thinning this far into the way out: the tile has begun to go, the page shows right after. */
  fadeFrom: 40,
  /** Reduced motion: nothing moves; the Doug fades into the tile, and the cover fades out once the page painted. */
  reducedIn: 200,
} as const;

/** The tile's first size, as a share of its own (the small tile of the first frame). */
export const SMALL_TILE = 0.56;
/** How far below his place the Doug starts (a share of the tile): wholly under its bottom edge. */
export const HEAD_BELOW = 0.92;
/** How far the tile lifts on its way out (px), and how small it gets: a short step back, not a flight off screen. */
export const LIFT = 40;
export const LIFT_SCALE = 0.9;

export interface LaunchFrame {
  /** The tile's scale about its middle, its lift (px, up is negative) and opacity. */
  scale: number;
  lift: number;
  tile: number;
  /** The soft lime glow around the tile, and its size against the tile. */
  glow: number;
  glowScale: number;
  /** His head inside the tile, as a share of the tile (+ is down; `HEAD_BELOW` is out of sight), and its opacity. */
  head: number;
  headOpacity: number;
  /** The name under the tile. */
  name: number;
  /** The stage behind (1 opaque, 0 the page showing). */
  stage: number;
  /** Nothing moves any more until something else happens (the intro is over, or the way out is). */
  still: boolean;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const easeOutBack = (t: number) => {
  const c1 = 1.3;
  const c3 = c1 + 1;
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
};
const easeOut = (t: number) => 1 - (1 - t) ** 3;

/**
 * A CSS `cubic-bezier(x1, y1, x2, y2)` as a function of the time share: x solved by Newton's steps (bisection where the
 * slope is flat), then y. The cover moves in script, so it reads the kit's curves this way.
 */
export function bezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const at = (a: number, b: number, s: number) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  const slope = (a: number, b: number, s: number) =>
    3 * a * (1 - s) ** 2 + 6 * (b - a) * s * (1 - s) + 3 * (1 - b) * s * s;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let s = t;
    for (let i = 0; i < 8; i++) {
      const d = slope(x1, x2, s);
      if (Math.abs(d) < 1e-6) break;
      s -= (at(x1, x2, s) - t) / d;
    }
    if (s < 0 || s > 1 || Math.abs(at(x1, x2, s) - t) > 1e-4) {
      let lo = 0;
      let hi = 1;
      s = t;
      for (let i = 0; i < 30; i++) {
        if (at(x1, x2, s) < t) lo = s;
        else hi = s;
        s = (lo + hi) / 2;
      }
    }
    return at(y1, y2, s);
  };
}

/** The kit's `--out` (packages/ui tokens.css, docs/adr/doug-0078-motion-tokens.md): every way in and out. */
export const out = bezier(0.23, 1, 0.32, 1);

/** The tile's pop: from its small size up past its own and back, a spring settling by `pop`. */
export function tilePop(ms: number): number {
  const P = LAUNCH.pop;
  if (ms <= 0) return SMALL_TILE;
  if (ms >= P) return 1;
  const k = ms / P;
  const spring = 1 - Math.exp(-3.5 * k) * Math.cos(k * Math.PI * 1.7);
  return SMALL_TILE + (1 - SMALL_TILE) * (spring + (1 - spring) * k * k * k);
}

/** The glow around the tile as it pops: in fast, then fading, swelling a little. */
export function tileGlow(ms: number): { glow: number; glowScale: number } {
  const G = LAUNCH.glowMs;
  if (ms <= 0 || ms >= G) return { glow: 0, glowScale: 1.25 };
  const glow = ms < 90 ? ms / 90 : 1 - ((ms - 90) / (G - 90)) ** 1.4;
  return { glow: glow * 0.85, glowScale: 0.95 + 0.3 * (ms / G) };
}

/** His head in the tile during the intro (share of the tile; + is down): below it, rising in, a little past, settled. */
export function introHead(ms: number): number {
  const { riseFrom, riseTo } = LAUNCH;
  if (ms <= riseFrom) return HEAD_BELOW;
  if (ms >= riseTo) return 0;
  return HEAD_BELOW * (1 - easeOutBack((ms - riseFrom) / (riseTo - riseFrom)));
}

/**
 * The frame `ms` after the cover showed. `exitAt` is when the page painted (null while it hasn't). `skip`: the cover
 * showed again over a page already open (a reload), so the intro is drawn finished at once.
 */
export function launchFrame(ms: number, exitAt: number | null, reduced: boolean, skip = false): LaunchFrame {
  const t = skip ? Math.max(ms, LAUNCH.intro) : ms;
  if (reduced) {
    const out = exitAt === null ? 0 : clamp01((ms - exitAt) / LAUNCH.exit);
    return {
      scale: 1,
      lift: 0,
      tile: 1 - out,
      glow: 0,
      glowScale: 1,
      head: 0,
      headOpacity: skip ? 1 : clamp01(ms / LAUNCH.reducedIn),
      name: 1 - out,
      stage: 1 - out,
      still: exitAt === null ? ms >= LAUNCH.reducedIn : out >= 1,
    };
  }
  const head = introHead(t);
  const pop = tilePop(t);
  const light = tileGlow(t);
  const name = clamp01((t - LAUNCH.nameFrom) / LAUNCH.nameMs);
  if (exitAt === null || ms < exitAt) {
    return {
      scale: pop,
      lift: 0,
      tile: 1,
      glow: light.glow,
      glowScale: light.glowScale,
      head,
      headOpacity: 1,
      name,
      stage: 1,
      still: t >= LAUNCH.intro,
    };
  }
  const k = clamp01((ms - exitAt) / LAUNCH.exit);
  // The kit's strong ease-out: most of the way in the first third, the rest settling, so it reads as quick and soft.
  const e = out(k);
  const fade = clamp01((ms - exitAt - LAUNCH.fadeFrom) / (LAUNCH.exit - LAUNCH.fadeFrom));
  return {
    scale: pop + (LIFT_SCALE - pop) * e,
    lift: -LIFT * e,
    // Gone a little before the stage is, so no half-faded tile hangs over the page.
    tile: 1 - out(clamp01(k / 0.75)),
    glow: light.glow * (1 - k),
    glowScale: light.glowScale,
    head: head * (1 - easeOut(k)),
    headOpacity: 1,
    name: name * (1 - clamp01(k * 3)),
    stage: 1 - out(fade),
    still: k >= 1,
  };
}
