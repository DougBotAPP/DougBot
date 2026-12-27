/** An agent's look, the allow-list the server keeps too: plain values every platform and `@dougbot/client` share. */

/** The agent symbol's preset colors (sky is the default identity); a custom "#rrggbb" is allowed too. */
export const AGENT_COLORS = ["sky", "indigo", "violet", "rose", "amber", "green", "teal", "graphite"] as const;
export type AgentColor = (typeof AGENT_COLORS)[number] | `#${string}`;

/** Mirrors `isHexColor` in packages/ui/src/agent/engine.js, which imports nothing so plain pages can load it. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

export const AGENT_EYES = ["round", "dots", "wide", "happy", "sleepy"] as const;
export type AgentEyes = (typeof AGENT_EYES)[number];

/** Pixel accessories drawn by the agent engine (`ACCESSORIES` in `@dougbot/ui`'s agent engine; same list, "none" first). */
export const AGENT_ACCESSORIES = [
  "none",
  "hat",
  "cap",
  "headphones",
  "bow",
  "crown",
  "antenna",
  "headset",
  "beanie",
  "party",
  "flower",
  "scarf",
] as const;
/**
 * What only the DougBot draws (IDENTIDADE.md §6), not the pixel engine: a tie and keys. Allowed beside
 * `AGENT_ACCESSORIES`; the pixel engine draws nothing for them.
 */
export const AGENT_BOT_ACCESSORIES = ["tie", "keys"] as const;
export type AgentAccessory = (typeof AGENT_ACCESSORIES)[number] | (typeof AGENT_BOT_ACCESSORIES)[number];
const ALL_ACCESSORIES: readonly AgentAccessory[] = [...AGENT_ACCESSORIES, ...AGENT_BOT_ACCESSORIES];

/**
 * The DougBot's forms (`DougBotForma`). An appearance with a `shape` was picked for the bot: it draws that form, color,
 * eyes and accessory; without one, the bot comes from the agent's trade and name (`botDoAgente`).
 */
export const AGENT_SHAPES = ["squircle", "quadrado", "petala", "monitor", "torre", "moeda", "hexagono"] as const;
export type AgentShape = (typeof AGENT_SHAPES)[number];

/**
 * The avatar kit's free figures (`FiguraLivre` in `@dougbot/ui`'s `dougbot-avatares.js`): a look with one draws that
 * figure instead of `shape`'s. The team's six figures are `AGENT_SHAPES` already (the kit draws each form as the figure
 * of its trade), so they are not repeated here.
 */
export const AGENT_FIGURES = [
  "balao",
  "lampada",
  "foguete",
  "nuvem",
  "cadeado",
  "trofeu",
  "lupa",
  "engrenagem",
  "casa",
  "calendario",
  "camera",
  "coracao",
  "estrela",
  "gato",
  "xicara",
  "maleta",
  "chama",
  "diamante",
  "pino",
  "sino",
] as const;
export type AgentFigure = (typeof AGENT_FIGURES)[number];

/**
 * What the bot's body is made of (`MaterialDoKit`): glass, plush or flat. Left out: glass. Where a device can't draw
 * glass or plush, or the page holds too many living faces, the kit draws it flat by itself.
 */
export const AGENT_MATERIALS = ["vidro", "pelucia", "chapado"] as const;
export type AgentMaterial = (typeof AGENT_MATERIALS)[number];

export interface AgentAppearance {
  color?: AgentColor;
  eyes?: AgentEyes;
  accessory?: AgentAccessory;
  shape?: AgentShape;
  /** A free figure of the kit, drawn instead of `shape` (which an editor still sends, `squircle`, for older apps). */
  figure?: AgentFigure;
  /** The body's material; it holds whether or not a form was picked. */
  material?: AgentMaterial;
}

/** A look as the editors hold it: color, eyes and accessory always there, the form, figure and material once picked. */
export type AgentFullLook = Required<Omit<AgentAppearance, "shape" | "figure" | "material">> & {
  shape?: AgentShape;
  figure?: AgentFigure;
  material?: AgentMaterial;
};

const COLOR_SET: ReadonlySet<string> = new Set(AGENT_COLORS);
const EYES_SET: ReadonlySet<string> = new Set(AGENT_EYES);
const ACCESSORY_SET: ReadonlySet<string> = new Set(ALL_ACCESSORIES);
const SHAPE_SET: ReadonlySet<string> = new Set(AGENT_SHAPES);
const FIGURE_SET: ReadonlySet<string> = new Set(AGENT_FIGURES);
const MATERIAL_SET: ReadonlySet<string> = new Set(AGENT_MATERIALS);

function pick<T extends string>(set: ReadonlySet<string>, v: unknown): T | undefined {
  return typeof v === "string" && set.has(v) ? (v as T) : undefined;
}

/** Only known values (the backend's allow-list); anything else falls back to the default look. */
export function normalizeAppearance(raw: unknown): AgentAppearance {
  if (!raw || typeof raw !== "object") {
    return { color: undefined, eyes: undefined, accessory: undefined };
  }
  const o = raw as Record<string, unknown>;
  const rawColor = o.color;
  let color: AgentColor | undefined;
  if (typeof rawColor === "string") {
    if (COLOR_SET.has(rawColor)) color = rawColor as AgentColor;
    else if (rawColor.length === 7 && rawColor.charCodeAt(0) === 35 && HEX_COLOR.test(rawColor)) {
      color = rawColor.toLowerCase() as AgentColor;
    }
  }
  const out: AgentAppearance = {
    color,
    eyes: pick<AgentEyes>(EYES_SET, o.eyes),
    accessory: pick<AgentAccessory>(ACCESSORY_SET, o.accessory),
  };
  const shape = pick<AgentShape>(SHAPE_SET, o.shape);
  if (shape !== undefined) out.shape = shape;
  const figure = pick<AgentFigure>(FIGURE_SET, o.figure);
  if (figure !== undefined) out.figure = figure;
  const material = pick<AgentMaterial>(MATERIAL_SET, o.material);
  if (material !== undefined) out.material = material;
  return out;
}

/** Whether a look was picked for the bot (a form or a figure): it draws as picked, not from the agent's trade. */
export const pickedLook = (a: AgentAppearance | null | undefined): boolean => Boolean(a?.shape || a?.figure);
