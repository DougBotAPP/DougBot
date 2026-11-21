import { artTransform, EYES_AT_REST, eyePathD, eyeShape, eyeStroke, ICON_SIDE } from "../motion/doug-face";
import { DOUG_FACE_ART } from "../motion/doug-face-art.gen";
import DougBot from "./dougbot-avatar.js";

/** The browser tab's icon: the Doug close up, no light on the floor (IDENTIDADE.md §3), fixed ids. */
export const dougFavicon = () =>
  `${DougBot.avatar({ bot: "doug", perto: true, brilho: false, id: "dbf", tamanho: 64, titulo: "DougBot" })}\n`;

/**
 * The boot screen's Doug, written into index.html: the official logo (the green tile, the Doug peeking from its
 * corner) with his head and eyes apart, so the page's own CSS pops him up to peek and blinks him while the app loads
 * (docs/adr/doug-0060-animations.md; the phone's launch, lighter). The parts are the identity's drawers'
 * (`motion/doug-face-art.gen.ts`), the eyes the shared face numbers.
 */
export const dougBoot = () => {
  const inner = (svg: string) => svg.replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "");
  const eyes = [0, 1]
    .map((i) => {
      const e = eyeStroke(eyeShape("idle", i), EYES_AT_REST);
      return `<path class="boot-logo__eye" d="${eyePathD(e)}" stroke="#fff" stroke-width="${e.width}" stroke-linecap="round" fill="none"/>`;
    })
    .join("");
  const r = Math.round(ICON_SIDE * 0.28);
  return (
    `<svg class="boot-logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_SIDE} ${ICON_SIDE}" aria-hidden="true" focusable="false">` +
    `<defs><clipPath id="blc"><rect width="${ICON_SIDE}" height="${ICON_SIDE}" rx="${r}"/></clipPath></defs>` +
    `<g clip-path="url(#blc)">${inner(DOUG_FACE_ART.logoGround)}` +
    `<g class="boot-logo__head">${inner(DOUG_FACE_ART.logoFigure)}<g transform="${artTransform("logo")}">${eyes}</g></g>` +
    "</g></svg>"
  );
};

/**
 * A drawing beside words that already name the product: sized by its page, said by nothing (the cut `BotFace`
 * makes). `classe` is the page's own class for it.
 */
const quiet = (svg: string, classe?: string) =>
  svg
    .replace(/ role="img" aria-label="[^"]*"><title>[^<]*<\/title>/, ' aria-hidden="true" focusable="false">')
    .replace(/^<svg /, classe ? `<svg class="${classe}" ` : "<svg ");

/** The Doug close up for a page the server writes by itself (a link that didn't open): `id` prefixes its inner ids. */
export const dougMark = (id: string) => quiet(DougBot.avatar({ bot: "doug", perto: true, brilho: false, id }));

/**
 * The page a proxy serves while the server is away (apps/web/public/unavailable.html) loads nothing and travels
 * whole inside docker-compose.yml, under 16 KB: its tab's icon is the Doug's flat drawing (the same shapes without
 * the glass's light), and in its middle the Doug in glass, asleep while the server is.
 */
const FLAT = { bot: "doug", perto: true, material: "chapado", brilho: false } as const;
export const dougOutageIcon = () =>
  `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(DougBot.avatar({ ...FLAT, id: "dbo", titulo: "DougBot" }))}">`;
export const dougOutageMark = () =>
  quiet(DougBot.avatar({ bot: "doug", estado: "dormindo", brilho: true, id: "dbu" }), "doug");
