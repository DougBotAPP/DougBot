import { useId, useMemo, useRef } from "react";
import DougBot, { type DougBotEstado, type DougBotOpcoes } from "../brand/dougbot-avatar.js";
import { cx } from "../cx";
import { useFaceWidth } from "../hooks/useFaceWidth";

const pictures = new Map<string, string>();
const staticPictures = new Map<string, string>();

function pictureOf(svg: string): string {
  let url = pictures.get(svg);
  if (!url) {
    const withNs = svg.includes("xmlns=") ? svg : svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
    url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(withNs)}`;
    if (pictures.size > 400) pictures.clear();
    pictures.set(svg, url);
  }
  return url;
}

function drawMarca(bot: DougBotOpcoes, estado: DougBotEstado, px: number, id: string): string {
  return (
    DougBot.avatar({ ...bot, estado, tamanho: px, brilho: false, id })
      .replace(/ width="\d+(\.\d+)?" height="\d+(\.\d+)?"/, "")
      // Who it is is said by the face around it (`Avatar`/`DougMark`'s label), once: the drawing itself is decoration.
      .replace(/ role="img" aria-label="[^"]*"><title>[^<]*<\/title>/, ' aria-hidden="true" focusable="false">')
  );
}

/** Lazy-loaded product mark renderer (`BotFace` with `marca`), keeping `dougbot-avatar.js` off the `faces` chunk. */
export function BotMarcaFace({
  bot,
  estado = "ok",
  guess = 36,
  className,
}: {
  bot: DougBotOpcoes;
  estado?: DougBotEstado;
  guess?: number;
  className?: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const px = useFaceWidth(box) ?? guess;
  const live = estado === "trabalhando" || px >= 44;
  const ownId = `b${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const staticKey = live
    ? null
    : `${bot.bot ?? ""}|${bot.forma ?? ""}|${bot.cor ?? ""}|${bot.olhos ?? ""}|${bot.acessorio ?? ""}|${estado}|${px}`;
  const picture = useMemo(() => {
    if (!staticKey) return null;
    const cached = staticPictures.get(staticKey);
    if (cached) return cached;
    const svg = drawMarca(bot, estado, px, "b");
    const url = pictureOf(svg);
    if (staticPictures.size > 400) staticPictures.clear();
    staticPictures.set(staticKey, url);
    return url;
  }, [staticKey, bot, estado, px]);
  const svg = useMemo(() => (live ? drawMarca(bot, estado, px, ownId) : ""), [live, bot, estado, px, ownId]);
  if (picture) {
    return (
      <span ref={box} className={cx("ac-bot", className)} data-estado={estado}>
        <img className="ac-bot__img" src={picture} alt="" draggable={false} decoding="async" />
      </span>
    );
  }
  return (
    <span
      ref={box}
      className={cx("ac-bot", className)}
      data-estado={estado}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: the identity's own drawing: fixed shapes and colors, no word from outside
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
