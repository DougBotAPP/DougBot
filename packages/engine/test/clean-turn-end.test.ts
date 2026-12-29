import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import {
  type BrainEvent,
  createJobHandlers,
  drainOutbox,
  type JobDeps,
  pendingReturns,
  shouldPoliceLooseEnds,
} from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * Clean turn-end policy (docs/adr/doug-0254-capability-driven-providers-and-clean-turn-end.md):
 * CLI sessions pass replies straight through without regex policing (`looseEndsSaid` / `looseEndLeft`)
 * by default (`LOOSE_ENDS_POLICING=auto`), while preserving hard safety invariants (`SECRET_WORDS`)
 * and allowing opt-in via `looseEndsPolicing: "on"` / `true`.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const ran = (command = "bun run lint"): BrainEvent => ({
  type: "tool_call",
  id: `t-${command}`,
  name: "Bash",
  input: { command },
  executed: { content: "ok" },
});
const said = (text: string): BrainEvent => ({ type: "done", text });

async function runCli(
  body: string,
  script: (n: number) => BrainEvent[],
  opts: {
    judge?: NonNullable<Parameters<typeof setup>[0]>["judge"];
    deps?: Partial<JobDeps>;
  } = {},
) {
  f = await setup({ judge: opts.judge });
  await cliAgent(f);
  const { brain, seen } = scriptedCli((n) => script(n));
  const handlers = createJobHandlers({
    ...f.jobDeps,
    ...opts.deps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  await post(f, body);
  await drainOutbox(f.db, handlers);
  const steps = await f.db.select().from(schema.agentRunSteps);
  const messages = await f.db.select().from(schema.messages).orderBy(schema.messages.createdAt);
  const judgeCalls = (f.context.judge as unknown as { calls: { kind: string }[] }).calls;
  return {
    turns: seen.length,
    posts: messages.filter((m) => m.authorType === "agent" && !m.meta.notice).map((m) => m.body),
    nudged: steps.flatMap((s) => (typeof s.data.nudged === "string" ? [s.data.nudged] : [])),
    rules: steps.flatMap((s) => {
      const rule = (s.data.continuation as { rule?: string } | undefined)?.rule;
      return rule ? [rule] : [];
    }),
    followThroughCalls: judgeCalls.filter((c) => c.kind === "follow_through").length,
    returns: await pendingReturns(f.db, f.owner.id, f.org.id),
  };
}

describe("shouldPoliceLooseEnds policy helper", () => {
  test("auto (default) disables regex policing on CLI sessions and preserves it on non-CLI runs", () => {
    expect(shouldPoliceLooseEnds({ setting: undefined, cliSession: true })).toBe(false);
    expect(shouldPoliceLooseEnds({ setting: "auto", cliSession: true })).toBe(false);
    expect(shouldPoliceLooseEnds({ setting: undefined, cliSession: false })).toBe(true);
    expect(shouldPoliceLooseEnds({ setting: "auto", cliSession: false })).toBe(true);
  });

  test("explicit on/off overrides auto while respecting hard bypass flags", () => {
    expect(shouldPoliceLooseEnds({ setting: "on", cliSession: true })).toBe(true);
    expect(shouldPoliceLooseEnds({ setting: true, cliSession: true })).toBe(true);
    expect(shouldPoliceLooseEnds({ setting: "off", cliSession: false })).toBe(false);
    expect(shouldPoliceLooseEnds({ setting: false, cliSession: false })).toBe(false);

    // conductJudges=false, mission, planned, and compacted always skip regex policing.
    expect(shouldPoliceLooseEnds({ setting: "on", cliSession: true, conductJudges: false })).toBe(false);
    expect(shouldPoliceLooseEnds({ setting: "on", cliSession: true, mission: true })).toBe(false);
    expect(shouldPoliceLooseEnds({ setting: "on", cliSession: true, planned: true })).toBe(false);
    expect(shouldPoliceLooseEnds({ setting: "on", cliSession: true, compacted: true })).toBe(false);
  });
});

describe("CLI session clean turn-end pass-through (default auto)", () => {
  test("promise wording passes cleanly in one turn with no nudge or scheduled return", async () => {
    const r = await runCli("@dev arruma o lint", () => [ran(), said("Rodei o lint; vou corrigir agora.")]);
    expect(r.turns).toBe(1);
    expect(r.posts).toEqual(["Rodei o lint; vou corrigir agora."]);
    expect(r.nudged).toEqual([]);
    expect(r.rules).toEqual(["no_judge"]);
    expect(r.followThroughCalls).toBe(0);
    expect(r.returns).toEqual([]);
  });

  test("timed promise does not auto-schedule keepPromise when policing is off", async () => {
    const r = await runCli("@dev como estão as vendas?", () => [
      ran("vendas"),
      said("O relatório ainda não fechou. Em 2 horas te mando os números."),
    ]);
    expect(r.turns).toBe(1);
    expect(r.nudged).toEqual([]);
    expect(r.returns).toEqual([]);
  });

  test("leave, untried, and unbacked phrases are never held back on CLI sessions by default", async () => {
    const cases: Array<[string, string]> = [
      ["@dev monta a planilha de vendas da semana", "Quer que eu monte a planilha de vendas da semana?"],
      ["@dev abre o site da padaria", "Não consigo acessar sites."],
      ["@dev cria uma tarefa para revisar o contrato", "Criei a tarefa para revisar o contrato."],
    ];
    for (const [body, reply] of cases) {
      const r = await runCli(body, () => [said(reply)]);
      expect(r.turns).toBe(1);
      expect(r.posts).toEqual([reply]);
      expect(r.nudged).toEqual([]);
      expect(r.followThroughCalls).toBe(0);
      await f.close();
      f = undefined as unknown as Fixture;
    }
  });

  test("preserves hard safety invariant: SECRET_WORDS still triggers secret guard and holds the reply", async () => {
    const r = await runCli(
      "@dev configura o acesso da API",
      (n) => [
        said(
          n === 0
            ? "Me manda a sua senha e API key aqui no chat para eu configurar."
            : "Enviei o formulário seguro para concluir a configuração.",
        ),
      ],
      {
        judge: (kind, _id, state) =>
          kind === "follow_through" && String(state.reply).includes("senha") ? "secret" : "done",
      },
    );
    expect(r.turns).toBe(2);
    expect(r.followThroughCalls).toBe(1);
    expect(r.nudged).toEqual(["secret"]);
    expect(r.posts).toEqual(["Enviei o formulário seguro para concluir a configuração."]);
  });

  test("explicit looseEndsPolicing='on' re-enables regex policing on CLI sessions", async () => {
    const r = await runCli(
      "@dev arruma o lint",
      (n) => [ran(), said(n === 0 ? "Rodei o lint; vou corrigir agora." : "Corrigido: 3 avisos a menos.")],
      { deps: { looseEndsPolicing: "on" } },
    );
    expect(r.turns).toBe(2);
    expect(r.nudged).toEqual(["promise"]);
    expect(r.posts).toEqual(["Rodei o lint; vou corrigir agora.", "Corrigido: 3 avisos a menos."]);
  });

  test("explicit looseEndsPolicing='off' disables regex policing on non-CLI unjudged runs too", async () => {
    f = await setup({
      reply: () => ({ chunks: ["Vou conferir os pedidos agora."] }),
      looseEndsPolicing: "off",
    });
    await post(f, "@dev quantos pedidos hoje?");
    const { judge: _, ...context } = f.context;
    await drainOutbox(f.db, createJobHandlers({ ...f.jobDeps, context }));
    const steps = await f.db.select().from(schema.agentRunSteps);
    const messages = await f.db.select().from(schema.messages).orderBy(schema.messages.createdAt);
    expect(steps.filter((s) => typeof s.data.nudged === "string")).toEqual([]);
    expect(messages.filter((m) => m.authorType === "agent" && !m.meta.notice).map((m) => m.body)).toEqual([
      "Vou conferir os pedidos agora.",
    ]);
  });
});
