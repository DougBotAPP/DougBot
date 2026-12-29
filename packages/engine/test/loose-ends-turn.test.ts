import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type BrainEvent,
  type BrainTurn,
  createJobHandlers,
  drainOutbox,
  FOLLOW_UP_JOB,
  type JobDeps,
  keepPromise,
  pendingReturns,
} from "../src";
import { computerPrompt } from "../src/brains/prompt";
import { advance, decideTurnEnd, type TurnEnd, UNBACKED_NUDGE } from "../src/continuation";
import { ANSWER_LOOKS_MAX, FOLLOW_THROUGH_NUDGE, FOLLOW_THROUGH_NUDGE_DM } from "../src/follow-through";
import { INSTINCT_NUDGE, setInstinctMode } from "../src/instinct";
import type { LooseEnd } from "../src/loose-ends";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * How a turn no judge reads ends (docs/adr/doug-0235-loose-ends-read-in-code.md): the run goes on once with what it left
 * undone, a promise with a time or waiting on somebody's answer gets its return, and a finished reply ends it as before.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const end = (loose: LooseEnd | null, over: Partial<TurnEnd> = {}): TurnEnd => ({
  state: { count: 0 },
  kind: "conversation",
  executed: 0,
  bound: null,
  quiet: false,
  decided: null,
  unanswered: false,
  unreached: "",
  judged: "Vou conferir e te aviso.",
  mission: false,
  wakesLater: async () => false,
  loose: async () => loose,
  verdict: null,
  ...over,
});

describe("the decision", () => {
  test("each is sent back once, told what is missing; the same again goes out", async () => {
    const nudges: Record<LooseEnd, string> = {
      promise: FOLLOW_THROUGH_NUDGE,
      leave: INSTINCT_NUDGE,
      untried: "You ended saying you couldn't",
      unbacked: UNBACKED_NUDGE,
    };
    for (const kind of Object.keys(nudges) as LooseEnd[]) {
      const d = await decideTurnEnd(end(kind));
      expect(d).toMatchObject({ outcome: "continue", rule: kind, byCode: true });
      expect(d.nudge).toContain(nudges[kind]);
      // Nothing judged it: what reads the verdict elsewhere (missions, learning) sees none.
      expect(d.verdict).toBeUndefined();
      const state = advance({ count: 0 }, d, 0);
      expect(state).toMatchObject({ count: 1, coded: [kind] });
      expect(await decideTurnEnd(end(kind, { state, executed: 3 }))).toEqual({ outcome: "done", rule: "no_judge" });
    }
  });

  test("a reply that leaves nothing open ends the turn, and a reading that fails too", async () => {
    expect(await decideTurnEnd(end(null))).toEqual({ outcome: "done", rule: "no_judge" });
    const broken = end("promise", {
      loose: async () => {
        throw new Error("steps unreadable");
      },
    });
    expect(await decideTurnEnd(broken)).toEqual({ outcome: "done", rule: "no_judge" });
  });

  test("a promise something keeps waits on it: its own return, another's, or the one the server sets", async () => {
    const waits = (over: Partial<TurnEnd>) => decideTurnEnd(end("promise", over));
    expect(await waits({ wakesLater: async () => true })).toMatchObject({ outcome: "waiting", rule: "wakes_later" });
    expect(await waits({ comesBack: async () => true })).toMatchObject({ outcome: "waiting", rule: "comes_back" });
    expect(await waits({ keepPromise: async () => true })).toMatchObject({ outcome: "waiting", rule: "promise_kept" });
    // Between agents nobody reads a return: its answer goes back, so it does the work now.
    const between = await waits({ kind: "agents_dm", keepPromise: async () => true, comesBack: async () => true });
    expect(between).toMatchObject({ outcome: "continue", rule: "promise", nudge: FOLLOW_THROUGH_NUDGE_DM });
  });

  test("sent back already, or with no nudge left, a time it guessed becomes its return", async () => {
    const asked: boolean[] = [];
    const keep = async (again: boolean) => {
      asked.push(again);
      return again;
    };
    expect(await decideTurnEnd(end("promise", { keepPromise: keep }))).toMatchObject({ outcome: "continue" });
    const again = end("promise", { keepPromise: keep, state: { count: 1, coded: ["promise"] }, executed: 2 });
    expect(await decideTurnEnd(again)).toMatchObject({ outcome: "waiting", rule: "promise_kept" });
    const spent = end("promise", { keepPromise: keep, state: { count: 6 } });
    expect(await decideTurnEnd(spent)).toMatchObject({ outcome: "waiting", rule: "promise_kept" });
    expect(asked).toEqual([false, true, true]);
  });

  test("never past a bound, on a quiet turn or with nothing said", async () => {
    expect(await decideTurnEnd(end("promise", { bound: "stuck" }))).toEqual({ outcome: "done", rule: "stuck" });
    expect(await decideTurnEnd(end("promise", { quiet: true }))).toEqual({ outcome: "done", rule: "quiet" });
    expect(await decideTurnEnd(end("promise", { judged: "" }))).toEqual({ outcome: "done", rule: "no_judge" });
  });

  test("where a judge reads it, a promise with a time is kept by the server instead of a nudge", async () => {
    const judged = (over: Partial<TurnEnd>) => end(null, { loose: null, verdict: async () => "continue", ...over });
    expect(await decideTurnEnd(judged({ keepPromise: async () => true }))).toMatchObject({
      outcome: "waiting",
      rule: "promise_kept",
      verdict: "continue",
    });
    expect(await decideTurnEnd(judged({ keepPromise: async () => false }))).toMatchObject({
      outcome: "continue",
      rule: "promise",
    });
  });
});

