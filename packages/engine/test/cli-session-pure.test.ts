import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { type BrainEvent, createJobHandlers, drainOutbox } from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * "Intelligent, pure, proactive" (docs/adr/doug-0068-agent-as-cli-session.md): a CLI session's own loop decides when
 * its turn is done; no judge nudges it on, the code's bounds stay. A promise nobody would keep is one of them
 * (docs/adr/doug-0235-loose-ends-read-in-code.md).
 */

let f: Fixture;
afterEach(() => f?.close());

const run = async (cliSession: boolean, reply = "Rodei o lint; vou corrigir agora.", looseEndsPolicing?: boolean) => {
  f = await setup({
    judge: (kind, _id, state) =>
      kind === "follow_through" ? (String(state.reply).includes("vou ") ? "continue" : "done") : undefined,
  });
  await cliAgent(f, { cliSession });
  const ran: BrainEvent = {
    type: "tool_call",
    id: "t1",
    name: "Bash",
    input: { command: "bun run lint" },
    executed: { content: "ok" },
  };
  const { brain, seen } = scriptedCli((n) => [ran, { type: "done", text: n === 0 ? reply : "Corrigido." }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    ...(looseEndsPolicing !== undefined ? { looseEndsPolicing } : {}),
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  await post(f, "@dev arruma o lint");
  await drainOutbox(f.db, handlers);
  const judged = (f.context.judge as unknown as { calls: { kind: string }[] }).calls.filter(
    (c) => c.kind === "follow_through",
  );
  const nudged = (await f.db.select().from(schema.agentRunSteps)).filter((s) => typeof s.data.nudged === "string");
  return { turns: seen.length, judged: judged.length, nudged: nudged.length };
};

test("on: the CLI's reply ends the run, never judged nor nudged", async () => {
  expect(await run(true, "Rodei o lint: nenhum aviso.")).toEqual({ turns: 1, judged: 0, nudged: 0 });
});

test("on: default clean turn-end lets CLI replies pass without regex policing", async () => {
  expect(await run(true)).toEqual({ turns: 1, judged: 0, nudged: 0 });
});

test("on (opt-in looseEndsPolicing): a promise nobody would keep goes on once, by code and never judged", async () => {
  expect(await run(true, "Rodei o lint; vou corrigir agora.", true)).toEqual({ turns: 2, judged: 0, nudged: 1 });
});

test("off: the follow-through judge nudges a promise on, as before", async () => {
  const off = await run(false);
  expect(off.turns).toBe(2);
  expect(off.judged).toBeGreaterThan(0);
  expect(off.nudged).toBe(1);
});
