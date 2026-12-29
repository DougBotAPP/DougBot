// bun packages/engine/eval/work-transition.ts [--one] [--cold] [--recover] [--sample]
// A short reply, followed by a request for a table in the same conversation.
// Scripted reader. Use only visible entries and check the saved file, including its scope.
import assert from "node:assert/strict";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { laidOut, systemText, textOf } from "@dougbot/providers";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createJobHandlers,
  drainOutbox,
  getArtifact,
  type HistoryPageResult,
  insertMessage,
  invokeToolForRun,
  mcpListing,
  postPersonMessage,
  systemWithConversation,
} from "../src";
import { enableCaches } from "../src/cache";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { turnsWorld } from "./turns";

type Kind = (typeof BRAIN_KINDS)[number];

export function deliveryCase(index: number, pages: number) {
  const en = index % 2 === 1;
  const start = 2400 + index * 1100;
  const columns = en ? ["Order", "Gate"] : ["Pedido", "Portão"];
  const keys = [`OT-${start + 97}`, `OT-${start + pages * 180 - 49}`];
  if (index % 3 === 0) keys.reverse();
  const value = (i: number) => (i === 97 ? "F7" : i === pages * 180 - 49 ? "D8" : "C4");
  const line = (i: number, gate = value(i)) =>
    en
      ? `Order OT-${start + i} | Gate ${gate} | North depot, first shift, dispatch confirmed.`
      : `Pedido OT-${start + i} | Portão ${gate} | Depósito Norte, primeiro turno, saída confirmada.`;
  const reports = Array.from({ length: pages }, (_, i) =>
    Array.from({ length: 180 }, (_, j) => line(i * 180 + j)).join("\n"),
  );
  // The correction names a different gate and the prefix lookalike is a different order.
  const update = en
    ? `Correction. Order OT-${start + 97} | Gate H9. Order OT-${start + 97}0 | Gate B1.`
    : `Retificação. Pedido OT-${start + 97} | Portão H9. Pedido OT-${start + 97}0 | Portão B1.`;
  const request = en
    ? `@dev Create a table in Drive with Order and Gate for ${keys.join(" and ")} in that order. Use the latest corrections.`
    : `@dev Crie uma tabela no Drive com Pedido e Portão de ${keys.join(" e ")}, nessa ordem. Use as correções mais recentes.`;
  const rows = keys.map((key) => [key, key === `OT-${start + 97}` ? "H9" : "D8"]);
  return { request, columns, keys, rows, reports, update };
}

type Options = { tokens?: (s: string) => number; recover?: boolean; sample?: boolean | "catalog" };

// For an offline choice test. Use one schema to isolate argument selection,
// or the complete listing to include tool choice. Never run a sampled call here.
function sampleRequest(
  messages: { role: string; content: string }[],
  tools: readonly { name: string; description?: string; inputSchema: unknown }[],
  sample: true | "catalog",
) {
  const tool = tools.find((t) => t.name === "create_artifact");
  assert.ok(tool);
  return {
    messages,
    tools: (sample === "catalog" ? tools : [tool]).map(({ name, description, inputSchema: parameters }) => ({
      type: "function",
      function: { name, description, parameters },
    })),
  };
}

