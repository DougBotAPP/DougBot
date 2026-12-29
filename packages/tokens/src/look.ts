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
export const ALL_ACCESSORIES = [...AGENT_ACCESSORIES, ...AGENT_BOT_ACCESSORIES] as const;

/** The choices that look different on the DougBot. */
export const PICKER_EYES: readonly AgentEyes[] = ["round", "dots", "wide", "sleepy"];
export const PICKER_ACCESSORIES: readonly AgentAccessory[] = ["none", "headphones", "tie", "keys"];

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

export const AGENT_LOOK = {
  colors: AGENT_COLORS,
  eyes: AGENT_EYES,
  accessories: ALL_ACCESSORIES,
  shapes: AGENT_SHAPES,
  figures: AGENT_FIGURES,
  materials: AGENT_MATERIALS,
} as const;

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

const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : undefined;

export const colorOf = (v: unknown): AgentColor | undefined =>
  pick(AGENT_COLORS, v) ?? (typeof v === "string" && HEX_COLOR.test(v) ? (v.toLowerCase() as AgentColor) : undefined);

/** Only known values (the backend's allow-list); anything else falls back to the default look. */
export function normalizeAppearance(raw: unknown): AgentAppearance {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const look: AgentAppearance = {
    color: colorOf(o.color),
    eyes: pick(AGENT_EYES, o.eyes),
    accessory: pick(ALL_ACCESSORIES, o.accessory),
  };
  const shape = pick(AGENT_SHAPES, o.shape);
  const figure = pick(AGENT_FIGURES, o.figure);
  const material = pick(AGENT_MATERIALS, o.material);
  if (shape) look.shape = shape;
  if (figure) look.figure = figure;
  if (material) look.material = material;
  return look;
}

/** Editors fill in the required parts of an already normalized look. */
export const fullLook = (a?: AgentAppearance): AgentFullLook => ({
  color: a?.color ?? "sky",
  eyes: a?.eyes ?? "round",
  accessory: a?.accessory ?? "none",
  ...(a?.shape ? { shape: a.shape } : {}),
  ...(a?.figure ? { figure: a.figure } : {}),
  ...(a?.material ? { material: a.material } : {}),
});

/** Whether a look was picked for the bot (a form or a figure): it draws as picked, not from the agent's trade. */
export const pickedLook = (a: AgentAppearance | null | undefined): boolean => Boolean(a?.shape || a?.figure);
