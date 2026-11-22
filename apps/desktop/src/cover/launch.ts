/**
 * The opening of the main window (docs/adr/doug-0055-redesign-vidro.md, the approved "abertura" frames): one timeline,
 * a pure function of the time, that the cover plays over the site while it loads.
 *
 * The green glass tile appears small, pops up to its size on a spring with a soft lime glow around it; the Doug rises
 * into it from below until his head fills it, peeking from the bottom right (the official logo), and the name shows
 * under it. As soon as the page painted (cover.rs `hide`, at any moment: nothing waits for the intro) the tile lifts
 * and fades while the stage under it thins into the app; a Doug not yet in finishes rising on the way. The cover is a
 * window of its own over the page, so the tile can't land in the page's logo: it lifts and goes, as the phone's does
 * where it opens without a header.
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
  /** The way out: as long as cover.rs's fade (FADE) before it hides the cover. */
  exit: 260,
  /** The stage starts thinning this far into the way out. */
  fadeFrom: 70,
  /** Reduced motion: nothing moves; the Doug fades into the tile, and the cover fades out once the page painted. */
  reducedIn: 200,
} as const;

/** The tile's first size, as a share of its own (the small tile of the first frame). */
export const SMALL_TILE = 0.56;
/** How far below his place the Doug starts (a share of the tile): wholly under its bottom edge. */
export const HEAD_BELOW = 0.92;
/** How far the tile lifts on its way out (px), and how small it gets. */
export const LIFT = 96;
export const LIFT_SCALE = 0.7;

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
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOut = (t: number) => 1 - (1 - t) ** 3;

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
  const e = easeInOut(k);
  const fade = clamp01((ms - exitAt - LAUNCH.fadeFrom) / (LAUNCH.exit - LAUNCH.fadeFrom));
  return {
    scale: pop + (LIFT_SCALE - pop) * e,
    lift: -LIFT * e,
    // It stays whole while it starts to lift, and goes as the stage does.
    tile: 1 - e,
    glow: light.glow * (1 - k),
    glowScale: light.glowScale,
    head: head * (1 - easeOut(k)),
    headOpacity: 1,
    name: name * (1 - clamp01(k * 3)),
    stage: 1 - easeOut(fade),
    still: k >= 1,
  };
}
