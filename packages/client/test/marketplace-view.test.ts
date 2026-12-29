import { describe, expect, test } from "bun:test";
import { handleExample, searchItems } from "../src/lib/marketplace-view";
import type { MarketplaceBotView, MarketplaceOperationView, MarketplaceSkillView } from "../src/marketplace/types";

function bot(over: Partial<MarketplaceBotView> & { id: string; name: string }): MarketplaceBotView {
  return {
    slug: over.id,
    handle: over.id,
    role: "Especialista",
    summary: "",
    description: "",
    category: "operations",
    tags: [],
    skills: [],
    knowledge: [],
    installed: false,
    installedAgentId: null,
    source: "feed",
    visibility: "public",
    authorName: null,
    appearance: null,
    ...over,
  } as MarketplaceBotView;
}

function skill(over: Partial<MarketplaceSkillView> & { id: string; name: string }): MarketplaceSkillView {
  return {
    slug: over.id,
    summary: "",
    description: "",
    category: "productivity",
    tags: [],
    installed: false,
    assignedAgentIds: [],
    source: "feed",
    visibility: "public",
    authorName: null,
    ...over,
  } as MarketplaceSkillView;
}

function operation(over: Partial<MarketplaceOperationView> & { id: string; name: string }): MarketplaceOperationView {
  return {
    slug: over.id,
    summary: "",
    description: "",
    category: "marketing",
    tags: [],
    members: [],
    ...over,
  } as MarketplaceOperationView;
}

describe("marketplace-view searchItems", () => {
  const b1 = bot({
    id: "b1",
    name: "Gestor de Produção",
    handle: "gestor_prod",
    role: "Coordenação editorial",
    summary: "Acompanha entregas e aprovações",
    tags: ["conteúdo", "vídeo"],
    skills: [{ name: "Planilhas Ágeis", slug: "planilhas" } as MarketplaceBotView["skills"][number]],
  });
  const b2 = bot({
    id: "b2",
    name: "Analista Financeiro",
    handle: "financas",
    role: "Fluxo de caixa",
    summary: "Relatórios mensais",
    tags: ["orçamento"],
  });
  const s1 = skill({
    id: "s1",
    name: "Revisão Ortográfica",
    summary: "Corrige textos em português",
    tags: ["redação"],
  });
  const op1 = operation({
    id: "op1",
    name: "Estúdio Criativo",
    summary: "Operação completa de redes sociais",
    members: [
      {
        key: "dir",
        title: "Diretora de Arte",
        role: "Design visual",
        skills: [{ name: "Identidade Visual" }],
      } as MarketplaceOperationView["members"][number],
    ],
  });

  test("returns the original array untouched for blank queries", () => {
    const items = [b1, b2];
    expect(searchItems(items, "")).toBe(items);
    expect(searchItems(items, "   \t\n ")).toBe(items);
  });

  test("matches multi-word, case-insensitive, accent-folded queries across bot, skill, and operation fields", () => {
    const catalog = [b1, b2, s1, op1];
    expect(searchItems(catalog, "producao video")).toEqual([b1]);
    expect(searchItems(catalog, "  PLANILHAS   agEIs  ")).toEqual([b1]);
    expect(searchItems(catalog, "orcamento caixa")).toEqual([b2]);
    expect(searchItems(catalog, "ortografica portugues")).toEqual([s1]);
    expect(searchItems(catalog, "identidade visual diretora")).toEqual([op1]);
    expect(searchItems(catalog, "producao orcamento")).toEqual([]);
  });

  test("produces consistent results across repeated queries using cached folded text", () => {
    const items = [b1, b2];
    for (const q of ["g", "ge", "ges", "gestor", "gestor prod", "financas", "gestor"]) {
      const expected = q === "financas" ? [b2] : [b1];
      expect(searchItems(items, q)).toEqual(expected);
    }
  });

  test("handleExample folds accents and trims on word boundaries", () => {
    expect(handleExample("Café & Produção", "dir")).toBe("cafe-producao-dir");
    expect(handleExample("Projeto Muito Longo Para Caber Aqui", "bot")).toBe("projeto-muito-bot");
    expect(handleExample("!!!", "a")).toBe("proj-a");
  });
});
