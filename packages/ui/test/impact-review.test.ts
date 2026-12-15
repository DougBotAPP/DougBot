import { describe, expect, test } from "bun:test";
import { togglePick } from "../src/blocks/impact-review";
import { BlockSpecError, blockSpecText, compileBlock, parseBlockSpec, viewBlock } from "../src/blocks/spec";

const words = { locale: "pt-BR", thousand: "mil" };
const POSTER = "0190a1b2-0000-7000-8000-000000000001";
const MAIL = "0190a1b2-0000-7000-8000-000000000002";
const INVITE = "0190a1b2-0000-7000-8000-000000000003";
const MSG = "0190a1b2-0000-7000-8000-000000000004";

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
  kept: [{ id: "loja", title: "Abertura da loja", why: "Outro evento, também às 14h" }],
};

const view = (part: Record<string, unknown>, state: Record<string, unknown> = {}) =>
  viewBlock(compileBlock(parseBlockSpec({ parts: [part] })), state, words).parts[0];

describe("impact_review: the domino effect of a change", () => {
  test("every use starts picked, what already went out counts as a correction, the other event stays apart", () => {
    const p = view(domino);
    if (p?.kind !== "impact_review") throw new Error("not an impact review");
    expect(p.selected).toEqual(["cartaz", "email", "convite"]);
    expect(p.corrections).toBe(1);
    expect(p.items.map((x) => [x.status, x.from, x.to])).toEqual([
      ["file", "14h", "16h"],
      ["scheduled", "14h", "16h"],
      ["sent", "14h", "16h"],
    ]);
    expect(p.kept[0]?.title).toBe("Abertura da loja");
  });

  test("a person's picks hold, ids it never listed are dropped", () => {
    const p = view(domino, { ajustes: ["email", "nope"] });
    if (p?.kind !== "impact_review") throw new Error("not an impact review");
    expect(p.selected).toEqual(["email"]);
    expect(p.corrections).toBe(0);
  });

  test("a use points at one real thing, and the change is between two values", () => {
    expect(() => parseBlockSpec({ parts: [{ ...domino, items: [{ id: "a", title: "x", ref: {} }] }] })).toThrow(
      BlockSpecError,
    );
    expect(() =>
      parseBlockSpec({ parts: [{ ...domino, items: [{ id: "a", title: "x", ref: { file: "not-an-id" } }] }] }),
    ).toThrow(/UUID/);
    expect(() => parseBlockSpec({ parts: [{ ...domino, to: "14h" }] })).toThrow(/two different values/);
    expect(() => parseBlockSpec({ parts: [{ ...domino, kept: [{ id: "cartaz", title: "x", why: "y" }] }] })).toThrow(
      /used twice/,
    );
  });

  test("its words are searchable", () => {
    expect(blockSpecText(parseBlockSpec({ parts: [domino] }))).toContain("Abertura da loja");
  });
});

describe("art_xray: what an art claims and what it stands on", () => {
  const xray = {
    type: "art_xray",
    name: "raio",
    artifactId: POSTER,
    facts: [
      {
        id: "data",
        label: "Data",
        value: "Sábado",
        status: "confirmed",
        evidence: [{ ref: { message: MSG }, quote: "sábado" }],
      },
      { id: "preco", label: "Total", value: "R$ 78", status: "calculated", calc: "R$ 39 × 2" },
      {
        id: "local",
        label: "Local",
        value: "Na loja",
        status: "presumed",
        why: "Ninguém disse onde",
        fix: "Rua Aurora, 12",
      },
      {
        id: "hora",
        label: "Horário",
        value: "14h",
        status: "contradictory",
        evidence: [{ ref: { message: MSG }, quote: "passou pras 16h" }],
        fix: "16h",
        spot: { x: 82, y: 140 },
      },
    ],
  };

  test("counts by how sure, and a draft's contradictory claims start picked to be fixed", () => {
    const p = view(xray);
    if (p?.kind !== "art_xray") throw new Error("not an x-ray");
    expect(p.counts).toEqual({ confirmed: 1, calculated: 1, presumed: 1, contradictory: 1 });
    expect(p.selected).toEqual(["hora"]);
    expect(p.facts.filter((f) => f.fixable).map((f) => f.id)).toEqual(["local", "hora"]);
    expect(p.facts[3]?.spot).toEqual({ x: 82, y: 100 });
  });

  test("a piece already out offers no fix", () => {
    const p = view({ ...xray, draft: false }, { raio: ["hora"] });
    if (p?.kind !== "art_xray") throw new Error("not an x-ray");
    expect(p.draft).toBe(false);
    expect(p.selected).toEqual([]);
    expect(p.facts.some((f) => f.fixable)).toBe(false);
  });

  test("a confirmed claim names its source, a calculated one its sum", () => {
    const [first, second] = xray.facts;
    expect(() => parseBlockSpec({ parts: [{ ...xray, facts: [{ ...first, evidence: [] }] }] })).toThrow(/stands on/);
    expect(() => parseBlockSpec({ parts: [{ ...xray, facts: [{ ...second, calc: "" }] }] })).toThrow(/calculated/);
    expect(() =>
      parseBlockSpec({ parts: [{ ...xray, facts: [{ ...first, evidence: [{ ref: { schedule: MAIL } }] }] }] }),
    ).toThrow(BlockSpecError);
  });
});

describe("version_restore: one detail back from an earlier version", () => {
  const restore = {
    type: "version_restore",
    name: "voltar",
    artifactId: POSTER,
    current: 4,
    details: [
      { id: "titulo", label: "Título", from: 2, was: "Oficina de coado", now: "Oficina de café" },
      { id: "xicara", label: "Xícara", from: 3, was: "Xícara laranja", now: "Xícara verde" },
    ],
  };

  test("nothing is put back until the person picks it", () => {
    const p = view(restore);
    if (p?.kind !== "version_restore") throw new Error("not a restore");
    expect(p.selected).toEqual([]);
    const picked = view(restore, { voltar: ["xicara"] });
    if (picked?.kind !== "version_restore") throw new Error("not a restore");
    expect(picked.details.map((d) => d.selected)).toEqual([false, true]);
  });

  test("a detail comes from an earlier version than the current one", () => {
    expect(() => parseBlockSpec({ parts: [{ ...restore, details: [{ ...restore.details[0], from: 4 }] }] })).toThrow(
      /earlier version/,
    );
  });
});

test("togglePick keeps the part's order", () => {
  expect(togglePick(["a", "b", "c"], ["c"], "a")).toEqual(["a", "c"]);
  expect(togglePick(["a", "b", "c"], ["a", "c"], "a")).toEqual(["c"]);
});
