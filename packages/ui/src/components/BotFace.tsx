import { lazy, Suspense, useId, useMemo, useRef } from "react";
import { kitSvg, stillFaceSpec } from "../brand/bot-still";
import type { DougBotEstado, DougBotOpcoes } from "../brand/dougbot-avatar.js";
import { cx } from "../cx";
import { useDocumentFundo } from "../hooks/useDocumentFundo";
import { useFaceWidth } from "../hooks/useFaceWidth";

const LazyBotMarcaFace = lazy(() => import("./BotMarcaFace").then((m) => ({ default: m.BotMarcaFace })));

/** Each drawing's picture once, kept: faces alike get the same address, so the browser decodes it once. */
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

/**
 * The face as SVG: the avatar kit's own figure, so a still face and a living one (`BotVivo`) are the same bot
 * (docs/adr/doug-0083-bot-alive.md). `marca` is the product's mark instead: the Doug peeking from his green piece.
 */
function drawing(bot: DougBotOpcoes, o: { estado: DougBotEstado; px: number; claro: boolean; id: string }): string {
  return kitSvg(stillFaceSpec(bot), { estado: o.estado, size: o.px, claro: o.claro, id: o.id });
}

/**
 * A DougBot standing still, drawn by code: SVG in the DOM, never an image. It reads its own size (under 60 px the
 * Doug's head fills his piece). `guess` is the size before the first measure (the class's), so the first paint is
 * already right.
 */
export function BotFace({
  bot,
  estado = "ok",
  guess = 36,
  marca = false,
  className,
}: {
  bot: DougBotOpcoes;
  estado?: DougBotEstado;
  guess?: number;
  /** The product's own mark (the boot's Doug), in the identity's drawing. */
  marca?: boolean;
  className?: string;
}) {
  if (marca) {
    return (
      <Suspense fallback={<BotKitFace bot={bot} estado={estado} guess={guess} className={className} />}>
        <LazyBotMarcaFace bot={bot} estado={estado} guess={guess} className={className} />
      </Suspense>
    );
  }
  return <BotKitFace bot={bot} estado={estado} guess={guess} className={className} />;
}

function BotKitFace({
  bot,
  estado,
  guess,
  className,
}: {
  bot: DougBotOpcoes;
  estado: DougBotEstado;
  guess: number;
  className?: string;
}) {
  const claro = useDocumentFundo() === "claro";
  const box = useRef<HTMLSpanElement>(null);
  const px = useFaceWidth(box) ?? guess;
  // At work its body bobs (doug.css): the drawing itself in the page. Otherwise a picture of it: the browser draws it
  // once and every face alike shares it. From 44 px it stays drawn in the page, crisp while it is scaled.
  const live = estado === "trabalhando" || px >= 44;
  // Ids inside the SVG are per drawing when it is in the page (two bots never share a gradient); a picture keeps its
  // own, so one id makes every picture of the same face one and the same.
  const ownId = `b${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const staticKey = live
    ? null
    : `${bot.bot ?? ""}|${bot.forma ?? ""}|${bot.cor ?? ""}|${bot.olhos ?? ""}|${bot.acessorio ?? ""}|${estado}|${px}|${claro ? 1 : 0}`;
  const picture = useMemo(() => {
    if (!staticKey) return null;
    const cached = staticPictures.get(staticKey);
    if (cached) return cached;
    const svg = drawing(bot, { estado, px, claro, id: "b" });
    const url = pictureOf(svg);
    if (staticPictures.size > 400) staticPictures.clear();
    staticPictures.set(staticKey, url);
    return url;
  }, [staticKey, bot, estado, px, claro]);
  const svg = useMemo(
    () => (live ? drawing(bot, { estado, px, claro, id: ownId }) : ""),
    [live, bot, estado, px, claro, ownId],
  );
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
      // biome-ignore lint/security/noDangerouslySetInnerHtml: the kit's own drawing: fixed shapes and colors, no word from outside
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
