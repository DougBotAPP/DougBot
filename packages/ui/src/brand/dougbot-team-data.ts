/**
 * Lightweight leaf holding the DougBot team metadata, color mixer, and shell paths shared by
 * `dougbot-time.ts`, `bot-still.ts`, `doug-outline.ts`, and `Avatar.tsx` without pulling the full
 * SVG drawer (`dougbot-avatar.js`) into the `faces` bundle.
 * Parity with `DougBot` is verified by `packages/ui/test/dougbot-time.test.ts`.
 */
import type { DougBotFicha, DougBotForma, DougBotNome } from "./dougbot-avatar.js";

function rgb(h: string): [number, number, number] {
  let s = String(h).replace("#", "");
  if (s.length === 3) s = s.replace(/(.)/g, "$1$1");
  const v = Number.parseInt(s, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function hex(c: [number, number, number]): string {
  return `#${c
    .map((v) => {
      const clamped = Math.max(0, Math.min(255, Math.round(v)));
      return (clamped < 16 ? "0" : "") + clamped.toString(16);
    })
    .join("")}`;
}

/** Linear RGB hex interpolation, matching `DougBot.mix`. */
export function mixHex(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return hex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

export const BOT_TEAM: Record<DougBotNome, DougBotFicha> = {
  doug: { nome: "DOUG", papel: "Chefe do time", cor: "#9CFA05", forma: "cabeca" },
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

export const DOUG_QUADRO =
  "M38 10H82C101 10 110 19 110 38V82C110 101 101 110 82 110H38C19 110 10 101 10 82V38C10 19 19 10 38 10Z";

export const DOUG_CABECA =
  "M24 74C24 92 34 102 52 102H68C86 102 96 92 96 74V52C96 34 86 21.5 70 21C59 20.6 50.5 24.2 45.6 30.2C43.2 33.2 44.6 37.6 48.6 37.8C51.2 37.9 52.9 36.7 54.5 36.3C56.1 35.9 56.9 36.9 56.4 38.4C55 42 50.4 44.1 43.6 44.9C31.8 46.6 24 54.5 24 66Z";

export const BOT_CORPOS: Record<DougBotForma, string> = {
  petala: "M46 20H96Q108 20 108 32V78C108 98 96 112 76 112H44C24 112 12 98 12 78V54C12 34 26 20 46 20Z",
  monitor: "M35 32H85A27 27 0 0 1 112 59V85A27 27 0 0 1 85 112H35A27 27 0 0 1 8 85V59A27 27 0 0 1 35 32Z",
  quadrado: "M30 20H90A18 18 0 0 1 108 38V94A18 18 0 0 1 90 112H30A18 18 0 0 1 12 94V38A18 18 0 0 1 30 20Z",
  torre:
    "M12 30Q12 14 28 14H33Q38 14 38 19V23Q38 28 43 28Q48 28 48 23V19Q48 14 53 14H67Q72 14 72 19V23Q72 28 77 28Q82 28 82 23V19Q82 14 87 14H92Q108 14 108 30V82C108 101 97 112 78 112H42C23 112 12 101 12 82Z",
  moeda: "M60 20A46 46 0 0 1 60 112A46 46 0 0 1 60 20Z",
  hexagono:
    "M47.85 19.02Q60 12 72.15 19.02L92.85 30.98Q105 38 105 52.04L105 75.96Q105 90 92.85 97.02L72.15 108.98Q60 116 47.85 108.98L27.15 97.02Q15 90 15 75.96L15 52.04Q15 38 27.15 30.98Z",
  squircle: "M42 20H78C97 20 108 31 108 50V82C108 101 97 112 78 112H42C23 112 12 101 12 82V50C12 31 23 20 42 20Z",
};
