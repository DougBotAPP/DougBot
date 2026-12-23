/**
 * The three ways of answering a case that the benchmark compares:
 *
 * - A, "opus": every message to Opus with its tools, the way Doug runs today.
 * - B, "auto": production's "Automático" (`chooseAutoModel`): Jev picks the tier and effort, the run thinks with
 *   Haiku, Sonnet or Opus.
 * - C, "smart": a front model answers people fast and never works; Jev routes each message (a conversation, simple
 *   work, hard work, complex work); work goes to Sonnet or Opus with a task card made of the person's own words; complex
 *   work is planned by Fable (never executed by it), its parts run in parallel and Sonnet joins them.
 *
 * And A at each reasoning effort (`low`, `medium`, `high`): what "Automático" thinks with on a computer
 * (docs/adr/doug-0093-stable-cli-session.md).
 */
import { chooseAutoModel } from "../../src/auto-model";
import type { Judge } from "../../src/judge";
import type { RoutingCase } from "./cases";
import { type ClaudeAlias, type CliResult, type Effort, runAgy, runClaude } from "./cli";

export type ConfigId = "A" | "B" | "C" | "D" | Effort;
export const CONFIG_NAMES: Record<ConfigId, string> = {
  A: "Só Opus",
  B: "Automático (Claude)",
  C: "Smart, Gemini na frente",
  D: "Smart, Haiku na frente",
  low: "Só Opus, esforço baixo",
  medium: "Só Opus, esforço médio",
  high: "Só Opus, esforço alto",
};

export interface Step {
  name: string;
  model: string;
  ms: number;
  firstTextMs: number | null;
  costUsd: number;
  /** All the model wrote, its thinking included: most of the wait. */
  outputTokens?: number;
  ok: boolean;
  error?: string;
  tools: string[];
}

export interface Answer {
  /** The first words the person sees, from the message (ms). */
  firstMs: number | null;
  /** The delivery (ms). */
  doneMs: number;
  /** The quick line before the work (C), when there was one. */
  ack?: string;
  text: string;
  costUsd: number;
  route?: string;
  steps: Step[];
  ok: boolean;
  error?: string;
}

export interface Env {
  judge: Judge;
  frontModel: string;
}

const PERSONA = [
  "Você é o Doug, o braço direito de uma pequena agência de marketing brasileira.",
  "Fale em português do Brasil, direto e simpático, como num chat de trabalho.",
  "Quando pedirem um trabalho, faça-o por completo e entregue o resultado pronto na sua resposta.",
  "Para código, trabalhe nos arquivos desta pasta e rode os testes com `bun test`.",
  "Não faça perguntas de volta: decida com bom senso e diga em uma linha o que assumiu.",
].join(" ");

/** The message as every configuration reads it, with what was said before. */
export function conversation(c: RoutingCase): string {
  if (!c.prior?.length) return c.message;
  return `# Conversa até aqui\n${c.prior.join("\n")}\n\n# Nova mensagem da pessoa\n${c.message}`;
}

const stepOf = (name: string, model: string, r: CliResult): Step => ({
  name,
  model,
  ms: Math.round(r.totalMs),
  firstTextMs: r.firstTextMs === null ? null : Math.round(r.firstTextMs),
  costUsd: r.costUsd,
  outputTokens: r.tokens.output,
  ok: r.ok,
  error: r.error,
  tools: r.tools,
});

// A: Opus for everything, at the CLI's own effort or a given one.
async function answerOpus(c: RoutingCase, cwd: string, effort?: Effort): Promise<Answer> {
  const r = await runClaude({ prompt: conversation(c), model: "opus", effort, cwd, tools: "work", system: PERSONA });
  return {
    firstMs: r.firstTextMs,
    doneMs: r.totalMs,
    text: r.text,
    costUsd: r.costUsd,
    steps: [stepOf("executa", "opus", r)],
    ok: r.ok,
    error: r.error,
  };
}

// B: production's Automático.
const TIER_ALIAS = { small: "haiku", medium: "sonnet", large: "opus" } as const;

