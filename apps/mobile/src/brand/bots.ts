/**
 * Mobile bridge to the shared DougBot avatar identity (`@dougbot/ui/brand/dougbot-time` and
 * `@dougbot/ui/brand/bot-kit`): zero copied team/trade tables, so every agent resolves to the exact same avatar kit
 * 0.3 figure, color, eyes, and accessories on web, Mac, and phone (docs/adr/doug-0083-bot-alive.md).
 *
 * Pure (no React Native): unit-tested.
 */
import {
  AGENT_FIGURES,
  AGENT_MATERIALS,
  type AgentAccessory,
  type AgentAppearance,
  type AgentColor,
  type AgentEyes,
  type AgentFigure,
  type AgentMaterial,
  type AgentShape,
} from "@dougbot/tokens/look";
import { type EstadoDoKit, kitFaceSpec, kitSvg } from "@dougbot/ui/brand/bot-kit";
import DougBot, { type DougBotEstado, type DougBotOpcoes } from "@dougbot/ui/brand/dougbot-avatar";
import {
  BOTS_DO_TIME,
  botDoAgente as botDoAgenteUi,
  CORES_LIVRES,
  corDoBot,
  OFICIOS,
} from "@dougbot/ui/brand/dougbot-time";

export type { DougBotEstado, DougBotOpcoes, EstadoDoKit };
export { BOTS_DO_TIME, CORES_LIVRES, corDoBot, DougBot, OFICIOS };

const FORMAS = new Set<string>(["squircle", "quadrado", "petala", "monitor", "torre", "moeda", "hexagono"]);
const FIGURE_SET = new Set<string>(AGENT_FIGURES);
const MATERIAL_SET = new Set<string>(AGENT_MATERIALS);
const HEX_RGB_RE = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i;
const MAX_ICON_COLOR_CACHE = 128;
const iconColorCache = new Map<string, IconColor>();

/** What an agent's bot is drawn from on mobile (optional `name` and fallback `id` for preview/sample looks). */
export interface AgenteParaBot {
  name?: string | null;
  handle?: string | null;
  role?: string | null;
  /** `right_hand`: the team's right hand (ADR 0137), the Doug whatever its name. */
  builtin?: string | null;
  /** When there is no name (a look being picked, a sample): a steady key for the free bot. */
  id?: string | null;
  /** The look picked for it (the web's picker): with a `shape`, the bot is drawn as picked (the Doug stays the Doug). */
  look?: {
    shape?: string;
    figure?: string;
    material?: string;
    color?: string;
    eyes?: string;
    accessory?: string;
  } | null;
}

const oneOf = <T extends string>(set: ReadonlySet<string>, v: string | undefined): T | undefined =>
  v && set.has(v) ? (v as T) : undefined;

/** Resolves an agent to its shared DougBot options using `@dougbot/ui/brand/dougbot-time`. */
export function botDoAgente(a: AgenteParaBot): DougBotOpcoes {
  const rawLook = a.look;
  const figure = oneOf<AgentFigure>(FIGURE_SET, rawLook?.figure);
  const material = oneOf<AgentMaterial>(MATERIAL_SET, rawLook?.material);
  const validShape = rawLook?.shape && FORMAS.has(rawLook.shape) ? (rawLook.shape as AgentShape) : undefined;
  // A form or a figure draws the bot as picked; a material alone keeps the bot the agent is, in that material.
  let look: AgentAppearance | null = null;
  if (validShape || figure) {
    const next: AgentAppearance = { shape: validShape ?? "squircle" };
    if (figure) next.figure = figure;
    if (material) next.material = material;
    if (rawLook?.color) next.color = rawLook.color as AgentColor;
    if (rawLook?.eyes) next.eyes = rawLook.eyes as AgentEyes;
    if (rawLook?.accessory) next.accessory = rawLook.accessory as AgentAccessory;
    look = next;
  } else if (material) {
    look = { material };
  }
  return botDoAgenteUi({
    name: a.name || a.id || "bot",
    handle: a.handle,
    role: a.role,
    builtin: a.builtin,
    look,
  });
}

/**
 * Renders the avatar kit 0.3 figure as a crisp static SVG (used for live activities, push icons, stickers, and
 * off-budget still faces). Removes fixed width/height/title so native views size and label it.
 */
export function svgDoBot(opcoes: DougBotOpcoes & { tamanho: number; estado?: EstadoDoKit; claro?: boolean }): string {
  const spec = kitFaceSpec(opcoes);
  return kitSvg(spec, {
    estado: opcoes.estado ?? "ok",
    size: opcoes.tamanho,
    claro: opcoes.claro ?? false,
    id: opcoes.id ?? "b",
  });
}

/** The icon family's colors (`ICON_COLORS` of doug-icons.js) an agent's face may take. */
export type IconColor = "green" | "yellow" | "orange" | "pink" | "violet" | "blue" | "cyan" | "white";

/**
 * An agent's color (`#rrggbb`) as the nearest of the icon family's (`iconSvg`): by its hue, white when it has almost
 * none. Pure, so it is unit-tested.
 */
export function iconColorOf(hex: string): IconColor {
  const cached = iconColorCache.get(hex);
  if (cached !== undefined) return cached;
  const m = HEX_RGB_RE.exec(hex.trim());
  let out: IconColor = "white";
  if (m) {
    const r = Number.parseInt(m[1] ?? "0", 16) / 255;
    const g = Number.parseInt(m[2] ?? "0", 16) / 255;
    const b = Number.parseInt(m[3] ?? "0", 16) / 255;
    const max = r > g ? (r > b ? r : b) : g > b ? g : b;
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;
    const d = max - min;
    if (d >= 0.12) {
      const h = max === r ? (((g - b) / d) % 6) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
      const hue = (h + 360) % 360;
      if (hue < 15 || hue >= 300) out = "pink";
      else if (hue < 40) out = "orange";
      else if (hue < 72) out = "yellow";
      else if (hue < 155) out = "green";
      else if (hue < 200) out = "cyan";
      else if (hue < 250) out = "blue";
      else out = "violet";
    }
  }
  if (iconColorCache.size >= MAX_ICON_COLOR_CACHE) {
    const oldest = iconColorCache.keys().next();
    if (!oldest.done) iconColorCache.delete(oldest.value);
  }
  iconColorCache.set(hex, out);
  return out;
}
