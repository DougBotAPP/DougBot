import { expect, test } from "bun:test";
import {
  BRANCO,
  CABECA,
  type KitFaceSpec,
  type KitFoneSpec,
  type KitPathBox,
  kitFaceSpec,
  opcoesDoBot,
  stillFaceSpec,
  TINTA,
} from "../src/brand/bot-kit";
import DougBot, { type DougBotAcessorio, type DougBotNome, type DougBotOpcoes } from "../src/brand/dougbot-avatar.js";
import * as kit from "../src/brand/dougbot-avatares.js";
import { FIGURAS_LIVRES, FORMAS_LIVRES, OLHOS_LIVRES } from "../src/brand/dougbot-time";

interface RawRosto {
  tipo?: string;
  corpo?: KitPathBox;
  tela?: KitPathBox;
  x?: number;
  y?: number;
  dx?: number;
  ek?: number;
  olho?: kit.OlhoDoKit | "doug";
  acessorio?: kit.AcessorioDoKit | null;
  fone?: KitFoneSpec | null;
  quadro?: { k: number; cx: number; cy: number };
}

/** Direct ground-truth spec from `dougbot-avatares.js` (`ficha`), guarding parity after `bot-kit` precomputes. */
function fichaFaceSpec(bot: DougBotOpcoes): KitFaceSpec {
  const f = kit.ficha(opcoesDoBot(bot, false));
  const r = f.rosto as RawRosto;
  const tipo = r.tipo === "cabeca" ? "cabeca" : "tela";
  const corpo = r.corpo ?? { d: "", caixa: [10, 10, 100, 100] as const };
  const foneRaw = r.fone ?? null;
  const fone = foneRaw ? { ...foneRaw, arco: foneRaw.arco.replace(/Z$/i, "") } : null;
  return {
    nome: f.nome,
    cor: f.cor,
    tipo,
    corpo,
    tela: tipo === "tela" ? (r.tela ?? null) : null,
    x: r.x ?? 60,
    y: r.y ?? 66,
    dx: r.dx ?? 14.5,
    ek: r.ek ?? 1,
    olho: r.olho ?? (tipo === "cabeca" ? "doug" : "pilula"),
    acessorio: r.acessorio ?? null,
    fone,
    quadro: r.quadro ?? { k: 0.8, cx: 60, cy: 60 },
  };
}

// An agent has one face: what stands still is the figure that moves (ui-polish).
test("a still face is the living face's figure, for every bot", () => {
  for (const bot of Object.keys(DougBot.TIME) as DougBotNome[]) {
    const live = fichaFaceSpec({ bot });
    expect(stillFaceSpec({ bot })).toEqual(live);
    expect(kitFaceSpec({ bot })).toEqual(live);
  }
  const acessorios: (DougBotAcessorio | undefined)[] = [undefined, "fone", "gravata", "chaves"];
  for (const forma of FORMAS_LIVRES)
    for (const olhos of [undefined, ...OLHOS_LIVRES])
      for (const acessorio of acessorios) {
        const bot = { forma, olhos, acessorio, cor: "#ec4899" };
        const live = fichaFaceSpec(bot);
        expect(stillFaceSpec(bot)).toEqual(live);
        expect(kitFaceSpec(bot)).toEqual(live);
      }
  for (const figura of FIGURAS_LIVRES)
    for (const olhos of [undefined, ...OLHOS_LIVRES])
      for (const acessorio of acessorios) {
        const bot = { forma: "squircle" as const, figura, olhos, acessorio, cor: "#2dd4bf" };
        const live = fichaFaceSpec(bot);
        expect(stillFaceSpec(bot)).toEqual(live);
        expect(kitFaceSpec(bot)).toEqual(live);
        // The figure itself, never the drawer's squircle under it.
        expect(kitFaceSpec(bot).corpo).not.toEqual(kitFaceSpec({ forma: "squircle" }).corpo);
      }
});

test("its ink, white, Doug's head and color mixing are the kit's own", () => {
  expect([TINTA, BRANCO, CABECA]).toEqual([kit.TINTA, kit.BRANCO, kit.CABECA]);
  for (const t of [0, 0.3, 0.62, 1])
    expect(DougBot.mix("#ec4899", "#ffffff", t)).toBe(kit.mix("#ec4899", "#ffffff", t));
});