async function answerAuto(c: RoutingCase, cwd: string, env: Env): Promise<Answer> {
  const t0 = performance.now();
  const choice = await chooseAutoModel(env.judge, {
    orgId: "bench",
    agent: { name: "Doug", role: "Braço direito da agência", instructions: PERSONA },
    message: c.message,
    recent: c.prior ?? [],
    routine: false,
    mission: false,
    computer: true,
    tools: true,
  });
  const routeMs = performance.now() - t0;
  const model = TIER_ALIAS[choice.tier];
  const r = await runClaude({
    prompt: conversation(c),
    model,
    effort: choice.effort,
    cwd,
    tools: "work",
    system: PERSONA,
  });
  return {
    firstMs: r.firstTextMs === null ? null : routeMs + r.firstTextMs,
    doneMs: routeMs + r.totalMs,
    text: r.text,
    costUsd: r.costUsd,
    route: `${choice.tier}/${choice.effort} (${choice.source})`,
    steps: [
      { name: "jev", model: "jev", ms: Math.round(routeMs), firstTextMs: null, costUsd: 0, ok: true, tools: [] },
      stepOf("executa", `${model}/${choice.effort}`, r),
    ],
    ok: r.ok,
    error: r.error,
  };
}

// C: front, Jev, executors, Fable for complex work.
export type Route = "conversa" | "simples" | "dificil" | "complexa";

export async function smartRoute(judge: Judge, c: RoutingCase): Promise<{ route: Route; p?: number }> {
  try {
    const answers = await judge.ask({
      orgId: "bench",
      kind: "smart_route",
      timeoutMs: 4000,
      state: { recent: c.prior ?? [], message: c.message },
      questions: {
        route: {
          type: "choice",
          instructions:
            "A person wrote `message` to their team's AI assistant (`recent` is what was said before). What does it need?",
          criteria: {
            conversa:
              "Only a conversational reply: a greeting, thanks, an opinion, advice or a quick answer from general knowledge in a few lines. No looking things up, no files, no document or deliverable.",
            simples:
              "One ordinary piece of work: an email, a short document, a summary of text it was given, a quick explanation of a file, a small and obvious code fix.",
            dificil:
              "One piece of work that needs strong reasoning or care: research that compares current sources on the web, a bug or a feature with tests, an analysis of numbers, a careful plan.",
            complexa:
              "Several distinct deliverables in one request, or a project with parts that can be done separately and joined at the end.",
          },
        },
      },
    });
    const route = answers.route?.choice as Route | undefined;
    if (route && ["conversa", "simples", "dificil", "complexa"].includes(route)) {
      return { route, p: answers.route?.probabilities?.[route] };
    }
  } catch {
    // Without Jev the work goes to the everyday model.
  }
  return { route: "simples" };
}

const FRONT_CHAT = `${PERSONA}\n\nResponda à pessoa agora, numa mensagem de chat. Sem usar ferramentas e sem criar arquivos.`;
const FRONT_ACK = `${PERSONA}\n\nA pessoa pediu um trabalho que outro colega vai fazer agora mesmo. Responda só com UMA linha curta e natural dizendo que já vai fazer (pode citar o que vai entregar). Não faça o trabalho, não pergunte nada, não use ferramentas e não crie arquivos.`;

function taskCard(c: RoutingCase): string {
  return [
    "# Tarefa",
    "Faça o trabalho abaixo por completo e entregue o resultado pronto, como a sua resposta à pessoa (ela já sabe que você está fazendo; não repita a confirmação).",
    "",
    "# O que a pessoa escreveu (palavras dela)",
    c.message,
    ...(c.prior?.length ? ["", "# Conversa antes", ...c.prior] : []),
  ].join("\n");
}

interface Part {
  titulo: string;
  instrucoes: string;
  modelo: "sonnet" | "opus";
}

function partsOf(text: string): Part[] | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { partes?: Part[] };
    const parts = (parsed.partes ?? []).filter((p) => p?.titulo && p?.instrucoes).slice(0, 4);
    return parts.length ? parts.map((p) => ({ ...p, modelo: p.modelo === "opus" ? "opus" : "sonnet" })) : null;
  } catch {
    return null;
  }
}

const PLAN = (card: string) =>
  `${card}\n\n# Seu papel: orquestrar, nunca executar\nDivida esse trabalho em 1 a 4 partes que outros colegas façam AO MESMO TEMPO, sem depender uns dos outros. Cada parte tem instruções completas e autossuficientes (o colega não vê o pedido original nem as outras partes: repita nela o contexto que ela precisa, nomes, números e o formato da entrega). Se o trabalho mexe nos mesmos arquivos de código, faça uma parte só. Escolha o modelo de cada parte: "opus" para o que exige raciocínio forte, "sonnet" para o resto.\nResponda SÓ com JSON: {"partes":[{"titulo":"…","instrucoes":"…","modelo":"sonnet"|"opus"}]}`;

