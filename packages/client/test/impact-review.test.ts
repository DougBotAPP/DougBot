import { describe, expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import { compileBlock, parseBlockSpec, viewBlock } from "@dougbot/ui/blocks/spec";
import i18next, { type TFunction } from "i18next";
import {
  type DominoView,
  dominoConfirm,
  dominoSay,
  type RestoreView,
  restoreSay,
  type XrayView,
  xraySay,
} from "../src/lib/impact-review";

function tOf(lng: string): TFunction {
  const instance = i18next.createInstance();
  void instance.init({ lng, fallbackLng: "en", resources, initAsync: false, interpolation: { escapeValue: false } });
  return instance.t;
}
const pt = tOf("pt-BR");
const en = tOf("en");

const POSTER = "0190a1b2-0000-7000-8000-000000000001";
const MAIL = "0190a1b2-0000-7000-8000-000000000002";
const INVITE = "0190a1b2-0000-7000-8000-000000000003";

function view<T>(part: Record<string, unknown>, state: Record<string, unknown> = {}): T {
  return viewBlock(compileBlock(parseBlockSpec({ parts: [part] })), state, { locale: "pt-BR", thousand: "mil" })
    .parts[0] as T;
}

const domino = {
  type: "impact_review",
  name: "ajustes",
  subject: "Oficina de coado",
  from: "14h",
  to: "16h",
  items: [
    { id: "cartaz", title: "Cartaz da Rosa", ref: { file: POSTER } },
    { id: "email", title: "E-mail agendado", ref: { schedule: MAIL }, status: "scheduled" },
    { id: "convite", title: "Convite já enviado", ref: { sent: INVITE }, status: "sent" },
  ],
  kept: [{ id: "loja", title: "Abertura da loja", why: "Outro evento às 14h" }],
};

describe("domino effect", () => {
  test("names each picked use by id, asks only a correction for what went out, keeps the other event", () => {
    const said = dominoSay(pt, view<DominoView>(domino));
    expect(said).toBe(
      [
        'Prepare estes ajustes de "Oficina de coado" (14h → 16h) e não envie nada:',
        `- Cartaz da Rosa (arquivo ${POSTER}): 14h → 16h`,
        `- E-mail agendado (agendamento ${MAIL}): 14h → 16h`,
        `- Convite já enviado (envio ${INVITE}): já foi enviado. Só prepare uma correção para eu aprovar.`,
        "Mantenha como está (outro evento): Abertura da loja.",
      ].join("\n"),
    );
  });

  test("what the person left out is named as untouched, and nothing picked sends nothing", () => {
    const said = dominoSay(en, view<DominoView>(domino, { ajustes: ["cartaz"] }));
    expect(said).toContain("Leave untouched: E-mail agendado, Convite já enviado.");
    expect(dominoSay(en, view<DominoView>(domino, { ajustes: [] }))).toBe("");
  });

  test("the confirmation counts adjustments and the corrections that wait for approval", () => {
    expect(dominoConfirm(pt, view<DominoView>(domino))).toEqual([
      "3 ajustes preparados para você revisar. Nada é enviado.",
      "1 correção de algo já enviado espera a sua aprovação.",
    ]);
    expect(dominoConfirm(en, view<DominoView>(domino, { ajustes: ["email"] }))).toEqual([
      "1 adjustment prepared for you to review. Nothing is sent.",
    ]);
  });
});

describe("art x-ray", () => {
  const xray = {
    type: "art_xray",
    name: "raio",
    artifactId: POSTER,
    version: 3,
    facts: [
      { id: "preco", label: "Total", value: "R$ 78", status: "calculated", calc: "R$ 39 × 2" },
      {
        id: "hora",
        label: "Horário",
        value: "14h",
        status: "contradictory",
        evidence: [{ ref: { file: MAIL }, quote: "passou pras 16h" }],
        fix: "16h",
      },
    ],
  };

  test("fixes only the picked claims in the draft, citing where the right value came from", () => {
    expect(xraySay(pt, view<XrayView>(xray))).toBe(
      [
        `No rascunho (arquivo ${POSTER}, v3), corrija só isto e mantenha todo o resto:`,
        '- Horário: "14h" → "16h" (fonte: "passou pras 16h")',
        "Salve como nova versão do rascunho. Não publique nem envie nada.",
      ].join("\n"),
    );
    expect(xraySay(pt, view<XrayView>({ ...xray, draft: false }))).toBe("");
  });
});

describe("one detail back", () => {
  test("names the detail, its version and keeps the rest of the latest", () => {
    const restore = {
      type: "version_restore",
      name: "voltar",
      artifactId: POSTER,
      current: 4,
      details: [{ id: "titulo", label: "Título", from: 2, was: "Oficina de coado", now: "Oficina de café" }],
    };
    expect(restoreSay(en, view<RestoreView>(restore))).toBe("");
    expect(restoreSay(pt, view<RestoreView>(restore, { voltar: ["titulo"] }))).toBe(
      [
        `No arquivo ${POSTER} (v4), volte só:`,
        '- Título como estava na v2: "Oficina de coado" (agora "Oficina de café")',
        "Mantenha todo o resto exatamente como na v4 e salve como nova versão. Não envie nada.",
      ].join("\n"),
    );
  });
});