// ── End to end, on a CLI session ─────────────────────────────────────────────

const ran = (command = "bun run lint"): BrainEvent => ({
  type: "tool_call",
  id: `t-${command}`,
  name: "Bash",
  input: { command },
  executed: { content: "ok" },
});
const said = (text: string): BrainEvent => ({ type: "done", text });

/** The agent as a CLI session answering `body` with `script`, its judge ready to nudge if anything asked it. */
async function cli(
  body: string,
  script: (n: number, turn: BrainTurn) => BrainEvent[],
  o: { before?: (fx: Fixture) => Promise<unknown>; deps?: Partial<JobDeps> } = {},
) {
  f = await setup({ judge: (kind) => (kind === "follow_through" ? "continue" : undefined) });
  const fx = f;
  await cliAgent(fx);
  await o.before?.(fx);
  // What the CLI reads each turn, as the runner sends it.
  const prompts: string[] = [];
  const { brain } = scriptedCli((n, turn) => {
    prompts.push(computerPrompt(turn));
    return script(n, turn);
  });
  const handlers = createJobHandlers({
    ...fx.jobDeps,
    looseEndsPolicing: true,
    ...o.deps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  await post(fx, body);
  await drainOutbox(fx.db, handlers);
  return { prompts, handlers, ...(await outcome(fx)) };
}

async function outcome(fx: Fixture) {
  const steps = await fx.db.select().from(schema.agentRunSteps);
  const messages = await fx.db.select().from(schema.messages).orderBy(schema.messages.createdAt);
  return {
    judged: (fx.context.judge as unknown as { calls: { kind: string }[] }).calls.filter(
      (c) => c.kind === "follow_through",
    ).length,
    nudged: steps.flatMap((s) => (typeof s.data.nudged === "string" ? [s.data.nudged] : [])),
    rules: steps.flatMap((s) => {
      const rule = (s.data.continuation as { rule?: string } | undefined)?.rule;
      return rule ? [rule] : [];
    }),
    posts: messages.filter((m) => m.authorType === "agent" && !m.meta.notice).map((m) => m.body),
    returns: messages
      .map((m) => m.meta.notice as { kind?: string; text?: string; refs?: Record<string, string> } | undefined)
      .filter((n) => n?.kind === "follow_up" && !n.refs?.wake),
  };
}

/** The next return's time comes. */
async function comesDue(fx: Fixture, handlers: ReturnType<typeof createJobHandlers>) {
  await fx.db.update(schema.outbox).set({ nextAttemptAt: new Date() }).where(eq(schema.outbox.kind, FOLLOW_UP_JOB));
  await drainOutbox(fx.db, handlers);
}

describe("a CLI session's turn", () => {
  test("a promise nobody would keep: the same run goes on and does it, with no judge", async () => {
    const r = await cli("@dev arruma o lint", (n) => [
      ran(),
      said(n === 0 ? "Rodei o lint; vou corrigir agora." : "Corrigido: 3 avisos a menos."),
    ]);
    expect(r.posts).toEqual(["Rodei o lint; vou corrigir agora.", "Corrigido: 3 avisos a menos."]);
    expect(r).toMatchObject({ judged: 0, nudged: ["promise"], returns: [] });
    expect(r.prompts.length).toBe(2);
    expect(r.prompts[1]).toContain("You ended saying you would do more");
    const runs = await f.db.select().from(schema.agentRuns);
    expect(runs.map((x) => x.status)).toEqual(["done"]);
  });

  test("a finished reply ends in one turn: nothing judged, nudged or set", async () => {
    const r = await cli("@dev arruma o lint", () => [ran(), said("Corrigido: 3 avisos a menos, os testes passam.")]);
    expect(r.prompts.length).toBe(1);
    expect(r).toMatchObject({ judged: 0, nudged: [], returns: [], rules: ["no_judge"] });
  });

  test("a time given: its return is set, shown in its own words, and it comes back then", async () => {
    const r = await cli("@dev como estão as vendas?", (n) => [
      ran("vendas"),
      said(n === 0 ? "O relatório de hoje ainda não fechou. Em 2 horas te mando os números." : "Fechou: 42 vendas."),
    ]);
    // One turn: no nudge spent on what can only be done later.
    expect(r.prompts.length).toBe(1);
    expect(r).toMatchObject({ nudged: [], rules: ["promise_kept"] });
    const [due] = await pendingReturns(f.db, f.owner.id, f.org.id);
    expect(due?.about).toBe("Em 2 horas te mando os números");
    const ahead = Date.parse(due?.at ?? "") - Date.now();
    expect(Math.round(ahead / 60_000)).toBe(120);

    await comesDue(f, r.handlers);
    const after = await outcome(f);
    expect(r.prompts.length).toBe(2);
    expect(r.prompts[1]).toContain("Em 2 horas te mando os números.");
    expect(after.posts.at(-1)).toBe("Fechou: 42 vendas.");
    expect(await pendingReturns(f.db, f.owner.id, f.org.id)).toEqual([]);
  });

  test("waiting on somebody's answer: it looks for it by itself, silent while there is no news, a few times at most", async () => {
    const waiting = "Perguntei para a Ana. Assim que ela responder, te aviso.";
    const r = await cli("@dev pergunta pra Ana o prazo", (n) => [ran(`look ${n}`), said(waiting)]);
    expect(r.prompts.length).toBe(1);
    expect(r.rules).toEqual(["promise_kept"]);
    expect(r.returns[0]?.refs).toMatchObject({ waits: "answer", looks: "1", state: "pending" });

    for (let look = 1; look < ANSWER_LOOKS_MAX; look++) await comesDue(f, r.handlers);
    expect(r.prompts[1]).toContain("Look for it now where it would come");
    expect(r.prompts[1]).toContain("No answer yet and nothing changed for the people here");
    expect((await outcome(f)).returns.map((n) => n?.refs?.looks)).toEqual(["1", "2", "3"]);
    // The last look: the server sets no other. It is told once to finish what it can, and stops there.
    await comesDue(f, r.handlers);
    const last = await outcome(f);
    expect(last.returns.length).toBe(ANSWER_LOOKS_MAX);
    expect(last.nudged).toEqual(["promise"]);
    expect(await pendingReturns(f.db, f.owner.id, f.org.id)).toEqual([]);
  });

  test("leave for what was just asked is never posted: it does it", async () => {
    const r = await cli("@dev monta a planilha de vendas da semana", (n) => [
      said(n === 0 ? "Quer que eu monte a planilha de vendas da semana?" : "Pronto: a planilha está no Drive."),
    ]);
    expect(r).toMatchObject({ judged: 0, nudged: ["leave"], posts: ["Pronto: a planilha está no Drive."] });
  });

  test("instinct mode off, or an agent set to always ask: the question is theirs", async () => {
    const question = "Quer que eu monte a planilha de vendas da semana?";
    const off = await cli("@dev monta a planilha de vendas da semana", () => [said(question)], {
      before: (fx) => setInstinctMode(fx.db, fx.owner.id, fx.org.id, false),
    });
    expect(off).toMatchObject({ nudged: [], posts: [question] });
    await f.close();
    const always = await cli("@dev monta a planilha de vendas da semana", () => [said(question)], {
      before: (fx) =>
        fx.db.update(schema.agents).set({ approvalsLevel: "always" }).where(eq(schema.agents.id, fx.agent.id)),
    });
    expect(always).toMatchObject({ nudged: [], posts: [question] });
  });

  test("giving up with nothing tried is never posted: it tries", async () => {
    const r = await cli("@dev abre o site da padaria e vê o horário", (n) =>
      n === 0 ? [said("Não consigo acessar sites.")] : [ran("curl"), said("Abre às 7h e fecha às 20h.")],
    );
    expect(r).toMatchObject({ judged: 0, nudged: ["untried"], posts: ["Abre às 7h e fecha às 20h."] });
  });

  test("an act it says it did with no call that could: never posted, it does it", async () => {
    const r = await cli("@dev cria uma tarefa para revisar o contrato", (n) =>
      n === 0
        ? [said("Criei a tarefa para revisar o contrato.")]
        : [ran("task"), said("Pronto, a tarefa está na lista.")],
    );
    expect(r).toMatchObject({ judged: 0, nudged: ["unbacked"], posts: ["Pronto, a tarefa está na lista."] });
  });

  test("the operator's switch for conduct nudges turns this reading off too", async () => {
    const r = await cli("@dev arruma o lint", () => [ran(), said("Rodei o lint; vou corrigir agora.")], {
      deps: { conductJudges: false },
    });
    expect(r.prompts.length).toBe(1);
    expect(r).toMatchObject({ nudged: [], returns: [] });
  });
});

describe("an install with no judge", () => {
  test("a model's promise is kept too", async () => {
    f = await setup({
      reply: (_request, call) => ({ chunks: [call === 1 ? "Vou conferir os pedidos agora." : "São 42 pedidos."] }),
    });
    await post(f, "@dev quantos pedidos hoje?");
    const { judge: _, ...context } = f.context;
    await drainOutbox(f.db, createJobHandlers({ ...f.jobDeps, context }));
    const r = await outcomeWithoutJudge(f);
    expect(r).toEqual({ nudged: ["promise"], posts: ["Vou conferir os pedidos agora.", "São 42 pedidos."] });
  });

  const outcomeWithoutJudge = async (fx: Fixture) => {
    const steps = await fx.db.select().from(schema.agentRunSteps);
    const messages = await fx.db.select().from(schema.messages).orderBy(schema.messages.createdAt);
    return {
      nudged: steps.flatMap((s) => (typeof s.data.nudged === "string" ? [s.data.nudged] : [])),
      posts: messages.filter((m) => m.authorType === "agent" && !m.meta.notice).map((m) => m.body),
    };
  };
});

describe("the return the server sets", () => {
  /** A run of the agent in the channel, ended, to set a return from. */
  async function ended() {
    f = await setup({ reply: () => ({ chunks: ["Feito."] }) });
    await post(f, "@dev oi, tudo certo com o site?");
    await drainOutbox(f.db, f.handlers);
    const [run] = await f.db.select().from(schema.agentRuns);
    if (!run) throw new Error("no run");
    return run;
  }
  const deps = () => ({ db: f.db, pubsub: f.pubsub });
  const promise = "Em 5 horas te aviso.";

  test("a routine of the agent that runs there around then keeps the promise already", async () => {
    const run = await ended();
    const now = new Date();
    const at = new Date(now.getTime() + 20 * 60 * 60_000);
    await f.db.insert(schema.routines).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      createdByUserId: f.owner.id,
      name: "Vendas",
      prompt: "Vendas do dia",
      triggerType: "schedule",
      target: { type: "conversation", channelId: run.channelId, threadId: null },
      active: true,
      nextRunAt: at,
    });
    expect(await keepPromise(deps(), run, "Em 20 horas te mando os números.", false, now)).toBe(true);
    expect(await pendingReturns(f.db, f.owner.id, f.org.id)).toEqual([]);
    // Another moment: the routine doesn't keep it.
    expect(await keepPromise(deps(), run, "Em 2 horas te mando os números.", false, now)).toBe(true);
    expect((await pendingReturns(f.db, f.owner.id, f.org.id)).length).toBe(1);
  });

  test("none for work it can do now, unless it was told so already; none in background work", async () => {
    const run = await ended();
    expect(await keepPromise(deps(), run, "Vou montar a planilha e te aviso.", false)).toBe(false);
    expect(await keepPromise(deps(), run, "Em 10 minutos te mando a planilha.", false)).toBe(false);
    expect(await keepPromise(deps(), { ...run, background: true }, promise, false)).toBe(false);
    expect(await keepPromise(deps(), { ...run, workId: Bun.randomUUIDv7() }, promise, false)).toBe(false);
    expect(await pendingReturns(f.db, f.owner.id, f.org.id)).toEqual([]);
    expect(await keepPromise(deps(), run, "Em 10 minutos te mando a planilha.", true)).toBe(true);
    expect((await pendingReturns(f.db, f.owner.id, f.org.id)).length).toBe(1);
  });

  test("the limits of follow_up hold: two per run", async () => {
    const run = await ended();
    const twice = [await keepPromise(deps(), run, promise, false), await keepPromise(deps(), run, promise, false)];
    expect(twice).toEqual([true, true]);
    expect(await keepPromise(deps(), run, promise, false)).toBe(false);
  });
});
