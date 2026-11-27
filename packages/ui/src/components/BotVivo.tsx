/**
 * BotVivo: a DougBot of the avatar kit (dougbot-avatares.js) as a React component. Written to sit next to
 * BotFace.tsx in packages/ui/src/components: the same box (`.ac-bot`) and the same `bot` it already receives.
 *
 * BotFace draws the identity's SVG: still, any size, no WebGL. BotVivo mounts the kit on the same box: the body has
 * volume and a material (glass, plush or flat) and it moves; the face is the brand's. Where WebGL2 is missing the
 * kit falls back to the flat material by itself.
 */
import { useEffect, useLayoutEffect, useRef } from "react";
import type { DougBotForma, DougBotOpcoes } from "../brand/dougbot-avatar.js";
import {
  type AvatarVivo,
  type EstadoDoKit,
  type FormaDoKit,
  type FundoDoKit,
  type MaterialDoKit,
  montarAvatar,
  type OpcoesDoAvatar,
} from "../brand/dougbot-avatares.js";
import { cx } from "../cx";

/**
 * A free agent's form (picked from its trade in brand/dougbot-time.ts) as the kit's figure of the same trade, the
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
  const figura = classico ? forma : FIGURA_DA_FORMA[forma];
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

export interface BotVivoProps {
  /** Who it is: `botDoAgente(...)` from brand/dougbot-time.ts, the same value BotFace takes. */
  bot: DougBotOpcoes;
  estado?: EstadoDoKit;
  material?: MaterialDoKit;
  /** The form the bot had in the SVG drawer, instead of its figure. */
  classico?: boolean;
  /** The eyes follow the pointer: for a hero or a profile card, not for every face in a long list. */
  seguir?: boolean;
  /** The ground behind it, when the caller knows it. Left out: the kit reads the first solid background behind. */
  fundo?: FundoDoKit;
  /** A still portrait: no motion at all. */
  parado?: boolean;
  className?: string;
}

export function BotVivo({
  bot,
  estado = "ok",
  material = "vidro",
  classico,
  seguir,
  fundo,
  parado,
  className,
}: BotVivoProps) {
  const box = useRef<HTMLSpanElement>(null);
  const vivo = useRef<AvatarVivo | null>(null);
  // Who it is is said by the face around it (`Avatar`'s label), once: the drawing itself is decoration.
  const opcoes: OpcoesDoAvatar = { ...opcoesDoBot(bot, classico), estado, material, seguir, fundo, parado, rotulo: "" };
  const atuais = useRef(opcoes);
  atuais.current = opcoes;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const avatar = montarAvatar(el, atuais.current);
    vivo.current = avatar;
    return () => {
      vivo.current = null;
      avatar.destruir();
    };
  }, []);
  const chave = JSON.stringify(opcoes);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is everything that is drawn
  useEffect(() => {
    vivo.current?.atualizar(atuais.current);
  }, [chave]);
  return <span ref={box} className={cx("ac-bot", "ac-bot--vivo", className)} data-estado={estado} />;
}
