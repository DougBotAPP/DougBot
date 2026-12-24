import { describe, expect, test } from "bun:test";
import {
  extractSkillMentions,
  isCurrencyAmountToken,
  matchedWorkspaceSkillsBlock,
  matchingWorkspaceSkills,
  requestedSkillsBlock,
  resolveRequestedSkills,
} from "../src/skill-mentions";

describe("composer skill mentions and currency guard", () => {
  test("isCurrencyAmountToken recognizes prices and quantities after $", () => {
    for (const token of ["50", "10k", "9.99", "5-10", "20/month", "1_000", "2.5m"]) {
      expect(isCurrencyAmountToken(token)).toBe(true);
    }
    for (const token of ["", "deploy", "seo-audit", "v2-check", "price"]) {
      expect(isCurrencyAmountToken(token)).toBe(false);
    }
  });

  test("extractSkillMentions captures /skill:<slug> and $<slug>, skipping currency and code spans", () => {
    const input = [
      "Spend at most $50 or $10k (not R$100, $5-10, $20/month, foo$bar).",
      "Please run /skill:Deploy-Check then $seo-audit, ($qa-pass), and `/skill:ignored-inline` or `$ignored-inline`.",
      "```ts",
      "// $ignored-fenced /skill:also-ignored",
      "```",
      "~~~",
      "$tilde-ignored",
      "~~~",
      "> quoted: run $quoted-ignored",
      "Repeat $seo-audit once more.",
    ].join("\n");

    expect(extractSkillMentions(input)).toEqual(["deploy-check", "seo-audit", "qa-pass"]);
  });

  test("resolveRequestedSkills prefers workspace skills over built-in knowledge", () => {
    const matched = resolveRequestedSkills(
      "Use /skill:web-scraping and $brand-audit and $missing-skill",
      [
        { slug: "web-scraping", description: "Workspace override scraper" },
        { name: "brand-audit", description: "Brand voice checklist" },
      ],
      [
        { slug: "web-scraping", description: "Built-in fallback scraper" },
        { slug: "data-clean", description: "Clean tables" },
      ],
    );

    expect(matched).toEqual([
      { slug: "web-scraping", description: "Workspace override scraper" },
      { slug: "brand-audit", description: "Brand voice checklist" },
    ]);
  });

  test("requestedSkillsBlock instructs load_skill without inlining hidden skill bodies", () => {
    expect(requestedSkillsBlock([])).toBe("");
    const block = requestedSkillsBlock([{ slug: "marca", description: "House brand checklist\nsecond line" }]);
    expect(block).toContain("# Requested skills");
    expect(block).toContain("load_skill");
    expect(block).toContain("- `marca`: House brand checklist second line");
    expect(block).not.toContain("SECRET_HOUSE_BODY");
  });
});

describe("automatic workspace skill matching", () => {
  const skills = [
    {
      name: "proposta-comercial",
      description: "Modelo obrigatório de proposta comercial da Gallindo para clientes B2B.",
    },
    {
      name: "relatorio-semanal-vendas",
      description: "Como montar o relatório semanal de vendas da Gallindo.",
    },
    { name: "de-para", description: "Só palavras genéricas no nome." },
  ];

  test("matches a skill by its distinctive name/slug words without an explicit mention", () => {
    expect(
      matchingWorkspaceSkills(skills, "escreve aqui no chat uma proposta curta pra Padaria Aurora").map((s) => s.name),
    ).toEqual(["proposta-comercial"]);
    expect(
      matchingWorkspaceSkills(skills, "faz o relatório semanal de vendas: seg 1200, ter 980").map((s) => s.name),
    ).toEqual(["relatorio-semanal-vendas"]);
  });

  test("leaves unmatched and stopword-only skills alone", () => {
    expect(matchingWorkspaceSkills(skills, "oi, tudo bem?")).toEqual([]);
    expect(matchingWorkspaceSkills(skills, "faz um relatório qualquer")).toEqual([]);
    expect(matchingWorkspaceSkills(skills, "me manda um de para rápido")).toEqual([]);
  });

  test("builds a load_skill reminder for the matched workspace skills", () => {
    expect(matchedWorkspaceSkillsBlock([])).toBe("");
    const block = matchedWorkspaceSkillsBlock([
      { slug: "proposta-comercial", description: "Modelo obrigatório\nde proposta" },
    ]);
    expect(block).toContain("# Skill match");
    expect(block).toContain("load_skill");
    expect(block).toContain("- `proposta-comercial`: Modelo obrigatório de proposta");
  });
});
