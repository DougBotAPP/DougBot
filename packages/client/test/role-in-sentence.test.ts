import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { roleInSentence } from "../src/lib/format";

describe("a role said inside a sentence", () => {
  test("is lower case but for its acronyms and names", () => {
    expect(roleInSentence("Líder do QG de Tráfego", "pt-BR")).toBe("líder do QG de tráfego");
    expect(roleInSentence("Analista de SEO", "pt-BR")).toBe("analista de SEO");
    expect(roleInSentence("Atendimento no WhatsApp", "pt-BR")).toBe("atendimento no WhatsApp");
    expect(roleInSentence("QA", "en")).toBe("QA");
    expect(roleInSentence("Kundenbetreuung", "de")).toBe("Kundenbetreuung");
  });

  test("on the web and the phone's greeting of a new agent", () => {
    for (const file of ["web/src/components/AgentSetup.tsx", "mobile/src/features/agents/setup/SetupCard.tsx"]) {
      const source = readFileSync(join(import.meta.dir, "../../../apps", file), "utf8");
      expect(source).toContain("roleInSentence(own, i18n.language)");
      expect(source).not.toContain("toLocaleLowerCase");
    }
  });
});
