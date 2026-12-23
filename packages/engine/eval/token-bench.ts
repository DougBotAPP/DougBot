/**
 * Token benchmark for doug-0226 (docs for the PR, never CI): fixed scenarios run through the real engine path with a
 * fake provider (no network) or a real provider (`--real`, costs money; key from the environment).
 *
 *   bun run packages/engine/eval/token-bench.ts [--real] [--model commandcode:deepseek/deepseek-v4.1-flash] [--only greet-dm,tool-use] [--out report.json]
 *
 * The fake provider runs fixed tool scripts (so the long task really makes 12 calls with 24k-char results). The real
 * provider runs the same messages and whatever calls it chooses. Either way this records per scenario: system/tool
 * characters, listed tools, estimated input tokens per call, model calls, judge calls by kind, output tokens, and how
 * many times the cached prompt prefix changed between consecutive calls.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { eq, schema } from "@dougbot/db";
import {
  createModelProviders,
  type ModelMessage,
  type ModelRequest,
  type ModelResult,
  promptChars,
  systemText,
} from "@dougbot/providers";
import type { FakeReply } from "@dougbot/providers/testing";
import {
  createCredential,
  drainOutbox,
  grantScopes,
  listMessages,
  openDm,
  postPersonMessage,
  type ToolSource,
} from "../src";
import { type PrefixHashes, prefixCheck, prefixHashes } from "../src/prompt-prefix";
import { setup } from "../test/fixtures";
import { channelRoutine, fire } from "../test/routine-fixtures";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const real = process.argv.includes("--real");
const model = arg("model") ?? process.env.EVAL_AGENT_MODEL ?? "commandcode:deepseek/deepseek-v4.1-flash";
const only = arg("only")?.split(",");
const out = arg("out");
const effort = (arg("effort") ?? (real ? "low" : undefined)) as "low" | "medium" | "high" | undefined;

const BIG_CHARS = 24_000;

/** A made-up workspace file tool, core-listed (the same name as a core tool) so on-demand listing keeps it. */
const benchTools: ToolSource = {
  name: "bench-files",
  tools: async () => [
    {
      name: "read_file",
      description:
        "Read a text file from the workspace. Returns its text. Large reports are long and end with a TOTAL line.",
      scope: "sandbox:run",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "File path, e.g. relatorio.txt or notas-1.txt" } },
        required: ["path"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const path = String(input.path ?? "relatorio.txt");
        const big = /relatorio|notas|big|grande/i.test(path);
        if (!big) return { content: `Arquivo ${path}: 3 linhas; TOTAL: 42.` };
        const line = `[${path}] linha de relatório com dados operacionais de rotina para medir payload grande. `;
        const head = line.repeat(Math.ceil((BIG_CHARS * 0.8) / line.length));
        const tail = `\nFIM DO ARQUIVO ${path}\nTOTAL: 42`;
        return { content: (head + tail).slice(0, BIG_CHARS) };
      },
    },
  ],
};

interface CallMetric {
  systemChars: number;
  toolsChars: number;
  tools: number;
  messagesChars: number;
  estimatedInputTokens: number;
  inputTokens: number | null;
  cacheRead: number | null;
  outputTokens: number | null;
  prefixBroke: string | null;
  /** Earlier messages in this request whose bytes changed since the previous model call (re-trimming breaks cache). */
  rewrittenPrior: number;
  rewrittenIndexes: number[];
}

export interface ScenarioMetric {
  id: string;
  calls: CallMetric[];
  modelCalls: number;
  judges: Record<string, number>;
  totalInputTokens: number;
  totalCacheRead: number;
  totalOutputTokens: number;
  totalEstimatedInputTokens: number;
  breaks: number;
  rewrites: number;
  reply: string;
  ms: number;
}

export const SCENARIOS = [
  { id: "greet-dm", where: "dm" as const, body: "oi" },
  { id: "direct-question", where: "dm" as const, body: "Quanto é 12 vezes 8? Responda só o número." },
  { id: "tool-use", where: "dm" as const, body: "Confere o status do deploy do serviço de pagamentos." },
  { id: "long-task", where: "dm" as const, body: "Leia os 12 relatórios e me diga o total." },
  { id: "channel-mention", where: "channel" as const, body: "@dev oi" },
  { id: "background-routine", where: "routine" as const, body: "Veja as avaliações novas." },
] as const;

export function scriptFor(id: string): (request: ModelRequest, call: number) => FakeReply {
  return (request) => {
    const toolResults = request.messages.flatMap((m) =>
      typeof m.content === "string" ? [] : m.content.filter((b) => b.type === "tool_result"),
    );
    if (id === "tool-use") {
      if (toolResults.length === 0)
        return { chunks: [], toolUses: [{ name: "read_file", input: { path: "status.txt" } }] };
      if (toolResults.length === 1)
        return { chunks: [], toolUses: [{ name: "read_file", input: { path: "notas.txt" } }] };
      if (toolResults.length === 2)
        return { chunks: [], toolUses: [{ name: "read_file", input: { path: "plano.txt" } }] };
      return { chunks: ["O deploy está estável; total 42."] };
    }
    if (id === "long-task") {
      if (toolResults.length < 12)
        return {
          chunks: [],
          toolUses: [{ name: "read_file", input: { path: `relatorio-${toolResults.length + 1}.txt` } }],
        };
      return { chunks: ["Li os 12 relatórios; total 42."] };
    }
    if (id === "channel-mention") return { chunks: ["Oi! Tudo bem?"] };
    return { chunks: ["Pronto."] };
  };
}