export async function workTransition(
  kind: Kind,
  pages: number,
  { tokens, recover = false, sample = false }: Options = {},
) {
  let requestSample: ReturnType<typeof sampleRequest> | undefined;
  const example = deliveryCase(BRAIN_KINDS.indexOf(kind), pages);
  const { columns, keys, request, reports, update } = example;
  const title = "Expedição";
  let working = false;
  let ready = false;
  let prompt = "";
  let firstAt = 0;
  let sent = false;
  let listed = false;
  let rows: string[][] = [];
  const frames: string[] = [];
  const extra: string[] = [];
  const build = (text: string, names: string[]) => {
    if (!firstAt) {
      firstAt = performance.now();
      prompt = text;
    }
    listed = names.includes("create_artifact");
    const map = new Map<string, string>();
    for (const match of text.matchAll(/\b(OT-\d+) \| (?:Gate|Portão) ([A-Z]\d)\b/g))
      map.set(match[1] as string, match[2] as string);
    rows = keys.map((key) => [key, map.get(key) ?? "—"]);
    const complete = rows.every((r) => r[1] !== "—");
    if (!extra.length) ready = complete;
    if (!listed || !complete) return;
    sent = true;
    return { id: "table", name: "create_artifact", input: { kind: "table", columns, rows, title } };
  };
  const answer = () => (sent ? "Salvei a tabela." : "Faltam dados.");
  const f = await turnsWorld({
    reply: (raw) => {
      if (!working) return { chunks: ["Olá!"] };
      if (!prompt) {
        const req = laidOut(raw);
        if (sample)
          requestSample = sampleRequest(
            [
              { role: "system", content: systemText(req.system) },
              ...req.messages.map((m) => ({ role: m.role, content: textOf(m.content) })),
            ],
            req.tools ?? [],
            sample,
          );
        const call = build(
          [systemText(req.system), ...req.messages.map((m) => textOf(m.content))].join("\n"),
          req.tools?.map((t) => t.name) ?? [],
        );
        if (call) return { chunks: [], toolUses: [call] };
      }
      return { chunks: [answer()] };
    },
  });
  try {
    const { db, org, owner, agent, general } = f;
    const machineId = kind === "model" ? "" : await cliAgent(f, { brain: kind, brainFallback: false });
    const brain: Brain = {
      kind,
      async *run(turn) {
        if (!working) {
          yield { type: "done", text: "Olá!" };
          return;
        }
        const ctx = { machineId, orgId: org.id, agentId: agent.id, runId: turn.runId };
        const tools = mcpListing(await bridgeToolsFor(f.jobDeps, ctx));
        const text = computerPrompt(turn);
        frames.push(turn.system, turn.conversation ?? "", text, JSON.stringify(tools));
        const names = tools.map((t) => t.name);
        if (sample)
          requestSample = sampleRequest(
            [
              { role: "system", content: systemWithConversation(turn) },
              { role: "user", content: text },
            ],
            tools,
            sample,
          );
        let call = build(text, names);
        // A CLI can recover a missing order via the advertised discovery path.
        // Keep this separate from the check of the first request.
        if (!call && listed && recover && names.includes("tool_search") && names.includes("tool_call")) {
          const ask = async (name: string, input: Record<string, unknown>) => {
            const read = { id: `lookup_${extra.length}`, name, input };
            const { result } = await invokeToolForRun(f.jobDeps, ctx, read);
            assert.ok(!result.isError, result.content.slice(0, 200));
            extra.push(JSON.stringify(read), result.content);
            return JSON.parse(result.content);
          };
          const discovered: { name: string }[] = await ask("tool_search", { query: "history_search" });
          assert.ok(discovered.some((t) => t.name === "history_search"));
          const history = [];
          for (const [key, value] of rows) {
            if (value !== "—") continue;
            const page: HistoryPageResult = await ask("tool_call", {
              name: "history_search",
              arguments: { query: key },
            });
            assert.equal(page.order, "newest-first");
            history.push(...page.messages.reverse().map((m) => m.text));
          }
          call = build([text, ...history].join("\n"), names);
        }
        if (call) {
          const { result } = await invokeToolForRun(f.jobDeps, ctx, call);
          assert.ok(!result.isError, result.content.slice(0, 200));
        }
        yield { type: "done", text: answer() };
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(machineId ? { brains: { [kind]: () => brain } } : {}),
      machines: {
        status: async (id) =>
          statusOf(id, {
            orgId: org.id,
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    await postPersonMessage(f, owner.id, org.id, general.id, { body: "@dev oi!" });
    await drainOutbox(db, handlers);
    for (const body of [reports[0] as string, update, ...reports.slice(1)])
      await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "person", userId: owner.id },
        body,
      });
    await drainOutbox(db, handlers);
    working = true;
    const before = f.provider.calls.length;
    const start = performance.now();
    const msg = await postPersonMessage(f, owner.id, org.id, general.id, { body: request });
    const sql = await statementsDuring(() => drainOutbox(db, handlers));
    const elapsed = performance.now() - start;
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    assert.ok(run?.status === "done" && run.replyMessageId && prompt);
    if (!machineId) {
      const raw = f.provider.calls
        .slice(before)
        .find((c) => c.request.tools?.length && c.request.maxTokens > 0)?.request;
      assert.ok(raw);
      const req = laidOut(raw);
      frames.push(JSON.stringify(req.system), JSON.stringify(req.tools), JSON.stringify(req.messages));
    }
    const [saved] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.orgId, org.id));
    const file = saved && (await getArtifact(f.artifactDeps, { type: "person", userId: owner.id }, org.id, saved.id));
    if (sent) assert.ok(file?.content.kind === "table" && saved?.channelId === general.id);
    const correct =
      file?.content.kind === "table" &&
      JSON.stringify(file.content.rows) === JSON.stringify(example.rows) &&
      JSON.stringify(file.content.columns) === JSON.stringify(columns);
    return {
      kind,
      pages,
      ...(requestSample ? { sample: { kind, ...requestSample, expected: example.rows, columns } } : {}),
      ready,
      listed,
      sent,
      correct: !!correct,
      update: prompt.includes(update),
      requested: prompt.includes(request),
      indexed: prompt.includes(JSON.stringify({ columns, rows: example.rows })),
      rows,
      firstMs: firstAt - start,
      elapsed,
      queries: sql.length,
      priorReads: sql.filter((s) => s.includes('"previous_run"')).length,
      chars: frames.join("").length,
      lookups: extra.length / 2,
      extra: tokens ? extra.reduce((n, s) => n + tokens(s), 0) : undefined,
      input: tokens ? frames.reduce((n, s) => n + tokens(s), 0) : undefined,
    };
  } finally {
    await f.close();
  }
}
if (import.meta.main) {
  if (!Bun.argv.includes("--cold")) enableCaches();
  for (const kind of Bun.argv.includes("--one") ? BRAIN_KINDS.slice(0, 2) : BRAIN_KINDS)
    for (const pages of [1, 4])
      console.log(
        "@transition",
        JSON.stringify(
          await workTransition(kind, pages, {
            recover: Bun.argv.includes("--recover"),
            sample: Bun.argv.includes("--sample-catalog") ? "catalog" : Bun.argv.includes("--sample"),
          }),
        ),
      );
}
