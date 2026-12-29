/**
 * Writes `src/brand/bot-figures.gen.ts`: each bot's face as the avatar kit draws it, so a still face is the living
 * one's figure without loading the kit. Run it after the kit changes: `bun packages/ui/scripts/bot-figures.ts`.
 */
import { opcoesDoBot } from "../src/brand/bot-kit";
import type { KitFaceSpec, KitFoneSpec, KitPathBox } from "../src/brand/bot-still";
import DougBot, {
  type DougBotAcessorio,
  type DougBotForma,
  type DougBotNome,
  type DougBotOpcoes,
} from "../src/brand/dougbot-avatar.js";
import {
  type AcessorioDoKit,
  FIGURAS,
  type FiguraLivre,
  ficha,
  type OlhoDoKit,
} from "../src/brand/dougbot-avatares.js";

interface RawRosto {
  tipo?: string;
  corpo?: KitPathBox;
  tela?: KitPathBox;
  x?: number;
  y?: number;
  dx?: number;
  ek?: number;
  olho?: OlhoDoKit | "doug";
  acessorio?: AcessorioDoKit | null;
  fone?: KitFoneSpec | null;
  quadro?: { k: number; cx: number; cy: number };
}

function specFromFicha(bot: DougBotOpcoes): KitFaceSpec {
  const f = ficha(opcoesDoBot(bot, false));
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

const FORMAS: DougBotForma[] = ["petala", "monitor", "quadrado", "torre", "moeda", "hexagono", "squircle"];
const ACESSORIOS: DougBotAcessorio[] = ["fone", "gravata", "chaves"];
const time = Object.fromEntries(Object.keys(DougBot.TIME).map((b) => [b, specFromFicha({ bot: b as DougBotNome })]));
const formas = Object.fromEntries(FORMAS.map((forma) => [forma, specFromFicha({ forma })]));
const aceita = Object.fromEntries(
  FORMAS.map((forma) => [forma, ACESSORIOS.filter((a) => specFromFicha({ forma, acessorio: a }).acessorio === a)]),
);
// Every free figure of the kit (the figures besides the team's six), so any `figura` an agent gets draws still.
const DO_TIME = new Set(["flor", "monitor-mesa", "megafone", "torre-xadrez", "saco", "chip"]);
const FIGURAS_LIVRES = FIGURAS.filter((f) => f.familia === "figura" && !DO_TIME.has(f.id)).map(
  (f) => f.id as FiguraLivre,
);
const figuras = Object.fromEntries(FIGURAS_LIVRES.map((figura) => [figura, specFromFicha({ figura })]));
const aceitaFigura = Object.fromEntries(
  FIGURAS_LIVRES.map((figura) => [
    figura,
    ACESSORIOS.filter((a) => specFromFicha({ figura, acessorio: a }).acessorio === a),
  ]),
);

// Deduplicate repeated corpo/tela path boxes, quadro frames, and accessory lists across team bots, forms, and figures.
const allSpecs = [...Object.values(time), ...Object.values(formas), ...Object.values(figuras)];
const pathCounts = new Map<string, number>();
const quadroCounts = new Map<string, number>();
const countKey = (map: Map<string, number>, val: unknown) => {
  const k = JSON.stringify(val);
  map.set(k, (map.get(k) ?? 0) + 1);
};
for (const s of allSpecs) {
  countKey(pathCounts, s.corpo);
  if (s.tela) countKey(pathCounts, s.tela);
  countKey(quadroCounts, s.quadro);
}

const sharedPaths = new Map<string, string>();
const pathDecls: string[] = [];
for (const [json, count] of pathCounts) {
  if (count >= 2) {
    const id = `P${pathDecls.length}`;
    sharedPaths.set(json, id);
    pathDecls.push(`const ${id}: KitPathBox = ${json};`);
  }
}

const sharedQuadros = new Map<string, string>();
const quadroDecls: string[] = [];
for (const [json, count] of quadroCounts) {
  if (count >= 2) {
    const id = `Q${quadroDecls.length}`;
    sharedQuadros.set(json, id);
    quadroDecls.push(`const ${id} = ${json};`);
  }
}

const accCounts = new Map<string, number>();
for (const list of [...Object.values(aceita), ...Object.values(aceitaFigura)]) countKey(accCounts, list);
const sharedAcc = new Map<string, string>();
const accDecls: string[] = [];
for (const [json, count] of accCounts) {
  if (count >= 2) {
    const id = `A${accDecls.length}`;
    sharedAcc.set(json, id);
    accDecls.push(`const ${id}: readonly DougBotAcessorio[] = ${json};`);
  }
}

const refPath = (box: KitPathBox) => sharedPaths.get(JSON.stringify(box)) ?? JSON.stringify(box);
const refQuadro = (q: KitFaceSpec["quadro"]) => sharedQuadros.get(JSON.stringify(q)) ?? JSON.stringify(q);
const refAcc = (list: readonly DougBotAcessorio[]) => sharedAcc.get(JSON.stringify(list)) ?? JSON.stringify(list);

const emitSpec = (s: KitFaceSpec): string => {
  if (s.tipo === "tela" && s.tela) {
    const args = [
      JSON.stringify(s.nome),
      JSON.stringify(s.cor),
      refPath(s.corpo),
      refPath(s.tela),
      String(s.x),
      String(s.y),
      String(s.dx),
      String(s.ek),
      JSON.stringify(s.olho),
      refQuadro(s.quadro),
    ];
    if (s.fone !== null) {
      args.push(JSON.stringify(s.acessorio), JSON.stringify(s.fone));
    } else if (s.acessorio !== null) {
      args.push(JSON.stringify(s.acessorio));
    }
    return `t(${args.join(",")})`;
  }
  return `{nome:${JSON.stringify(s.nome)},cor:${JSON.stringify(s.cor)},tipo:${JSON.stringify(s.tipo)},corpo:${refPath(s.corpo)},tela:${s.tela ? refPath(s.tela) : "null"},x:${s.x},y:${s.y},dx:${s.dx},ek:${s.ek},olho:${JSON.stringify(s.olho)},acessorio:${JSON.stringify(s.acessorio)},fone:${JSON.stringify(s.fone)},quadro:${refQuadro(s.quadro)}}`;
};

const emitRecord = <T>(obj: Record<string, T>, fmt: (v: T) => string) =>
  `{${Object.entries(obj)
    .map(([k, v]) => `${JSON.stringify(k)}:${fmt(v)}`)
    .join(",")}}`;

const out = `// Generated by scripts/bot-figures.ts from the avatar kit (dougbot-avatares.js). Do not edit.
import type { KitFaceSpec, KitFoneSpec, KitPathBox } from "./bot-still";
import type { DougBotAcessorio, DougBotForma, DougBotNome } from "./dougbot-avatar.js";
import type { AcessorioDoKit, FiguraLivre, OlhoDoKit } from "./dougbot-avatares.js";

${pathDecls.join("\n")}
${quadroDecls.join("\n")}
${accDecls.join("\n")}

const t = (
  nome: string,
  cor: string,
  corpo: KitPathBox,
  tela: KitPathBox,
  x: number,
  y: number,
  dx: number,
  ek: number,
  olho: OlhoDoKit,
  quadro: KitFaceSpec["quadro"],
  acessorio: AcessorioDoKit | null = null,
  fone: KitFoneSpec | null = null,
): KitFaceSpec => ({ nome, cor, tipo: "tela", corpo, tela, x, y, dx, ek, olho, acessorio, fone, quadro });

export const ROSTOS_DO_TIME: Record<DougBotNome, KitFaceSpec> = ${emitRecord(time, emitSpec)};

export const ROSTOS_DAS_FORMAS: Record<DougBotForma, KitFaceSpec> = ${emitRecord(formas, emitSpec)};

export const ACESSORIOS_DA_FORMA: Record<DougBotForma, readonly DougBotAcessorio[]> = ${emitRecord(aceita, refAcc)};

/** The kit's free figures (\`DougBotOpcoes.figura\`). */
export const ROSTOS_DAS_FIGURAS: Record<FiguraLivre, KitFaceSpec> = ${emitRecord(figuras, emitSpec)};

export const ACESSORIOS_DA_FIGURA: Record<FiguraLivre, readonly DougBotAcessorio[]> = ${emitRecord(aceitaFigura, refAcc)};
`;
await Bun.write(new URL("../src/brand/bot-figures.gen.ts", import.meta.url), out);
