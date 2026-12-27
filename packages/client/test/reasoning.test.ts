import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { liveCalmSummary, reasoningHeadline } from "../src/lib/work";
import { applyChannelEvent, emptyStreams } from "../src/realtime/streams";

const t = ((key: string, opts?: Record<string, unknown>) => {
  if (key === "chat.wait.thinking") return "Pensando…";
  if (key === "chat.activity.writing") return "escrevendo";
  if (key === "chat.activity.browsing") return "usando o navegador";
  if (key === "chat.work.step.browsing") return "Usou o navegador";
  if (key === "chat.work.used") return `Usou ${opts?.count ?? 1} ferramenta`;
  return key;
}) as unknown as TFunction;

describe("agent.reasoning live stream", () => {
  const base = { channelId: "ch-1", threadId: "", agentId: "ag-1", runId: "run-1" };

  test("appends reasoning chunks, resets on reset:true, caps length, and ignores finished runs", () => {
    let s = applyChannelEvent(emptyStreams, { type: "agent.thinking", ...base });
    s = applyChannelEvent(s, { type: "agent.reasoning", ...base, text: "Primeiro passo.\n" });
    s = applyChannelEvent(s, { type: "agent.reasoning", ...base, text: "**Instalando a extensão**" });
    expect(s.runs["run-1"]?.reasoning).toBe("Primeiro passo.\n**Instalando a extensão**");

    s = applyChannelEvent(s, { type: "agent.reasoning", ...base, text: "Novo raciocínio", reset: true });
    expect(s.runs["run-1"]?.reasoning).toBe("Novo raciocínio");

    s = applyChannelEvent(s, { type: "agent.reasoning", ...base, text: "x".repeat(9000) });
    expect(s.runs["run-1"]?.reasoning?.length).toBe(8000);

    s = applyChannelEvent(s, { type: "agent.idle", ...base });
    const afterIdle = applyChannelEvent(s, { type: "agent.reasoning", ...base, text: "late" });
    expect(afterIdle.runs["run-1"]).toBeUndefined();
  });
});

describe("reasoningHeadline", () => {
  test("extracts latest non-empty line, strips markdown, and truncates long lines", () => {
    expect(reasoningHeadline("")).toBeNull();
    expect(reasoningHeadline("Primeira linha\n\n### **Verificando a extensão no Chrome**\n  ")).toBe(
      "Verificando a extensão no Chrome",
    );
    const long = `**${"a".repeat(120)}**`;
    const cut = reasoningHeadline(long, 30);
    expect(cut?.length).toBe(30);
    expect(cut?.endsWith("…")).toBe(true);
  });
});

describe("liveCalmSummary", () => {
  test("prefers running tool step over reasoning headline, falls back to reasoning then thinking", () => {
    const withReasoning = liveCalmSummary(
      t,
      {
        status: "thinking",
        reasoning: "Analisando o pedido\n**Preparando a instalação**",
        work: [],
      },
      "pt-BR",
      true,
    );
    expect(withReasoning.headline).toBe("Preparando a instalação");
    expect(withReasoning.hasDetails).toBe(true);
    expect(withReasoning.reasoning).toContain("Preparando a instalação");

    const withRunningTool = liveCalmSummary(
      t,
      {
        status: "thinking",
        reasoning: "Vou abrir o navegador",
        work: [
          {
            kind: "call",
            id: "t1",
            tool: "browser_open",
            connector: null,
            detail: null,
            code: null,
            output: [],
            running: true,
          },
        ],
      },
      "pt-BR",
      true,
    );
    expect(withRunningTool.headline).toBe("Usando o navegador…");
    expect(withRunningTool.steps).toHaveLength(1);
    expect(withRunningTool.steps[0]?.state).toBe("run");
    expect(withRunningTool.hasDetails).toBe(true);

    // An active run with no reasoning or steps still opens the panel (opaque reasoning: elapsed time and notice).
    const idle = liveCalmSummary(t, { status: "thinking", work: [] }, "pt-BR", true);
    expect(idle.headline).toBe("Pensando…");
    expect(idle.hasDetails).toBe(true);
    expect(idle.reasoning).toBeNull();
  });
});
