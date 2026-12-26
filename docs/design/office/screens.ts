import type { Station } from "./model";

const many = (n: number, draw: (i: number) => string) => Array.from({ length: n }, (_, i) => draw(i)).join("");
const rect = (x: number, y: number, w: number, h: number, fill: string, r = 0) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`;
const text = (x: number, y: number, label: string, size = 16, fill = "#eef0f3", weight = 500) =>
  `<text x="${x}" y="${y}" fill="${fill}" font-weight="${weight}" font-size="${size}">${label}</text>`;
const tool = (name: string, x: number, y: number, color = "#c5c6cb", size = 20) =>
  `<use href="#i-${name}" x="${x}" y="${y}" width="${size}" height="${size}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`;
const cursor = (x: number, y: number, fill: string) =>
  `<g transform="translate(${x} ${y})"><path class="pointer" d="M0 0L10 34L16 19L31 15Z" stroke="#fff" stroke-width="2.5" stroke-linejoin="round" fill="${fill}"/></g>`;

function flower(x: number, y: number, scale: number, color: string, center: string) {
  return `<g transform="translate(${x} ${y}) scale(${scale}) rotate(16)">
    ${many(10, (i) => `<ellipse cy="-43" rx="18" ry="49" transform="rotate(${i * 36})" fill="${color}"/>`)}
    <circle r="21" fill="${center}"/></g>`;
}

function design(key: string, s: Station) {
  const berry = "#650e31",
    peach = "#ffb6bb",
    red = "#f54314",
    cream = "#fff1cd";
  const x = s.elapsed >= 357 ? 406 : 225;
  return `${rect(0, 0, 640, 260, "#e7e4e1")}
  <defs><clipPath id="${key}cover">${rect(44, 23, 165, 214, "white")}</clipPath>
  <clipPath id="${key}slide">${rect(225, 23, 165, 214, "white")}</clipPath>
  <clipPath id="${key}end">${rect(406, 23, 165, 214, "white")}</clipPath></defs>
  <g clip-path="url(#${key}cover)">
  ${rect(44, 23, 165, 214, peach)}
  ${flower(115, 209, 1.22, red, berry)}
  <g font-family="Georgia,serif" font-style="italic" letter-spacing="-5">${text(52, 100, "Flora", 76, berry)}</g>
  ${text(63, 47, "COLEÇÃO    /    01", 11, berry, 700)}</g>
  <g clip-path="url(#${key}slide)">
  ${rect(225, 23, 165, 214, red)}
  ${flower(367, 48, 0.83, peach, berry)}${flower(234, 216, 0.79, berry, cream)}
  <g font-family="Georgia,serif" letter-spacing="-1">${text(240, 110, "Tudo", 43, cream)}${text(240, 151, "floresce.", 39, cream)}</g>
  </g><g clip-path="url(#${key}end)">
  ${rect(406, 23, 165, 214, berry)}
  ${flower(430, 80, 0.96, peach, red)}${flower(560, 165, 0.88, red, cream)}${flower(537, 18, 0.5, cream, red)}
  ${text(421, 217, "Flora", 26, cream, 700)}</g>
  ${rect(580, 22, 47, 216, "#fafafa", 12)}
  ${["pointerTool", "textTool", "rectangle", "pen", "image", "layers"].map((item, i) => tool(item, 593, 37 + i * 33, "#493c47", 21)).join("")}
  <g transform="translate(${x} 0)" stroke="#2765ed" stroke-width="2.5">
    ${rect(9, 74, 148, 88, "none")}${[9, 157].map((j) => [74, 162].map((k) => rect(j - 4, k - 4, 8, 8, "white")).join("")).join("")}
  </g>${cursor(x + 128, 142, "#ee3182")}`;
}

function code(s: Station) {
  const gray = "#969fae",
    lime = "#b9ef70";
  if (s.elapsed >= 432)
    return `${rect(0, 0, 640, 260, "#f1f3f5")}
    ${text(38, 51, "Resumo do pedido", 26, "#21262a", 700)}${text(38, 94, "Subtotal", 19, "#313437")}${text(495, 94, "R$ 200,00", 19, "#313437")}
    ${text(38, 131, "Cupom  ·  10%", 19, "#26754e")}${text(480, 131, "− R$ 20,00", 19, "#26754e")}
    ${rect(38, 158, 560, 1, "#c4cbd0")}${text(38, 207, "Total", 28, "#21262a", 700)}${text(456, 207, "R$ 180,00", 28, "#21262a", 700)}`;
  return `${rect(0, 0, 640, 260, "#161821")}
    ${rect(0, 0, 640, 40, "#242632")}${rect(0, 0, 194, 40, "#161821")}
    ${text(18, 26, "TS", 16, "#79b7ff", 800)}${text(51, 26, "checkout.ts", 18)}
    ${text(218, 26, "checkout.test.ts", 18, gray)}
    <g font-family="jetbrains-mono,monospace">
    ${many(4, (i) => text(19, 74 + i * 29, String(38 + i), 16, gray))}
    ${rect(58, 85, 582, 28, "#203738")}
    ${text(75, 74, '<tspan fill="#c69dff">function</tspan> <tspan fill="#84c4ff">calculateTotal</tspan>(cart) {', 20)}
    ${text(76, 106, '<tspan fill="#82dfa3">+ </tspan><tspan fill="#c69dff">const</tspan> total = cart.sum() - discount', 19)}
    ${text(98, 134, '<tspan fill="#c69dff">return</tspan> Math.max(<tspan fill="#fcb481">0</tspan>, total)', 19)}
    ${text(75, 161, "}", 19)}
    ${rect(0, 177, 640, 83, "#101217")}${rect(0, 177, 640, 1, "#393b4a")}
    ${text(20, 209, '<tspan fill="#6cc9ff">❯</tspan> bun test checkout.test.ts', 19)}
    ${text(20, 240, `✓ ${Math.min(23, Math.floor((24 * (s.elapsed - 321)) / 111))} / 24 testes passaram`, 18, lime)}
    <rect x="321" y="225" width="10" height="17" class="caret" fill="#c6d0dc"/></g>`;
}

