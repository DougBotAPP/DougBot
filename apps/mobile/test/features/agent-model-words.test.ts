import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keyModelWords } from "../../src/features/agents/lite";
import { translator } from "./fixtures";

describe("the model on an agent's settings row", () => {
  test("Automático by its word, a chosen model by its name, never the id 'auto'", async () => {
    const t = await translator("pt-BR");
    const name = (model: string) => (model === "claude-sonnet-5-5" ? "Claude Sonnet 5.5" : null);
    expect(keyModelWords(t, "auto", name)).toBe("Automático");
    expect(keyModelWords(t, "claude-sonnet-5-5", name)).toBe("Claude Sonnet 5.5");
    expect(keyModelWords(t, "um-modelo-novo", name)).toBe("um-modelo-novo");
    const screen = readFileSync(join(import.meta.dir, "../../src/features/agents/AgentSettingsScreen.tsx"), "utf8");
    expect(screen).toContain("keyModelWords(t, agent.model, modelLabel)");
  });
});