export async function runBench(
  options: { real?: boolean; model?: string; effort?: "low" | "medium" | "high"; only?: readonly string[] } = {},
): Promise<ScenarioMetric[]> {
  const isReal = options.real ?? false;
  const chosenModel = options.model ?? "commandcode:deepseek/deepseek-v4.1-flash";
  const chosenEffort = options.effort ?? (isReal ? "low" : undefined);
  const realProvider = isReal ? createModelProviders().commandcode : null;
  const apiKey = process.env.COMMAND_CODE_API_KEY;
  if (isReal && !apiKey) throw new Error("COMMAND_CODE_API_KEY is missing for --real");
  const results: ScenarioMetric[] = [];
  for (const scenario of SCENARIOS) {
    if (options.only && !options.only.includes(scenario.id)) continue;
    const script = scriptFor(scenario.id);
    const f = await setup({
      contextTools: true,
      askUser: true,
      toolsOnDemand: true,
      reply: (request, call) => script(request, call),
      toolSources: [benchTools],
    });
    try {
      const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
      await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "sandbox:run" }]);
      if (isReal) {
        await f.db.update(schema.agents).set({ model: chosenModel }).where(eq(schema.agents.id, f.agent.id));
        const provider = chosenModel.split(":")[0] ?? "commandcode";
        const credential = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
          provider: provider as Parameters<typeof createCredential>[4]["provider"],
          label: "bench",
          apiKey: "bench-dummy-key",
        });
        await f.db.update(schema.agents).set({ credentialId: credential.id }).where(eq(schema.agents.id, f.agent.id));
      }
      const calls: CallMetric[] = [];
      let prev: PrefixHashes | null = null;
      let prevMessages: ModelMessage[] | null = null;
      const original = f.provider.stream.bind(f.provider);
      f.provider.stream = async (request, streamOptions) => {
        const sent: ModelRequest = { ...request, ...(chosenEffort ? { effort: chosenEffort } : {}) };
        const result: ModelResult = realProvider
          ? await realProvider.stream(sent, { ...streamOptions, apiKey } as never)
          : await original(sent, streamOptions as never);
        if ((request.tools?.length ?? 0) > 0) {
          const next = prefixHashes({ ...request, model: request.model });
          const check = prefixCheck(next, prev);
          prev = next;
          const prior = prevMessages;
          const rewrittenIndexes: number[] = [];
          if (prior) {
            const common = Math.min(prior.length, request.messages.length);
            for (let i = 0; i < common; i++) {
              if (JSON.stringify(prior[i]) !== JSON.stringify(request.messages[i])) rewrittenIndexes.push(i);
            }
          }
          const rewrittenPrior = rewrittenIndexes.length;
          prevMessages = structuredClone(request.messages);
          calls.push({
            systemChars: systemText(request.system).length,
            toolsChars: JSON.stringify(request.tools ?? []).length,
            tools: request.tools?.length ?? 0,
            messagesChars: request.messages.reduce(
              (sum, m) => sum + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content).length),
              0,
            ),
            estimatedInputTokens: Math.ceil(promptChars(request) / 3),
            inputTokens: result.usage?.inputTokens ?? null,
            cacheRead: result.usage?.cacheReadTokens ?? null,
            outputTokens: result.usage?.outputTokens ?? null,
            prefixBroke: check.broke === undefined ? null : check.broke,
            rewrittenPrior,
            rewrittenIndexes,
          });
        }
        return result;
      };
      const started = Date.now();
      if (scenario.where === "routine") {
        const routine = await channelRoutine(f, { prompt: scenario.body });
        await fire(f, routine.id, new Date());
        await drainOutbox(f.db, f.handlers);
      } else {
        const channelId = scenario.where === "dm" ? dm.id : f.general.id;
        await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, {
          body: scenario.body,
        });
        await drainOutbox(f.db, f.handlers);
      }
      const ms = Date.now() - started;
      const judges: Record<string, number> = {};
      for (const call of f.judgeCalls) judges[call.kind] = (judges[call.kind] ?? 0) + 1;
      const sum = (pick: (c: CallMetric) => number | null) => calls.reduce((n, c) => n + (pick(c) ?? 0), 0);
      const msgs = await listMessages(f.db, f.owner.id, f.org.id, scenario.where === "dm" ? dm.id : f.general.id).catch(
        () => [],
      );
      results.push({
        id: scenario.id,
        calls,
        modelCalls: calls.length,
        judges,
        totalInputTokens: sum((c) => c.inputTokens),
        totalCacheRead: sum((c) => c.cacheRead),
        totalOutputTokens: sum((c) => c.outputTokens),
        totalEstimatedInputTokens: sum((c) => c.estimatedInputTokens),
        breaks: calls.filter((c) => c.prefixBroke !== null).length,
        rewrites: calls.reduce((n, c) => n + c.rewrittenPrior, 0),
        reply: (msgs.at(-1)?.body ?? "").slice(0, 160),
        ms,
      });
    } finally {
      await f.close();
    }
  }
  return results;
}

if (import.meta.main) {
  const results = await runBench({ real, model, effort, only });
  for (const m of results) {
    console.log(
      `${m.id}: ${m.modelCalls} calls · ~${m.totalEstimatedInputTokens} est input · ` +
        `${m.totalInputTokens} input/${m.totalCacheRead} cache/${m.totalOutputTokens} output · ` +
        `${m.breaks} prefix breaks · ${m.rewrites} rewritten · judges ${JSON.stringify(m.judges)} · ${m.ms} ms`,
    );
  }
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ model, real, effort, at: new Date().toISOString(), results }, null, 2));
    console.log(`report: ${out}`);
  }
}
