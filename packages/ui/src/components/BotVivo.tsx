/**
 * BotVivo: a DougBot of the avatar kit (dougbot-avatares.js) as a React component. Written to sit next to
 * BotFace.tsx in packages/ui/src/components: the same box (`.ac-bot`) and the same `bot` it already receives.
 *
 * BotFace draws the identity's SVG: still, any size, no WebGL. BotVivo mounts the kit on the same box: the body has
 * volume and a material (glass, plush or flat) and it moves; the face is the brand's. Where WebGL2 is missing the
 * kit falls back to the flat material by itself.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FIGURA_DA_FORMA, opcoesDoBot } from "../brand/bot-kit";
import type { DougBotOpcoes } from "../brand/dougbot-avatar.js";
import {
  type AvatarVivo,
  type EstadoDoKit,
  type FundoDoKit,
  type MaterialDoKit,
  montarAvatar,
  type OpcoesDoAvatar,
} from "../brand/dougbot-avatares.js";
import { cx } from "../cx";
import { onSight, type Sight, sight } from "../sight";
import { BotFace } from "./BotFace";
import { type BotTier, joinBotBudget } from "./bot-budget";

export { FIGURA_DA_FORMA, opcoesDoBot };

/**
 * Returns whether a mounted `BotVivo` should pause its loop for the current `sight` state (ADR 0228): while
 * `present` it keeps running, when `idle` only `pensando`/`trabalhando` bots keep moving, and when `away` or `hidden`
 * every bot pauses without unmounting its WebGL/Canvas instance.
 */
export function botVivoPaused(estado: EstadoDoKit, currentSight: Sight): boolean {
  if (currentSight === "present") return false;
  if (currentSight === "idle") return estado !== "pensando" && estado !== "trabalhando";
  return true;
}

export interface BotVivoProps {
  /** Who it is: `botDoAgente(...)` from brand/dougbot-time.ts, the same value BotFace takes. */
  bot: DougBotOpcoes;
  estado?: EstadoDoKit;
  material?: MaterialDoKit;
  /** The form the bot had in the SVG drawer, instead of its figure. */
  classico?: boolean;
  /**
   * The eyes follow the pointer, as on the kit's board. Left out: they do while the face is alive in glass (the page's
   * budget, `bot-budget.ts`), never on a flat or still one.
   */
  seguir?: boolean;
  /** The ground behind it, when the caller knows it. Left out: the kit reads the first solid background behind. */
  fundo?: FundoDoKit;
  /**
   * `true`: a still portrait, whatever the budget. `false`: alive, whatever the budget (a hero). Left out: the page's
   * budget decides (docs/adr/doug-0083-bot-alive.md): alive in glass, alive and flat, or still past the count.
   */
  parado?: boolean;
  /** Its claim on glass when the page is full of faces: a face at work above one at rest, a large one above a small. */
  prioridade?: number;
  /** Size hint (in px) for still `<BotFace>` fallback rendering. */
  guess?: number;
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
  prioridade = 0,
  guess = 36,
  className,
}: BotVivoProps) {
  const box = useRef<HTMLSpanElement>(null);
  const stage = useRef<HTMLSpanElement>(null);
  const vivo = useRef<AvatarVivo | null>(null);
  // The budget's word for this face; a face told what to be (`parado` given) stays out of it.
  const [tier, setTier] = useState<BotTier>(parado === undefined ? "parado" : parado ? "parado" : "vidro");
  const budget = useRef<ReturnType<typeof joinBotBudget> | null>(null);
  const counted = parado === undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the priority follows below without leaving the count
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !counted) return;
    const joined = joinBotBudget(el, prioridade, setTier);
    budget.current = joined;
    setTier(joined.tier);
    return () => {
      budget.current = null;
      joined.stop();
    };
  }, [counted]);
  useEffect(() => {
    budget.current?.setPriority(prioridade);
  }, [prioridade]);
  const now: BotTier = counted ? tier : parado ? "parado" : "vidro";
  const still = now === "parado";
  const [currentSight, setCurrentSight] = useState<Sight>(sight);
  useEffect(() => onSight(setCurrentSight), []);
  const sightPaused = botVivoPaused(estado, currentSight);
  // Who it is is said by the face around it (`Avatar`'s label), once: the drawing itself is decoration.
  const opcoes: OpcoesDoAvatar = {
    ...opcoesDoBot(bot, classico),
    estado,
    material: now === "chapado" ? "chapado" : material,
    seguir: !sightPaused && (seguir ?? now === "vidro"),
    fundo,
    parado: still || sightPaused,
    rotulo: "",
  };
  const atuais = useRef(opcoes);
  atuais.current = opcoes;
  useEffect(() => {
    if (still) return;
    const el = stage.current;
    if (!el) return;
    const avatar = montarAvatar(el, atuais.current);
    vivo.current = avatar;
    return () => {
      vivo.current = null;
      avatar.destruir();
    };
  }, [still]);
  const chave = JSON.stringify(opcoes);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is everything that is drawn
  useEffect(() => {
    if (!still) vivo.current?.atualizar(atuais.current);
  }, [chave, still]);
  return (
    <span
      ref={box}
      className={cx("ac-bot", "ac-bot--vivo", className)}
      data-estado={estado}
      data-vivo={still ? undefined : now}
    >
      {still ? (
        <BotFace bot={bot} estado={estado === "pensando" ? "trabalhando" : estado} guess={guess} />
      ) : (
        <span ref={stage} style={{ display: "block", position: "relative", width: "100%", height: "100%" }} />
      )}
    </span>
  );
}
