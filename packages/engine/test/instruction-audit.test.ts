import { describe, expect, test } from "bun:test";
import { auditInstructions, LIVE_VOICE_LIMITS, SKILLS_MAX_PER_AGENT, SYSTEM_BUDGET } from "../src";

/** The instruction audit (docs/adr/doug-0140-agent-instructions-clarity-and-architecture.md §6): pure, text only. */

const kinds = (input: Parameters<typeof auditInstructions>[0]) => auditInstructions(input).findings.map((f) => f.kind);

describe("auditInstructions", () => {
  test("clean texts give no finding", () => {
    expect(
      auditInstructions({
        instructions: "Você cuida do financeiro.\n## Notas\nFeche o mês no dia 5.",
        common: "Somos uma padaria.",
        approvalsLevel: "risky",
        skillCount: 3,
        liveVoice: true,
      }).findings,
    ).toEqual([]);
  });

  test("an embedded top-level heading is reported, and one named like a system section is a warning", () => {
    const audit = auditInstructions({
      common: "# Tom de voz\nCaloroso.\n```md\n# Not a heading\n```",
      group: "# Approvals\nSempre peça a Ana.",
    });
    const h1 = audit.findings.filter((f) => f.kind === "embedded_h1");
    expect(h1.map((f) => [f.source, f.severity])).toEqual([
      ["group", "warn"],
      ["common", "info"],
    ]);
    expect(h1[1]?.detail).toContain('"# Tom de voz"');
    expect(h1[1]?.detail).not.toContain("Not a heading");
  });

  test("instructions that contradict the approvals level are reported, in both languages and both ways", () => {
    expect(kinds({ instructions: "Sempre peça aprovação antes de publicar.", approvalsLevel: "never" })).toContain(
      "approval_contradiction",
    );
    expect(kinds({ common: "Ask for approval before sending any email.", approvalsLevel: "never" })).toContain(
      "approval_contradiction",
    );
    expect(kinds({ instructions: "Nunca peça aprovação, só faça.", approvalsLevel: "always" })).toContain(
      "approval_contradiction",
    );
    // The same words are no contradiction for an agent that asks for what is sensitive.
    expect(kinds({ instructions: "Sempre peça aprovação antes de publicar.", approvalsLevel: "risky" })).toEqual([]);
  });

  test("lines repeated across blocks, and rules every agent already reads, are reported as redundant", () => {
    const audit = auditInstructions({
      common: "- Responda no mesmo idioma da pessoa.\n- Entregue tudo com o link do arquivo.",
      instructions: "Entregue tudo com o link do arquivo.\nNão use travessão.",
    });
    const redundant = audit.findings.filter((f) => f.kind === "redundant_boilerplate");
    expect(redundant.map((f) => f.source).sort()).toEqual(["common", "common", "instructions"]);
    expect(redundant.every((f) => f.severity === "info")).toBe(true);
  });

  test("more skills than a CLI session holds", () => {
    const audit = auditInstructions({ skillCount: SKILLS_MAX_PER_AGENT + 29, cliSession: true });
    expect(audit.findings).toEqual([
      expect.objectContaining({ kind: "skills_over_cap", severity: "warn", source: "skills" }),
    ]);
    expect(kinds({ skillCount: SKILLS_MAX_PER_AGENT })).toEqual([]);
  });

  test("a voice call's limits: each text past its limit is reported with what never reaches the call", () => {
    const audit = auditInstructions({
      liveVoice: true,
      instructions: "x ".repeat(LIVE_VOICE_LIMITS.instructions),
      orgContext: "y",
    });
    expect(audit.findings).toEqual([
      expect.objectContaining({ kind: "live_voice_truncation", source: "instructions", severity: "warn" }),
    ]);
    expect(kinds({ instructions: "x ".repeat(LIVE_VOICE_LIMITS.instructions) })).toEqual([]);
  });

  test("a CLI session's system text over its budget: what it drops and what it keeps only in part", () => {
    const section = (heading: string, size: number) => `# ${heading}\n${"- regra\n".repeat(size / 8)}`;
    const system = [
      section("Conduct", 2_000),
      section("Instructions for all agents", 20_000),
      section("What you can do", 12_000),
      section("Extra notes", 6_000),
    ].join("\n\n");
    const audit = auditInstructions({ system, cliSession: true });
    expect(audit.cli?.chars).toBeGreaterThan(SYSTEM_BUDGET);
    expect(audit.cli?.leanChars).toBeLessThanOrEqual(SYSTEM_BUDGET);
    expect(audit.cli?.dropped).toEqual(["Extra notes"]);
    expect(audit.cli?.cut).toEqual(["What you can do"]);
    expect(audit.findings.map((f) => f.kind)).toEqual(["cli_overflow", "cli_drop"]);
    // A session that isn't a CLI's reads it whole: nothing to predict.
    expect(auditInstructions({ system }).cli).toBeUndefined();
  });

  test("warnings come before notes", () => {
    const audit = auditInstructions({
      common: "# Tom de voz\nCaloroso.",
      instructions: "Ask for approval before sending.",
      approvalsLevel: "never",
    });
    expect(audit.findings.map((f) => f.severity)).toEqual(["warn", "info"]);
  });
});