function report(key: string) {
  const ink = "#202630",
    gray = "#606b78";
  const line =
    "M39 201 C67 204 72 165 101 168 S133 191 163 174 S194 139 223 149 S261 178 294 148 S329 112 362 121 S398 151 429 130 S466 81 496 91 S540 130 598 64";
  return `${rect(0, 0, 640, 260, "#f8f9fa")}
    ${text(36, 39, "Retorno sobre anúncios", 21, ink, 650)}
    ${text(36, 88, "4,82×", 46, ink, 730)}
    ${rect(160, 55, 92, 32, "#def1dc", 16)}${text(173, 77, "↗ 18,4%", 18, "#22724d", 700)}
    ${text(477, 39, "Últimos 7 dias", 19, gray)}
    <linearGradient id="${key}fill" x2="0" y2="1"><stop stop-color="#b3ed42" stop-opacity=".66"/><stop offset="1" stop-color="#b3ed42" stop-opacity="0"/></linearGradient>
    ${many(4, (i) => rect(39, 112 + 33 * i, 559, 1, "#dfe3e6"))}
    <path d="M39 173 Q67 159 99 180 T170 193 T236 171 T303 185 T380 165 T451 138 T514 159 T598 119" stroke="#a8b2bd" stroke-width="3" stroke-dasharray="6 7" fill="none"/>
    <path d="${line}V212H39Z" fill="url(#${key}fill)"/>
    <path d="${line}" stroke="#52830b" stroke-width="4" fill="none"/>
    <circle cx="598" cy="64" r="7" stroke="#52830b" fill="#ceff6b" stroke-width="3"/>
    ${["seg", "ter", "qua", "qui", "sex", "sáb", "dom"].map((d, i) => text(35 + i * 90, 239, d, 17, gray)).join("")}
    ${cursor(432, 124, "#ec821c")}`;
}

// Jagged ridgelines at several depths, with the same silhouette on each redraw.
function video(key: string, s: Station) {
  let seed = 41;
  function noise() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  const ridge = (level: number, index: number) => {
    let y = 0;
    const points = many(161, (i) => {
      const x = i * 4;
      y = y * 0.86 + (noise() - 0.5) * 8;
      const h =
        level -
        Math.abs(338 - x) * (0.12 + index * 0.024) +
        13 * Math.sin(i * 0.103 + index * 2) +
        6 * Math.cos(i * 0.22) +
        y;
      return `L${x} ${Math.round(h)}`;
    });
    return `<path d="M0 180${points}V180Z" fill="${["#ce8e89", "#9c7481", "#565772", "#2b405b", "#13283c"][index]}"/>`;
  };
  const playhead = 140 + ((Math.floor(s.elapsed / 30) * 30) % 380);
  return `<linearGradient id="${key}sky" x2="0" y2="1"><stop stop-color="#6587b1"/><stop offset=".45" stop-color="#f8a08d"/><stop offset=".72" stop-color="#ffce88"/></linearGradient>
    ${rect(0, 0, 640, 260, "#15171c")}${rect(0, 0, 640, 180, `url(#${key}sky)`)}
    <circle cx="389" cy="78" r="28" fill="#fff2c6"/>
    ${[96, 125, 149, 171, 199].map(ridge).join("")}
    ${many(5, (i) => `<path d="M${236 + i * 17} ${49 + Math.round(11 * noise())}q4 -2 7 1q2 -5 7 -5" fill="none" stroke="#3a3644" stroke-width="1.5"/>`)}
    ${rect(12, 143, 124, 27, "#111823aa", 5)}
    <g font-family="jetbrains-mono,monospace">${text(21, 162, `00:00:0${Math.floor(playhead / 65)}:12`, 16)}</g>
    ${many(60, (i) => rect(20 + i * 10, 185, 1, i % 5 ? 4 : 9, "#8793a7"))}
    ${many(7, (i) => rect(19 + i * 86, 199, 83, 22, ["#458aaf", "#7863b7"][i % 3] ?? "#388699", 3))}
    ${many(148, (i) => {
      const h = 2 + Math.floor(noise() * 19);
      return rect(22 + i * 4, 239 - h / 2, 2, h, "#87cdcb");
    })}
    ${rect(playhead, 181, 3, 78, "#ffffff")}<path d="M${playhead - 6} 181h15l-7.5 10Z" fill="white"/>`;
}

export function preview(s: Station, key: string) {
  const drawing =
    s.id === "rosa"
      ? design(key, s)
      : s.id === "junin"
        ? code(s)
        : s.id === "mark"
          ? report(key)
          : s.id === "sony"
            ? video(key, s)
            : "";
  return `<svg class="monitor" aria-hidden="true" viewBox="0 0 640 260">${drawing}</svg>`;
}
