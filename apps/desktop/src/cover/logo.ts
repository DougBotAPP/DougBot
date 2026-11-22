/**
 * The official logo for the cover's opening (docs/adr/doug-0055-redesign-vidro.md): the green glass tile and the Doug
 * peeking from its bottom right corner, in two layers so the head can rise into the tile. The same drawing as the app
 * icons' drawer's `peek` pose on the day's green (apps/mobile/src/brand/doug-icons.js, which writes
 * packages/ui's doug-logo.gen.ts): the ground's stops, the head's place, size and turn, its soft shadow. Drawn by the
 * identity's own code (`dougbot-avatar.js`), so the cover stays a small page of its own.
 */
import DougBot, { type DougBotOlhar } from "@dougbot/ui/brand/dougbot-avatar";

/** Every layer is drawn on this square. */
const SIDE = 1024;
/** The peek pose: the head 1.3 of the side, its middle low and to the right, turned to the left. */
const PEEK = { scale: 1.3, x: 0.64, y: 0.68, degrees: -18 };
/** The front pose's head share, against which the shadow's blur and offset are measured. */
const FRONT = 0.824;

const r = (v: number) => Math.round(v * 1000) / 1000;
const svg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIDE} ${SIDE}" preserveAspectRatio="xMidYMid slice">${body}</svg>`;

/** The tile's ground: the day's green glass, light from above and the color in depth below. */
export function logoGround(): string {
  return svg(
    `<defs><linearGradient id="cg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${SIDE}"><stop offset="0" stop-color="#E2FF98"/><stop offset=".3" stop-color="#CEFF63"/><stop offset=".66" stop-color="#9CFA05"/><stop offset="1" stop-color="#72D400"/></linearGradient>` +
      `<radialGradient id="cgl" gradientUnits="userSpaceOnUse" cx="512" cy="-60" r="620"><stop offset="0" stop-color="#fff" stop-opacity=".46"/><stop offset=".5" stop-color="#fff" stop-opacity=".15"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
      `<radialGradient id="cgd" gradientUnits="userSpaceOnUse" cx="512" cy="1180" r="560"><stop offset="0" stop-color="#3F8A00" stop-opacity=".5"/><stop offset="1" stop-color="#3F8A00" stop-opacity="0"/></radialGradient></defs>` +
      `<rect width="${SIDE}" height="${SIDE}" fill="url(#cg)"/><rect width="${SIDE}" height="${SIDE}" fill="url(#cgl)"/><rect width="${SIDE}" height="${SIDE}" fill="url(#cgd)"/>`,
  );
}

/** The Doug's head (viewBox 120) placed as the peek pose, with `id` prefixing its inner ids. */
function head(opcoes: Record<string, unknown>, id: string, dy = 0): string {
  const inner = DougBot.avatar({ bot: "doug", tamanho: 120, perto: false, brilho: false, peca: false, id, ...opcoes })
    .replace(/^<svg[^>]*>/, "")
    .replace(/<\/svg>$/, "")
    .replace(/<title>[^<]*<\/title>/, "");
  const k = (SIDE * PEEK.scale) / 120;
  return `<g transform="translate(${r(SIDE * PEEK.x)} ${r(SIDE * PEEK.y + dy)}) rotate(${PEEK.degrees}) scale(${r(k)}) translate(-60 -60)">${inner}</g>`;
}

/** The head and its soft shadow on the glass; `olhar` is what his eyes do (asleep while the server can't be reached). */
export function logoFigure(olhar: DougBotOlhar = "normal"): string {
  const s = PEEK.scale / FRONT;
  const shadow = `<defs><filter id="cs1" filterUnits="userSpaceOnUse" x="-400" y="-400" width="${SIDE + 800}" height="${SIDE + 800}"><feGaussianBlur stdDeviation="${r(41 * s)}"/></filter></defs><g opacity=".17" filter="url(#cs1)">${head({ material: "chapado", cor: "#2C4601", estado: "dormindo" }, "chs", 0.049 * SIDE * s)}</g>`;
  return svg(shadow + head({ material: "preto", cor: "#9CFA05", olhar }, `ch${olhar.replace(/\W/g, "")}`));
}
