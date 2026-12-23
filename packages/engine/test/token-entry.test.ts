import { afterEach, describe, expect, test } from "bun:test";
import type { ModelMessage, ModelRequest } from "@dougbot/providers";
import type { FakeReply } from "@dougbot/providers/testing";
import { drainOutbox, grantScopes, openDm, postPersonMessage, type ToolSource } from "../src";
import {
  cutOldToolSteps,
  cutToolResultOnEntry,
  cutToolResultsForModel,
  ENTRY_RESULT_CHARS,
  entryCutResultOf,
} from "../src/context-budget";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const BIG = 30_000;
const fullText = (tag: string) =>
  `${`[${tag}] ${"dado ".repeat(Math.ceil(BIG / 5))}`.slice(0, BIG - 40)}TAIL-${tag}-END`;

const filesTool: ToolSource = {
  name: "entry-bench",
  tools: async () => [
    {
      name: "read_file",
      description: "Read a text file.",
      scope: "sandbox:run",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (input) => ({ content: fullText(String(input.path ?? "a.txt")) }),
    },
  ],
};

const toolResultsOf = (request: ModelRequest) =>
  request.messages.flatMap((m) =>
    typeof m.content === "string"
      ? []
      : m.content.flatMap((b) => (b.type === "tool_result" ? [{ id: b.toolUseId, content: b.content }] : [])),
  );

describe("tool result cut once on entry (doug-0226)", () => {
  test("a large result is cut once with start+end+marker; short, error and kept-whole answers pass whole", () => {
    const full = fullText("one");
    const cut = cutToolResultOnEntry(full, "call_1", "read_file");
    expect(cut.length).toBeLessThanOrEqual(ENTRY_RESULT_CHARS + 20);
    expect(cut.startsWith(full.slice(0, 100))).toBe(true);
    expect(cut.endsWith(`TAIL-one-END`)).toBe(true);
    expect(entryCutResultOf(cut)).toEqual({
      omitted: full.length - (ENTRY_RESULT_CHARS - 180 - 1600) - 1600,
      total: full.length,
      id: "call_1",
    });
    expect(cut).toContain("call expand call_1 to reopen it whole");
    // Cutting again is a no-op (never rewritten).
    expect(cutToolResultOnEntry(cut, "call_1", "read_file")).toBe(cut);
    // Small results, errors, and answers from people/agents/skills/decisions stay whole.
    expect(cutToolResultOnEntry("small", "c", "read_file")).toBe("small");
    expect(cutToolResultOnEntry(full, "c", "read_file", { isError: true })).toBe(full);
    for (const name of ["ask_user", "ask_agent", "load_skill", "ask_choices", "request_approval", "expand"])
      expect(cutToolResultOnEntry(full, "c", name)).toBe(full);
  });

  test("expand reopens the whole result kept on the run's transcript", async () => {
    const big = fullText("relatorio.txt");
    let firstId = "";
    let secondView = "";
    let expanded = "";
    let call = 0;
    f = await setup({
      contextTools: true,
      toolSources: [filesTool],
      reply: (request): FakeReply => {
        call++;
        if (call === 1) return { chunks: [], toolUses: [{ name: "read_file", input: { path: "relatorio.txt" } }] };
        const results = toolResultsOf(request);
        if (call === 2) {
          secondView = results[0]?.content ?? "";
          firstId = results[0]?.id ?? "";
          return { chunks: [], toolUses: [{ name: "expand", input: { item_id: firstId } }] };
        }
        expanded = toolResultsOf(request).at(-1)?.content ?? "";
        return { chunks: ["Pronto."] };
      },
    });
    const { agent, owner, org } = f;
    const dm = await openDm(f.db, owner.id, org.id, { agentId: agent.id });
    await grantScopes(f.db, org.id, agent.id, [{ connectionId: null, scope: "sandbox:run" }]);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, owner.id, org.id, dm.id, {
      body: "leia o relatório inteiro",
    });
    await drainOutbox(f.db, f.handlers);
    expect(secondView.length).toBeLessThanOrEqual(ENTRY_RESULT_CHARS + 20);
    expect(secondView).toContain("Result cut once on entry");
    expect(secondView).toContain("TAIL-relatorio.txt-END");
    expect(expanded).toContain(big);
  });

  test("new large-result history is never rewritten: the model view is identical between steps", () => {
    const withExpand = [{ name: "expand" }];
    const messages: ModelMessage[] = [];
    for (let step = 0; step < 12; step++) {
      const id = `call_${step}`;
      const full = fullText(`step-${step}`);
      messages.push({
        role: "assistant",
        content: [{ type: "tool_use", id, name: "read_file", input: { path: `f-${step}.txt` } }],
      });
      messages.push({ role: "user", content: [{ type: "tool_result", toolUseId: id, content: full }] });
    }
    const modelView = (n: number) => cutOldToolSteps(cutToolResultsForModel(messages.slice(0, n)), withExpand);
    // Every large result reads cut once, the same bytes at every step: the prefix never breaks as history grows.
    for (let n = 4; n <= messages.length; n++) {
      const before = modelView(n - 2);
      const next = modelView(n);
      for (let i = 0; i < before.length; i++) expect(JSON.stringify(next[i])).toBe(JSON.stringify(before[i]));
    }
    const view = modelView(messages.length);
    expect(JSON.stringify(view)).toContain("Result cut once on entry");
    // The full result stays on the transcript for `expand` (not rewritten there).
    expect(JSON.stringify(messages)).toContain("TAIL-step-0-END");
    // Legacy medium results (B12: 3.6k chars) keep their historical batch re-trimming.
    const medium: ModelMessage[] = Array.from({ length: 12 }, (_, step) => [
      {
        role: "assistant" as const,
        content: [{ type: "tool_use" as const, id: `m_${step}`, name: "read_file", input: { page: step } }],
      },
      {
        role: "user" as const,
        content: [{ type: "tool_result" as const, toolUseId: `m_${step}`, content: "x".repeat(3600) }],
      },
    ]).flat();
    expect(JSON.stringify(cutOldToolSteps(medium, withExpand))).not.toBe(JSON.stringify(medium));
  });
});
