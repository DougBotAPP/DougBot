import { useEffect, useId, useMemo, useRef, useState } from "react";
import DougBot, { type DougBotEstado, type DougBotOpcoes } from "../brand/dougbot-avatar.js";
import { cx } from "../cx";

const escapeXml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/** Each drawing's picture once, kept: faces alike get the same address, so the browser decodes it once. */
const pictures = new Map<string, string>();
const staticPictures = new Map<string, string>();
const faceCallbacks = new WeakMap<Element, (width: number) => void>();
let faceObserver: ResizeObserver | null = null;

function sharedFaceObserver(): ResizeObserver | null {
  if (faceObserver) return faceObserver;
  if (typeof ResizeObserver === "undefined") return null;
  faceObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const cb = faceCallbacks.get(entry.target);
      if (!cb) continue;
      const w = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width ?? 0;
      if (w > 0) cb(Math.round(w));
    }
  });
  return faceObserver;
}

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
 * A DougBot drawn by the identity's code (`dougbot-avatar.js`, IDENTIDADE.md §8): SVG in the DOM, never an image.
 * It reads its own size: under 60 px the Doug's head fills his piece, under 44 px the light on the floor goes out
 * (§7 "Tamanhos"). `guess` is the size before the first measure (the class's), so the first paint is already right.
 */
export function BotFace({
  bot,
  estado = "ok",
  guess = 36,
  titulo,
  semBrilho,
  className,
}: {
  bot: DougBotOpcoes;
  estado?: DougBotEstado;
  guess?: number;
  titulo?: string;
  /** No light on the floor at any size (a light ground, a busy row). */
  semBrilho?: boolean;
  className?: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const [px, setPx] = useState(guess);
  // Read by a single shared observer, which reports after layout and before the frame is painted: reading
  // `clientWidth` or creating per-face ResizeObservers across a busy chat thread wastes layout and observer overhead.
  useEffect(() => {
    const el = box.current;
    const ro = el ? sharedFaceObserver() : null;
    if (!el || !ro) return;
    faceCallbacks.set(el, setPx);
    ro.observe(el);
    return () => {
      faceCallbacks.delete(el);
      ro.unobserve(el);
    };
  }, []);
  // At work its eyes scan and its body bobs (doug.css animates parts of the drawing): the drawing itself in the page.
  // Otherwise a picture of it: the browser draws its blurs once and every face alike shares it, instead of hundreds of
  // filtered drawings repainted with the page (the chat's and the sidebar's faces were most of a heavy page's paint).
  // From 44 px the drawing's light and glow reach past its box (`overflow: visible`), which a picture would cut: few
  // faces are that big, and they stay drawn in the page.
  const live = estado === "trabalhando" || px >= 44;
  // Ids inside the SVG are per drawing when it is in the page (two bots never share a gradient); a picture keeps its
  // own, so one id makes every picture of the same face one and the same.
  const ownId = `b${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const staticKey = live
    ? null
    : `${bot.bot ?? ""}|${bot.forma ?? ""}|${bot.cor ?? ""}|${bot.olhos ?? ""}|${bot.acessorio ?? ""}|${estado}|${px}|${semBrilho ? 1 : 0}`;
  const picture = useMemo(() => {
    if (!staticKey) return null;
    const cached = staticPictures.get(staticKey);
    if (cached) return cached;
    const svg = DougBot.avatar({
      ...bot,
      estado,
      tamanho: px,
      brilho: false,
      id: "b",
      // The name is a person's words: escaped, as everything put in the markup.
      titulo: titulo ? escapeXml(titulo) : undefined,
    })
      .replace(/ width="\d+(\.\d+)?" height="\d+(\.\d+)?"/, "")
      // Who it is is said by the face around it (`Avatar`'s label), once: the drawing itself is decoration.
      .replace(/ role="img" aria-label="[^"]*"><title>[^<]*<\/title>/, ' aria-hidden="true" focusable="false">');
    const url = pictureOf(svg);
    if (staticPictures.size > 400) staticPictures.clear();
    staticPictures.set(staticKey, url);
    return url;
  }, [staticKey, bot, estado, px, titulo]);
  const svg = useMemo(
    () =>
      live
        ? DougBot.avatar({
            ...bot,
            estado,
            tamanho: px,
            brilho: !semBrilho && px >= 44,
            id: ownId,
            titulo: titulo ? escapeXml(titulo) : undefined,
          })
            .replace(/ width="\d+(\.\d+)?" height="\d+(\.\d+)?"/, "")
            .replace(/ role="img" aria-label="[^"]*"><title>[^<]*<\/title>/, ' aria-hidden="true" focusable="false">')
        : "",
    [live, bot, estado, px, semBrilho, ownId, titulo],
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
      // biome-ignore lint/security/noDangerouslySetInnerHtml: the identity's own drawing (fixed shapes and colors); the one word from outside, the title, is escaped
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