/** The front's turn: Gemini on the Antigravity sign-in (C) or Haiku on Claude Code's (D), words only. */
type Front = { model: string; run: (prompt: string, cwd: string) => Promise<CliResult> };
const geminiFront = (model: string): Front => ({ model, run: (prompt, cwd) => runAgy({ prompt, model, cwd }) });
const haikuFront: Front = {
  model: "haiku/low",
  run: (prompt, cwd) => runClaude({ prompt, model: "haiku", effort: "low", cwd, tools: "none" }),
};

async function answerSmart(c: RoutingCase, cwd: string, env: Env, front: Front): Promise<Answer> {
  const t0 = performance.now();
  const since = () => performance.now() - t0;
  const steps: Step[] = [];
  const { route, p } = await smartRoute(env.judge, c);
  const routeMs = since();
  steps.push({
    name: "jev",
    model: "jev",
    ms: Math.round(routeMs),
    firstTextMs: null,
    costUsd: 0,
    ok: true,
    tools: [],
  });
  const routeLabel = `${route}${p === undefined ? "" : ` ${Math.round(p * 100)}%`}`;

  if (route === "conversa") {
    const reply = await front.run(`${FRONT_CHAT}\n\n${conversation(c)}`, cwd);
    steps.push(stepOf("frente", front.model, reply));
    return {
      firstMs: reply.firstTextMs === null ? null : routeMs + reply.firstTextMs,
      doneMs: since(),
      text: reply.text,
      costUsd: reply.costUsd,
      route: routeLabel,
      steps,
      ok: reply.ok,
      error: reply.error,
    };
  }

  // The line first, the work at the same time.
  const ackP = front
    .run(
      `${FRONT_ACK}

${conversation(c)}`,
      cwd,
    )
    .then((r) => ({
      r,
      at: since(),
    }));
  const card = taskCard(c);
  let final: CliResult;

  if (route === "complexa") {
    const plan = await runClaude({ prompt: PLAN(card), model: "fable", cwd, tools: "none", system: PERSONA });
    steps.push(stepOf("planeja", "fable", plan));
    const parts = partsOf(plan.text);
    if (!parts) {
      final = await runClaude({ prompt: card, model: "opus", cwd, tools: "work", system: PERSONA });
      steps.push(stepOf("executa (plano falhou)", "opus", final));
    } else {
      const done = await Promise.all(
        parts.map((part) =>
          runClaude({
            prompt: `# Parte de um trabalho maior: ${part.titulo}\n${part.instrucoes}\n\nEntregue só o resultado desta parte, pronto.`,
            model: part.modelo,
            cwd,
            tools: "work",
            system: PERSONA,
          }).then((r) => ({ part, r })),
        ),
      );
      for (const { part, r } of done) steps.push(stepOf(`parte: ${part.titulo}`, part.modelo, r));
      const [only] = done;
      if (only && done.length === 1) final = only.r;
      else {
        const pieces = done.map(({ part, r }) => `## ${part.titulo}\n${r.text}`).join("\n\n");
        final = await runClaude({
          prompt: `${card}\n\n# O que os colegas já fizeram, por parte\n${pieces}\n\n# Seu papel\nJunte as partes numa entrega única, coerente e completa para a pessoa. Corrija contradições entre elas e preencha o que faltar. Se houver código, confira rodando os testes.`,
          model: "sonnet",
          cwd,
          tools: "work",
          system: PERSONA,
        });
        steps.push(stepOf("junta", "sonnet", final));
      }
    }
  } else {
    const model: ClaudeAlias = route === "dificil" ? "opus" : "sonnet";
    const effort: Effort | undefined = route === "simples" ? "medium" : undefined;
    final = await runClaude({ prompt: card, model, effort, cwd, tools: "work", system: PERSONA });
    steps.push(stepOf("executa", model, final));
  }

  const ack = await ackP;
  steps.push(stepOf("frente (linha)", front.model, ack.r));
  const ackFirst = ack.r.firstTextMs === null ? null : routeMs + ack.r.firstTextMs;
  return {
    firstMs: ackFirst,
    doneMs: since(),
    ack: ack.r.text,
    text: final.text,
    costUsd: steps.reduce((s, x) => s + x.costUsd, 0),
    route: routeLabel,
    steps,
    ok: final.ok,
    error: final.error,
  };
}

export function answer(config: ConfigId, c: RoutingCase, cwd: string, env: Env): Promise<Answer> {
  if (config === "A") return answerOpus(c, cwd);
  if (config === "low" || config === "medium" || config === "high") return answerOpus(c, cwd, config);
  if (config === "B") return answerAuto(c, cwd, env);
  if (config === "C") return answerSmart(c, cwd, env, geminiFront(env.frontModel));
  return answerSmart(c, cwd, env, haikuFront);
}
