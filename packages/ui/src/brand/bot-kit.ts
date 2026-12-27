/**
 * Shared avatar kit 0.3 data and pure SVG fallback (docs/adr/doug-0083-bot-alive.md).
 *
 * One source of truth for the web (`BotVivo.tsx`) and the phone (`apps/mobile`): every team figure (`flor`,
 * `monitor-mesa`, `megafone`, `torre-xadrez`, `saco`, `chip`), the Doug (`doug`: green glass piece with the centered
 * black head), and free figures resolve directly from precomputed `bot-figures.gen.ts` (`stillFaceSpec`), with zero
 * runtime calls into the WebGL2 kit (`dougbot-avatares.js`).
 */

import { type KitFaceSpec, stillFaceSpec } from "./bot-still";
import DougBot, { type DougBotForma, type DougBotOpcoes } from "./dougbot-avatar.js";
import type { AcessorioDoKit, EstadoDoKit, FormaDoKit, OlhoDoKit, OpcoesDoAvatar } from "./dougbot-avatares.js";

export * from "./bot-still";
export { montarAvatar } from "./dougbot-avatares.js";

export type { AcessorioDoKit, EstadoDoKit, FormaDoKit, OlhoDoKit, OpcoesDoAvatar };
export const mix = DougBot.mix;

/**
 * A free agent's form (picked from its trade in `brand/dougbot-time.ts`) as the kit's figure of the same trade, the
 * one the team's bot of that trade has. `squircle` (no trade found) stays as it is.
 */
export const FIGURA_DA_FORMA: Record<DougBotForma, FormaDoKit> = {
  petala: "flor",
  monitor: "monitor-mesa",
  quadrado: "megafone",
  torre: "torre-xadrez",
  moeda: "saco",
  hexagono: "chip",
  squircle: "squircle",
};

/**
 * Who is drawn, in the kit's words. Every key is always there: `atualizar` merges, so a key left out would keep the
 * value of the bot drawn before.
 */
export function opcoesDoBot(bot: DougBotOpcoes, classico = false): OpcoesDoAvatar {
  if (bot.bot) {
    return { bot: bot.bot, classico, forma: undefined, cor: undefined, olho: undefined, acessorio: undefined };
  }
  const forma = bot.forma ?? "squircle";
  // A free figure (`botDoAgente` for an agent the six trades don't name) is the kit's own; the classic drawing keeps
  // the drawer's form.
  const figura = classico ? forma : (bot.figura ?? FIGURA_DA_FORMA[forma]);
  return {
    bot: undefined,
    classico: false,
    forma: figura,
    cor: bot.cor,
    olho: bot.olhos,
    // The headset is SONY's own detail: a free agent's monitor comes without it, as in the SVG drawer.
    acessorio: figura === "monitor-mesa" ? null : bot.acessorio,
  };
}

/**
 * Resolves the exact avatar kit 0.3 face geometry and colors for `bot` from the precomputed table (`stillFaceSpec`),
 * matching `dougbot-avatares.js` (`ficha`) without evaluating the WebGL2 kit at runtime.
 * Both Skia (live) and SVG (still fallback) draw from this same spec.
 */
export function kitFaceSpec(bot: DougBotOpcoes, _classico = false): KitFaceSpec {
  return stillFaceSpec(bot);
}
