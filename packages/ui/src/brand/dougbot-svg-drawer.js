// The DougBot identity's SVG drawer (v0.13), split into its own module so the static-face bundle (`faces`)
// stays free of the string-based SVG drawer unless explicitly imported (e.g. product mark or app icon export).

const VERDE = "#9CFA05";
const TINTA = "#0A0A0A";
const BRANCO = "#F4F6F2";

function rgb(h) {
  let s = String(h).replace("#", "");
  if (s.length === 3) s = s.replace(/(.)/g, "$1$1");
  const v = Number.parseInt(s, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function hex(c) {
  return `#${c
    .map((val) => {
      const clamped = Math.max(0, Math.min(255, Math.round(val)));
      return (clamped < 16 ? "0" : "") + clamped.toString(16);
    })
    .join("")}`;
}

function mix(a, b, t) {
  const x = rgb(a);
  const y = rgb(b);
  return hex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

function n(v) {
  return Math.round(v * 100) / 100;
}

function circ(x, y, r) {
  return `M${n(x - r)} ${n(y)}A${r} ${r} 0 1 0 ${n(x + r)} ${n(y)}A${r} ${r} 0 1 0 ${n(x - r)} ${n(y)}Z`;
}

function caixa(x, y, w, h, r) {
  return `M${n(x + r)} ${n(y)}H${n(x + w - r)}A${r} ${r} 0 0 1 ${n(x + w)} ${n(y + r)}V${n(y + h - r)}A${r} ${r} 0 0 1 ${n(x + w - r)} ${n(y + h)}H${n(x + r)}A${r} ${r} 0 0 1 ${n(x)} ${n(y + h - r)}V${n(y + r)}A${r} ${r} 0 0 1 ${n(x + r)} ${n(y)}Z`;
}

function poli(pts, t) {
  let s = "";
  const L = pts.length;
  for (let i = 0; i < L; i++) {
    const v = pts[i];
    const a = pts[(i + L - 1) % L];
    const b = pts[(i + 1) % L];
    s += `${i ? "L" : "M"}${n(v[0] + (a[0] - v[0]) * t)} ${n(v[1] + (a[1] - v[1]) * t)}Q${n(v[0])} ${n(v[1])} ${n(v[0] + (b[0] - v[0]) * t)} ${n(v[1] + (b[1] - v[1]) * t)}`;
  }
  return `${s}Z`;
}

const CORPOS = {
  petala: "M46 20H96Q108 20 108 32V78C108 98 96 112 76 112H44C24 112 12 98 12 78V54C12 34 26 20 46 20Z",
  monitor: caixa(8, 32, 104, 80, 27),
  quadrado: "M30 20H90A18 18 0 0 1 108 38V94A18 18 0 0 1 90 112H30A18 18 0 0 1 12 94V38A18 18 0 0 1 30 20Z",
  torre:
    "M12 30Q12 14 28 14H33Q38 14 38 19V23Q38 28 43 28Q48 28 48 23V19Q48 14 53 14H67Q72 14 72 19V23Q72 28 77 28Q82 28 82 23V19Q82 14 87 14H92Q108 14 108 30V82C108 101 97 112 78 112H42C23 112 12 101 12 82Z",
  moeda: "M60 20A46 46 0 0 1 60 112A46 46 0 0 1 60 20Z",
  hexagono: poli(
    [
      [60, 12],
      [105, 38],
      [105, 90],
      [60, 116],
      [15, 90],
      [15, 38],
    ],
    0.27,
  ),
  squircle: "M42 20H78C97 20 108 31 108 50V82C108 101 97 112 78 112H42C23 112 12 101 12 82V50C12 31 23 20 42 20Z",
};

const VISORES = {
  petala: "M48 31H89Q97 31 97 39V77C97 91 88 101 73 101H47C32 101 23 91 23 77V56C23 41 33 31 48 31Z",
  monitor: caixa(18, 42, 84, 60, 19),
  quadrado: caixa(23, 30, 74, 54, 13),
  torre: caixa(23, 39, 74, 62, 18),
  moeda: circ(60, 66, 35),
  hexagono: poli(
    [
      [60, 25],
      [93.8, 44.5],
      [93.8, 83.5],
      [60, 103],
      [26.2, 83.5],
      [26.2, 44.5],
    ],
    0.27,
  ),
  squircle: "M45 31H75C90 31 97 39 97 53V79C97 93 90 101 75 101H45C30 101 23 93 23 79V53C23 39 30 31 45 31Z",
};

const ALTURA = { petala: 66, monitor: 72, quadrado: 57, torre: 70, moeda: 66, hexagono: 64, squircle: 66 };
const QUADRO = "M38 10H82C101 10 110 19 110 38V82C110 101 101 110 82 110H38C19 110 10 101 10 82V38C10 19 19 10 38 10Z";
const CABECA =
  "M24 74C24 92 34 102 52 102H68C86 102 96 92 96 74V52C96 34 86 21.5 70 21C59 20.6 50.5 24.2 45.6 30.2C43.2 33.2 44.6 37.6 48.6 37.8C51.2 37.9 52.9 36.7 54.5 36.3C56.1 35.9 56.9 36.9 56.4 38.4C55 42 50.4 44.1 43.6 44.9C31.8 46.6 24 54.5 24 66Z";
const SOLTA = "translate(-10.8 -12.57) scale(1.18)";

const TIME = {
  doug: { nome: "DOUG", papel: "Chefe do time", cor: VERDE, forma: "cabeca" },
  rosa: { nome: "ROSA", papel: "Design", cor: "#EC4899", forma: "petala", olhos: "pilula", y: 66 },
  sony: { nome: "SONY", papel: "Vídeo", cor: "#22D3EE", forma: "monitor", olhos: "largo", acessorio: "fone", y: 72 },
  mark: {
    nome: "MARK",
    papel: "Marketing",
    cor: "#FB923C",
    forma: "quadrado",
    olhos: "pilula",
    acessorio: "gravata",
    y: 57,
  },
  chess: { nome: "CHESS", papel: "Estratégia", cor: "#A78BFA", forma: "torre", olhos: "meia", y: 70 },
  kiara: { nome: "KIARA", papel: "Financeiro", cor: "#FACC15", forma: "moeda", olhos: "ponto", y: 66 },
  junin: {
    nome: "JUNIN",
    papel: "Código",
    cor: "#60A5FA",
    forma: "hexagono",
    olhos: "ponto",
    acessorio: "chaves",
    y: 64,
    dx: 10.5,
  },
};
const ORDEM = ["doug", "rosa", "sony", "mark", "chess", "kiara", "junin"];

function drawer(icon) {
  let conta = 0;

  function ficha(o) {
    const p = {};
    const base = TIME[o.bot] || {};
    for (const k in base) p[k] = base[k];
    for (const k in o) if (o[k] !== undefined) p[k] = o[k];
    return p;
  }

  function vidro(d, cor, pid, G, ap, op) {
    const opts = op || {};
    const leve = opts.leve;
    const aro = opts.aro;
    const luz = mix(cor, "#ffffff", 0.6);
    const forca = (ap ? 0.14 : 0.72) * (opts.luz === undefined ? 1 : opts.luz);
    return (
      `<defs><linearGradient id="${pid}a" gradientUnits="userSpaceOnUse" x1="30" y1="8" x2="92" y2="116"><stop offset="0" stop-color="${mix(cor, "#ffffff", ap ? 0.05 : 0.3)}"/><stop offset=".4" stop-color="${cor}"/><stop offset="1" stop-color="${mix(cor, "#000000", leve ? 0.2 : ap ? 0.3 : 0.4)}"/></linearGradient>` +
      `<linearGradient id="${pid}k" gradientUnits="userSpaceOnUse" x1="28" y1="22" x2="98" y2="112"><stop offset="0" stop-color="${luz}" stop-opacity="0"/><stop offset=".52" stop-color="${luz}" stop-opacity="0"/><stop offset="1" stop-color="${luz}" stop-opacity="${n(forca)}"/></linearGradient>` +
      `<clipPath id="${pid}d"><path d="${d}"/></clipPath></defs>` +
      `<path d="${d}" fill="url(#${pid}a)"/>` +
      `<g clip-path="url(#${pid}d)"><path d="${d}" fill="url(#${G}b)"/>` +
      `<path d="${d}" fill="none" stroke="url(#${pid}k)" stroke-width="13" filter="url(#${G}f)"/>` +
      `<path d="${d}" fill="none" stroke="url(#${aro || `${G}c`})" stroke-width="3.4"/></g>`
    );
  }

  function visor(d, cor, pid, G, ap, casca) {
    const gelo = ap ? "#ffffff" : mix(cor, "#ffffff", 0.84);
    return (
      `<defs><linearGradient id="${pid}a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${gelo}" stop-opacity="${ap ? 0.07 : 0.56}"/><stop offset="1" stop-color="${gelo}" stop-opacity="${ap ? 0.03 : 0.2}"/></linearGradient>` +
      `<linearGradient id="${pid}c" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="${ap ? 0.3 : 0.95}"/><stop offset=".35" stop-color="#fff" stop-opacity=".16"/><stop offset=".7" stop-color="#fff" stop-opacity=".05"/><stop offset="1" stop-color="#fff" stop-opacity="${ap ? 0.12 : 0.5}"/></linearGradient>` +
      `<clipPath id="${pid}d"><path d="${d}"/></clipPath></defs>` +
      `<path d="${d}" transform="translate(0 2.8)" fill="${mix(cor, "#000000", 0.74)}" opacity="${ap ? 0.3 : 0.44}" filter="url(#${G}f)"/>` +
      `<path d="${d}" fill="url(#${casca})"/><path d="${d}" fill="url(#${pid}a)"/>` +
      `<g clip-path="url(#${pid}d)"><path d="${d}" fill="none" stroke="url(#${pid}c)" stroke-width="2.8"/></g>`
    );
  }

  function traco(d, tinta, w) {
    return `<path d="${d}" stroke="${tinta}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
  }

  function olho(x, y, estilo, estado, tinta, scale) {
    const e = scale || 1;
    let yy = y;
    if (icon && estado === "trabalhando")
      return traco(`M${n(x - 6 * e)} ${n(yy + 1)}H${n(x + 6 * e)}`, tinta, n(4.4 * e));
    if (estado === "trabalhando")
      return `<g class="db-varre"><rect x="${n(x - 4 * e)}" y="${n(yy - 5 * e)}" width="${n(8 * e)}" height="${n(10 * e)}" rx="${n(4 * e)}" fill="${tinta}"/></g>`;
    if (estado === "terminou")
      return traco(
        `M${n(x - 6 * e)} ${n(yy + 3 * e)}Q${n(x)} ${n(yy - 7 * e)} ${n(x + 6 * e)} ${n(yy + 3 * e)}`,
        tinta,
        n(4.4 * e),
      );
    if (estado === "dormindo")
      return traco(
        `M${n(x - 6 * e)} ${n(yy - 1)}Q${n(x)} ${n(yy + 6 * e)} ${n(x + 6 * e)} ${n(yy - 1)}`,
        tinta,
        n(4 * e),
      );
    if (estado === "pedindo") yy -= 3 * e;
    if (estilo === "ponto") return `<circle cx="${n(x)}" cy="${n(yy)}" r="${n(5 * e)}" fill="${tinta}"/>`;
    if (estilo === "largo")
      return `<rect x="${n(x - 7)}" y="${n(yy - 4)}" width="14" height="8" rx="4" fill="${tinta}"/>`;
    if (estilo === "meia")
      return `<path d="M${n(x - 6.5)} ${n(yy - 3)}H${n(x + 6.5)}V${n(yy)}A6.5 6.5 0 0 1 ${n(x - 6.5)} ${n(yy)}Z" fill="${tinta}" stroke="${tinta}" stroke-width="1.6" stroke-linejoin="round"/>`;
    return `<rect x="${n(x - 4 * e)}" y="${n(yy - 7 * e)}" width="${n(8 * e)}" height="${n(14 * e)}" rx="${n(4 * e)}" fill="${tinta}"/>`;
  }

  function boca(x, y, estado, tinta) {
    if (estado === "dormindo") return "";
    if (estado === "trabalhando") return traco(`M${n(x - 4.5)} ${n(y + 2.5)}H${n(x + 4.5)}`, tinta, 3.4);
    if (estado === "pedindo") return `<circle cx="${n(x)}" cy="${n(y + 3)}" r="3.2" fill="${tinta}"/>`;
    if (estado === "terminou")
      return `<path d="M${n(x - 8)} ${n(y)}H${n(x + 8)}A8 8 0 0 1 ${n(x - 8)} ${n(y)}Z" fill="${tinta}" stroke="${tinta}" stroke-width="2" stroke-linejoin="round"/>`;
    return traco(`M${n(x - 6.5)} ${n(y)}Q${n(x)} ${n(y + 6)} ${n(x + 6.5)} ${n(y)}`, tinta, 3.4);
  }

  const ACESSORIOS = {
    fone(c) {
      return {
        atras: traco("M8 62V54C8 28 30 9 60 9C90 9 112 28 112 54V62", c.branco, 5.4),
        frente:
          vidro(caixa(0.5, 54, 15, 34, 7.5), c.branco, `${c.id}q`, c.id, c.ap, { leve: true }) +
          vidro(caixa(104.5, 54, 15, 34, 7.5), c.branco, `${c.id}r`, c.id, c.ap, { leve: true }),
      };
    },
    gravata(c) {
      return {
        frente:
          `<g clip-path="url(#${c.id}kd)"><path d="M37 86.5H83L60 114Z" fill="${c.branco}"/>` +
          `<path d="M37 86.5L60 114L83 86.5" fill="none" stroke="${mix(c.cor, "#000000", 0.55)}" stroke-opacity=".55" stroke-width="2"/></g>` +
          `<path d="M55.8 88H64.2L62.5 94.4L65.6 104.6L60 110.4L54.4 104.6L57.5 94.4Z" fill="${c.tinta}" stroke="${c.tinta}" stroke-width="1.4" stroke-linejoin="round"/>`,
      };
    },
    chaves(c) {
      return {
        frente: traco(
          `M38.5 ${n(c.cy - 5.6)}L34 ${n(c.cy)}L38.5 ${n(c.cy + 5.6)}M81.5 ${n(c.cy - 5.6)}L86 ${n(c.cy)}L81.5 ${n(c.cy + 5.6)}`,
          c.tinta,
          3.2,
        ),
      };
    },
  };

  function olhosDoDoug(rosto, cor) {
    const y = 69.6;
    function pilula(x, yy, w, h, giro) {
      return `<rect x="${n(x - w / 2)}" y="${n(yy - h / 2)}" width="${w}" height="${h}" rx="${n(Math.min(w, h) / 2)}" fill="${cor}"${giro ? ` transform="rotate(${giro} ${x} ${n(yy)})"` : ""}/>`;
    }
    function sorri(x) {
      return traco(`M${n(x - 7.4)} ${n(y + 4.4)}Q${x} ${n(y - 10.8)} ${n(x + 7.4)} ${n(y + 4.4)}`, cor, 5.8);
    }
    function palpebra(x, lado, dentro, fora) {
      const w = 5.9;
      const fundo = y + 5.6;
      return `<path d="M${n(x - w)} ${n(y + fora)}L${n(x + w)} ${n(y + dentro)}V${n(fundo)}A${w} ${w} 0 0 1 ${n(x - w)} ${n(fundo)}Z" fill="${cor}" stroke="${cor}" stroke-width="1.6" stroke-linejoin="round"${lado < 0 ? ` transform="translate(${n(2 * x)} 0) scale(-1 1)"` : ""}/>`;
    }
    function aperta(x, lado) {
      return traco(
        `M${n(x - 4.6 * lado)} ${n(y - 7)}L${n(x + 4.6 * lado)} ${n(y)}L${n(x - 4.6 * lado)} ${n(y + 7)}`,
        cor,
        5.2,
      );
    }
    if (rosto === "sem-olhos") return "";
    return [46.6, 73.2]
      .map((x, i) => {
        const lado = i ? -1 : 1;
        if (rosto === "terminou" || rosto === "feliz") return sorri(x);
        if (rosto === "dormindo") return pilula(x, y + 1.3, 18, 6.8);
        if (rosto === "pedindo" || rosto === "pra-cima") return pilula(x, y - 4.4, 11, 20.8);
        if (rosto === "trabalhando" && !icon) return `<g class="db-varre">${pilula(x, y + 1.2, 11, 14.6)}</g>`;
        if (rosto === "trabalhando" || rosto === "de-lado") return pilula(x + 4.4, y + 1.2, 11, 14.6);
        if (rosto === "piscando") return i ? sorri(x) : pilula(x, y, 11, 20.8, -5);
        if (rosto === "rindo") return aperta(x, lado);
        if (rosto === "surpreso") return `<ellipse cx="${x}" cy="${n(y - 1)}" rx="8.4" ry="10.6" fill="${cor}"/>`;
        if (rosto === "desconfiado") return palpebra(x, lado, -0.6, -0.6);
        if (rosto === "triste") return palpebra(x, lado, -9.4, -1.2);
        if (rosto === "bravo") return palpebra(x, lado, -1.6, -10.4);
        return pilula(x, y, 11, 20.8, -5);
      })
      .join("");
  }

  function cabecaPreta(id, ap, estado, cor, olhos) {
    function u(x) {
      return `url(#${id}${x})`;
    }
    function grad(x, x1, y1, x2, y2, paradas) {
      return `<linearGradient id="${id}${x}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${paradas
        .map(
          (q) => `<stop offset="${q[0]}" stop-color="${q[1]}"${q[2] === undefined ? "" : ` stop-opacity="${q[2]}"`}/>`,
        )
        .join("")}</linearGradient>`;
    }
    function fio(x, w, f) {
      return `<path d="${CABECA}" fill="none" stroke="${u(x)}" stroke-width="${w}" filter="${u(f)}"/>`;
    }
    let s =
      `<defs>${grad(
        "hp",
        0,
        21,
        0,
        102,
        ap
          ? [
              [0, "#121315"],
              [1, "#08080A"],
            ]
          : [
              [0, "#0D0D0F"],
              [0.55, "#09090A"],
              [0.82, mix(mix(cor, "#000000", 0.8), "#09090A", 0.4)],
              [1, mix(cor, "#000000", 0.64)],
            ],
      )}` + `<clipPath id="${id}hc"><path d="${CABECA}"/></clipPath>`;
    if (!ap)
      s +=
        `<filter id="${id}h0" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation=".55"/></filter>` +
        `<filter id="${id}h1" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="1.3"/></filter>` +
        `<radialGradient id="${id}hb" gradientUnits="userSpaceOnUse" cx="58" cy="27" r="34"><stop offset="0" stop-color="#fff" stop-opacity=".2"/><stop offset=".5" stop-color="#fff" stop-opacity=".06"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
        grad("ht", 0, 20, 0, 40, [
          [0, "#ffffff", 0.34],
          [1, "#ffffff", 0],
        ]) +
        grad("hr", 0, 88, 0, 103, [
          [0, cor, 0],
          [1, mix(cor, "#ffffff", 0.35), 0.6],
        ]) +
        grad("hv", 70, 0, 97, 0, [
          [0, cor, 0],
          [1, mix(cor, "#ffffff", 0.25), 0.36],
        ]);
    s += `</defs><path d="${CABECA}" fill="${u("hp")}"/>`;
    if (!ap)
      s += `<g clip-path="${u("hc")}"><rect x="10" y="10" width="100" height="70" fill="${u("hb")}"/>${fio("ht", 1.2, "h0")}${fio("hr", 3, "h0")}${fio("hv", 2.6, "h1")}</g>`;
    return s + olhosDoDoug(estado, olhos);
  }

  function lugar(perto) {
    const k = perto ? 0.96 : 0.806;
    return `translate(${n(60 - 60 * k)} ${n((perto ? 60.4 : 58.6) - 61.5 * k)}) scale(${k})`;
  }

  function naPeca(id, ap, estado, perto, cor, olhos) {
    function u(x) {
      return `url(#${id}${x})`;
    }
    const sombra = mix(cor, "#000000", 0.72);
    return (
      `<g clip-path="${u("kd")}"><g transform="${lugar(perto)}">` +
      (perto || ap
        ? ""
        : `<path d="${CABECA}" transform="translate(0 6)" fill="${sombra}" opacity=".17" filter="${u("f")}"/><ellipse cx="60" cy="108" rx="28" ry="3.6" fill="${sombra}" opacity=".5" filter="${u("f")}"/>`) +
      `${cabecaPreta(id, ap, estado, cor, olhos)}</g></g>` +
      `<g clip-path="${u("kd")}"><path d="${QUADRO}" fill="none" stroke="${u("c")}" stroke-width="3.4"/></g>`
    );
  }

  function avatar(opts) {
    const o = opts || {};
    const p = ficha(o);
    const id = o.id || `db${++conta}`;
    const estado = p.estado || "ok";
    const rosto = p.olhar || estado;
    const ap = estado === "dormindo";
    const corBase = p.cor || VERDE;
    const cor = !ap ? corBase : icon ? mix(corBase, "#1A1A1A", 0.84) : mix(corBase, "#2E3136", 0.42);
    const tinta = !ap ? TINTA : icon ? mix(corBase, "#1A1A1A", 0.42) : mix(TINTA, "#2E3136", 0.2);
    const olhos = !ap ? "#fff" : icon ? tinta : cor;
    const nome = p.titulo || p.nome || "Bot";
    const eDoug = p.forma === "cabeca";
    const solto = eDoug && p.peca === false;
    const d = eDoug ? QUADRO : CORPOS[p.forma] || CORPOS.squircle;
    const cy = p.y || ALTURA[p.forma] || 66;
    const dx = p.dx || (p.acessorio === "chaves" ? 10.5 : 14.5);
    const dv = VISORES[p.forma] || VISORES.squircle;
    const c = { cor, id, ap, cy, tinta, branco: !ap ? BRANCO : icon ? "#5F6367" : "#9CA0A6" };
    const ac = !eDoug && p.acessorio && ACESSORIOS[p.acessorio] ? ACESSORIOS[p.acessorio](c) : {};
    const perto = p.perto === undefined ? +o.tamanho > 0 && +o.tamanho < 60 : !!p.perto;

    const abre = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" overflow="visible"${o.tamanho ? ` width="${o.tamanho}" height="${o.tamanho}"` : ""} role="img" aria-label="${nome}"><title>${nome}</title>`;
    const chama =
      estado === "pedindo"
        ? `<circle cx="103" cy="17" r="11" fill="${TINTA}"/><circle cx="103" cy="17" r="7.4" fill="#fff"/>`
        : "";
    if (eDoug && !solto && p.material === "chapado") {
      return `${abre}<path d="${QUADRO}" fill="${cor}"/><g transform="${lugar(perto)}"><path d="${CABECA}" fill="${TINTA}"/>${olhosDoDoug(rosto, olhos)}</g>${chama}</svg>`;
    }

    let s =
      `${abre}<defs>` +
      `<filter id="${id}f" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.4"/></filter>` +
      `<filter id="${id}g" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="9"/></filter>` +
      `<radialGradient id="${id}b" gradientUnits="userSpaceOnUse" cx="38" cy="22" r="62"><stop offset="0" stop-color="#fff" stop-opacity="${ap ? 0.06 : 0.32}"/><stop offset=".5" stop-color="#fff" stop-opacity=".06"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
      `<linearGradient id="${id}c" gradientUnits="userSpaceOnUse" x1="18" y1="10" x2="102" y2="112"><stop offset="0" stop-color="#fff" stop-opacity="${ap ? 0.3 : 0.98}"/><stop offset=".28" stop-color="#fff" stop-opacity=".2"/><stop offset=".62" stop-color="#fff" stop-opacity=".04"/><stop offset="1" stop-color="#fff" stop-opacity="${ap ? 0.14 : 0.6}"/></linearGradient>` +
      `</defs>`;

    if (p.brilho !== false && !ap && p.material !== "chapado")
      s += `<path d="${solto ? CABECA : d}" transform="translate(6 15) scale(.9)${solto ? ` ${SOLTA}` : ""}" fill="${cor}" opacity=".36" filter="url(#${id}g)"/>`;

    if (solto) {
      s += `<g transform="${SOLTA}">${
        p.material === "preto"
          ? cabecaPreta(id, ap, rosto, corBase, olhos)
          : p.material === "chapado"
            ? `<defs><mask id="${id}hm" maskUnits="userSpaceOnUse" x="0" y="0" width="120" height="120"><path d="${CABECA}" fill="#fff"/>${olhosDoDoug(rosto, "#000")}</mask></defs><rect width="120" height="120" fill="${corBase}" mask="url(#${id}hm)"/>`
            : vidro(CABECA, cor, `${id}k`, id, ap) + olhosDoDoug(rosto, tinta)
      }</g>`;
    } else if (eDoug) {
      s += vidro(d, cor, `${id}k`, id, ap) + naPeca(id, ap, rosto, perto, corBase, olhos);
    } else {
      s +=
        (ac.atras || "") +
        vidro(d, cor, `${id}k`, id, ap) +
        (ac.meio || "") +
        visor(dv, cor, `${id}v`, id, ap, `${id}ka`);
      const ey = p.sorriso ? cy - 5 : cy;
      s += olho(60 - dx, ey, p.olhos, estado, tinta) + olho(60 + dx, ey, p.olhos, estado, tinta);
      if (p.sorriso) s += boca(60, cy + 7, estado, tinta);
      s += ac.frente || "";
    }

    return `${s}${chama}</svg>`;
  }

  function montar(onde) {
    const nos = (onde || document).querySelectorAll("[data-dougbot]");
    for (const el of nos) {
      const dt = el.dataset;
      const o = { bot: dt.dougbot || undefined };
      for (const k of ["estado", "forma", "olhos", "acessorio", "cor"]) {
        if (dt[k]) o[k] = dt[k];
      }
      if (dt.sorriso) o.sorriso = dt.sorriso !== "nao";
      if (dt.brilho) o.brilho = dt.brilho !== "nao";
      if (dt.y) o.y = +dt.y;
      if (dt.perto) o.perto = dt.perto !== "nao";
      else if (ficha(o).forma === "cabeca" && el.clientWidth && el.clientWidth < 60) o.perto = true;
      el.innerHTML = avatar(o);
      el.style.setProperty("--c", ficha(o).cor || VERDE);
    }
  }

  return {
    avatar,
    montar,
    ficha,
    mix,
    TIME,
    ORDEM,
    CORPOS,
    VISORES,
    QUADRO,
    CABECA,
    ACESSORIOS,
    versao: "0.13",
  };
}

export function createIconDrawer() {
  return drawer(true);
}

export default /* @__PURE__ */ drawer(false);
