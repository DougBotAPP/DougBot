import { afterEach, expect, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import type { ModelRequest, SystemBlock, ToolSpec } from "@dougbot/providers";
import { drainOutbox, postPersonMessage } from "../src";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";
import { type Fixture, setup } from "./fixtures";

/**
 * ADR 0050, "Measure": every API brain call hashes its prompt-cache prefix segment by segment, and its
 * `model_call` step says whether it changed since the agent's call before it in the same conversation, and where.
 */

const tool = (name: string, description = `${name} tool`): ToolSpec => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
});

/** A request laid out as the engine builds it: rules, organization (breakpoint), agent, capabilities (breakpoint), then
 * what varies per trigger (skills), the history, and the per-turn notes after the trigger. */
function request(over: { model?: string; tools?: ToolSpec[]; org?: string; skills?: string; first?: string } = {}) {
  const system: SystemBlock[] = [
    { text: "# Conduct\nrules" },
    { text: over.org ?? "You work in Acme.", cache: true },
    { text: "You are Dev (@dev)." },
    { text: "# What you can do\n- search", cache: true },
    { text: over.skills ?? "# Skills\n- relatorios" },
    { text: "# Now\n10:00", after: true },
  ];
  return {
    model: over.model ?? "claude-sonnet-4-5",
    tools: over.tools ?? [{ ...tool("search_context"), stable: true }, tool("list_issues")],
    system,
    messages: [
      { role: "user" as const, content: over.first ?? "[Ana] oi" },
      { role: "assistant" as const, content: "Oi!" },
      { role: "user" as const, content: "[Ana] e agora?" },
    ],
    notes: { at: 2, text: "# This turn\n## Now\n10:00" },
  } satisfies Pick<ModelRequest, "model" | "system" | "messages" | "tools" | "notes">;
}

test("the same prefix twice: no break", () => {
  const a = prefixHashes(request());
  const b = prefixHashes(request());
  expect(prefixCheck(b, a)).toEqual({ hashes: a, changed: [], broke: null });
});

test("the per-turn notes and the trigger's own text are not part of the prefix segments", () => {
  const a = prefixHashes(request());
  const b = prefixHashes({ ...request(), notes: { at: 2, text: "# This turn\n## Now\n11:30" } });
  expect(prefixCheck(b, a).broke).toBeNull();
});

test("only the block that varies by trigger changed: the break is in the rest of the system", () => {
  const a = prefixHashes(request());
  const b = prefixHashes(request({ skills: "# Skills\n- relatorios\n- contratos" }));
  expect(prefixCheck(b, a)).toMatchObject({ changed: ["rest"], broke: "rest" });
});

test("each segment is named where it breaks, the first one sent first", () => {
  const a = prefixHashes(request());
  expect(prefixCheck(prefixHashes(request({ model: "claude-opus-4-5" })), a).broke).toBe("model");
  expect(
    prefixCheck(prefixHashes(request({ tools: [{ ...tool("search_context", "other"), stable: true }] })), a),
  ).toMatchObject({ changed: ["tools"], broke: "tools" });
  expect(prefixCheck(prefixHashes(request({ org: "You work in Beta." })), a).broke).toBe("system");
  expect(prefixCheck(prefixHashes(request({ first: "[Ana] olá" })), a)).toMatchObject({
    changed: ["first"],
    broke: "first",
  });
  // Two at once: the earlier one is where the cache ends, both are listed.
  expect(prefixCheck(prefixHashes(request({ org: "You work in Beta.", skills: "# Skills" })), a)).toMatchObject({
    changed: ["system", "rest"],
    broke: "system",
  });
});

test("a tool list in another order is the same prefix (the adapters sort it)", () => {
  const tools = [tool("b"), { ...tool("search_context"), stable: true }, tool("a")];
  const a = prefixHashes(request({ tools }));
  const b = prefixHashes(request({ tools: [...tools].reverse() }));
  expect(prefixCheck(b, a).broke).toBeNull();
});

test("nothing before to compare with: hashes only", () => {
  const a = prefixHashes(request());
  expect(prefixCheck(a)).toEqual({ hashes: a });
  expect(prefixCheck(a, { model: 1 } as never)).toEqual({ hashes: a });
});

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

test("engine: each model_call step says where the prefix broke since the agent's run before in the same place", async () => {
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  for (const body of ["@dev oi", "@dev e agora?", "@dev e depois?"]) {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, f.handlers);
  }
  const steps = await f.db
    .select({ data: schema.agentRunSteps.data, runId: schema.agentRunSteps.runId })
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.kind, "model_call"))
    .orderBy(asc(schema.agentRunSteps.createdAt));
  const prefixes = steps.map((s) => s.data.prefix as { hashes: Record<string, string>; broke?: string | null });
  expect(prefixes).toHaveLength(3);
  // The first run has nothing before it.
  expect(prefixes[0]?.broke).toBeUndefined();
  expect(Object.keys(prefixes[0]?.hashes ?? {}).sort()).toEqual(["first", "model", "rest", "system", "tools"]);
  // The second: its history starts with the first message, which the first run sent with its notes after it.
  expect(prefixes[1]?.broke).toBe("first");
  // The third sends the same prefix as the second.
  expect(prefixes[2]).toMatchObject({ changed: [], broke: null });
  // Kept on the run's transcript for the next run.
  const [run] = await f.db
    .select({ transcript: schema.agentRuns.transcript })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, steps[2]?.runId ?? ""));
  expect((run?.transcript as { prefix?: unknown } | undefined)?.prefix).toEqual(prefixes[2]?.hashes);
});
