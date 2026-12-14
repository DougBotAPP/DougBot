import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { liveCalmSummary } from "../src/lib/work";
import { applyChannelEvent, emptyStreams } from "../src/realtime/streams";

const t = ((key: string, opts?: Record<string, unknown>) => {
  if (key === "chat.retry.next") return `Nova tentativa em ${opts?.seconds} s`;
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

describe("liveCalmSummary", () => {
  test("counts the current stretch of work, not time spent waiting for a person", () => {
    const run = { startedAt: 0, workingSince: 60_000 };
    const quiet = liveCalmSummary(t, run, "pt-BR", true, 78_900);
    expect(quiet.clock).toBe("0:18");
    expect(quiet.hasDetails).toBe(false);
    expect(liveCalmSummary(t, run, "pt-BR", true, 79_000).clock).toBe("0:19");
    expect(liveCalmSummary(t, { startedAt: 0 }, "pt-BR", true, 79_000).clock).toBe("1:19");
    expect(liveCalmSummary(t, run, "pt-BR", true, 59_000).clock).toBe("0:00");
    expect(liveCalmSummary(t, {}).clock).toBeNull();
    expect(liveCalmSummary(t, { startedAt: Number.NaN }).clock).toBeNull();
  });

  test("keeps streamed text and tool steps available without replacing the clock", () => {
    const withReasoning = liveCalmSummary(
      t,
      {
        startedAt: 1000,
        reasoning: "Analisando o pedido\n**Preparando a instalação**",
        work: [],
      },
      "pt-BR",
      true,
      19_000,
    );
    expect(withReasoning.clock).toBe("0:18");
    expect(withReasoning.hasDetails).toBe(true);
    expect(withReasoning.reasoning).toContain("Preparando a instalação");

    const withRunningTool = liveCalmSummary(
      t,
      {
        startedAt: 1000,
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
      19_000,
    );
    expect(withRunningTool.clock).toBe("0:18");
    expect(withRunningTool.steps).toHaveLength(1);
    expect(withRunningTool.steps[0]?.state).toBe("run");
    expect(withRunningTool.hasDetails).toBe(true);
  });

  test("a plan or retry can open the details on its own, blank text cannot", () => {
    expect(liveCalmSummary(t, { plan: [{ text: "Revisar", state: "now" }] }).hasDetails).toBe(true);
    expect(liveCalmSummary(t, { reasoning: "   \n" }).hasDetails).toBe(false);
    const retry = { attempt: 2, at: 1000, since: 1000, delayMs: 5000 };
    const summary = liveCalmSummary(t, { startedAt: 0, retry }, "pt-BR", true, 3000);
    expect(summary.clock).toBe("0:03");
    expect(summary.hasDetails).toBe(true);
    expect(summary.retry).toBe("Nova tentativa em 3 s");
  });
});
