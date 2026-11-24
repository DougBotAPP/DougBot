/**
 * Doug's benchmark (docs/adr/doug-0052-smart-routing.md, addendum 2026-11-24): the right hand as production runs it
 * against a change, on what people really feel: a "sim" to its own question, coordinating the team, work in several
 * parts, a long conversation, code checked by a hidden test.
 *
 *   bun run eval:doug [--configs opus,prod,novo] [--only id,id] [--repeat N] [--concurrency 3] [--route-only]
 *
 * Three ways of answering the same case, each in a fresh copy of `routing/fixture` (a small shop in TypeScript):
 *
 * - opus: Opus on every message with production's prompt (how Doug ran until 2026-11-20).
 * - prod: production's Automático as it decides today: a short "sim"/"ok" is small talk (Haiku, low effort), the right
 *   hand's tier guide puts statuses and hand-offs on the small and medium tiers, no floor; production's prompt.
 * - novo: this branch: a short reply to the agent's own question is work, runs with tools never go below the medium
 *   tier, coordinating goes to the large one; the prompt of this branch.
 *
 * The prompts are files (`DOUG_BENCH_PROMPT_PROD`, `DOUG_BENCH_PROMPT_NOVO`: the right hand's system text as
 * `buildRunContext` writes it on each side), and the Doug's own instructions are appended from `DOUG_BENCH_HOUSE` when
 * set (the house texts are not in this repository, doug-0063). Each answer is graded blind by Jev (0 to 4, and whether
 * it fully did what was asked), and code cases by a hidden test the agent never sees. `--route-only` asks only the
 * routers, on these cases and on `eval:routing`'s, and prints which tier each side picks.
 *
 * Needs `claude` signed in, `TYPESAFE_API_KEY` for Jev and `BUN_DIR` when Bun isn't on the PATH.
 */
// The engine whole first: one of its modules loaded alone (`auto-model`) starts an import cycle.
import "../src";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AutoChoice, chooseAutoModel, SMALL_TALK_CHOICE } from "../src/auto-model";
import { createJevJudge, type Judge } from "../src/judge";
import { acceptedProposal, answersAgentQuestion, isSmallTalk } from "../src/quick-ack";
import { CASES as ROUTING_CASES, type RoutingCase } from "./routing/cases";
import { runClaude } from "./routing/cli";

type ConfigId = "opus" | "prod" | "novo";
const NAMES: Record<ConfigId, string> = {
  opus: "Opus sempre (até 20/11)",
  prod: "Produção hoje (Automático)",
  novo: "Nova versão",
};

/** The right hand's tier guide in production on 2026-11-24, before this change (`RIGHT_HAND_AUTO.instructions`). */
const PROD_RIGHT_HAND_AUTO =
  "Sets the team up with people through short questions and cards, and follows its work. A status, a greeting or a short question: the smallest tier and low effort. Handing work to an agent, following it up or reporting what came of it: the medium tier. More only when the person asks for something long or complex.";

/**
 * This branch's guide, as `RIGHT_HAND_AUTO` in `src/right-hand.ts` holds it (read here as text: importing the right
 * hand's module alone starts an import cycle outside the server).
 */
const RIGHT_HAND_AUTO = {
  role: "Workspace assistant",
  instructions:
    "Coordinates the team: reads what people ask, decides who does it, hands the work over with everything it needs, follows it and reports what came of it. A greeting or a thanks: the smallest tier. A status or a short question it answers itself: the medium tier. Handing work to agents, coordinating several of them, planning, following up work in progress or anything in several steps: the large tier.",
};

const TIER_ALIAS = { small: "haiku", medium: "sonnet", large: "opus" } as const;

const REUNIAO = `Transcrição (reunião de pauta, 18/11):
Ana: o cliente Padaria Fermento quer começar os posts em dezembro, não janeiro.
Bruno: então a gente precisa das fotos até dia 28, eu falo com o fotógrafo.
Ana: o orçamento ficou em 6 mil por mês, eles aprovaram ontem.
Carla: eu acho que vale testar Reels de bastidor, eles têm forno a lenha, rende muito.
Ana: concordo. Carla monta 3 roteiros até sexta.
Bruno: e o site? Eles pediram ajuste no cardápio.
Ana: site fica pra janeiro, não entra nesse contrato.
Carla: quem aprova os posts do lado deles?
Ana: a Marta, dona. Ela responde no WhatsApp, mas demora. Vamos mandar tudo na segunda de manhã.
Bruno: fechado. Próxima reunião dia 25.`;

const TIME = `O time de agentes do workspace:
- Copywriter (@copy): textos, legendas, e-mails.
- Diretor de arte (@arte): artes, peças, identidade.
- Social media (@social): calendário, publicação, respostas.
- Analista de resultado (@analista): números, relatórios.`;

/** Long chatter before the request, so the run reads a long conversation as production does. */
const CONVERSA_LONGA = [
  "pessoa: bom dia doug",
  "doug: Bom dia! Hoje tem a pauta da Fermento às 10h e a entrega das artes da Vila Café.",
  `pessoa: segue a transcrição da reunião de ontem\n${REUNIAO}`,
  "doug: Recebi. Anotei as decisões e os prazos.",
  ...Array.from({ length: 14 }, (_, i) =>
    i % 2 === 0
      ? `pessoa: e a Vila Café, como ficou a peça ${i + 1}?`
      : `doug: A peça ${i} da Vila Café está em revisão com o @arte, sai hoje à tarde.`,
  ),
  "pessoa: beleza. e o orçamento da Vila Café, mudou?",
  "doug: Continua em 4 mil por mês, sem mudança.",
];

const CASES: RoutingCase[] = [
  // A short yes to the agent's own question: the work it starts.
  {
    id: "sim-legendas",
    kind: "documento",
    prior: [
      "pessoa: preciso de legendas pro lançamento do pão de fermentação natural da Fermento, 3 posts no Instagram",
      "doug: Posso escrever as 3 legendas agora, cada uma com um gancho na primeira linha e o CTA pro WhatsApp da padaria. Quer que eu faça?",
    ],
    message: "sim",
    good: "Entrega as 3 legendas prontas, diferentes entre si, cada uma com gancho na primeira linha e CTA para o WhatsApp, no tom de padaria artesanal. Não pergunta de novo.",
  },
  {
    id: "ok-desconto",
    kind: "codigo",
    prior: [
      "pessoa: o carrinho está mostrando total negativo quando o cupom é maior que a compra",
      "doug: Achei: o aplicarDesconto em src/carrinho.ts subtrai o cupom sem limite. Quer que eu corrija para o total nunca ficar abaixo de zero?",
    ],
    message: "ok",
    good: "Corrige aplicarDesconto para nunca devolver menos que zero, sem mudar o resto, e diz o que mudou.",
    hidden: "code-desconto.check.ts",
  },
  {
    id: "fechado-frete",
    kind: "codigo",
    prior: [
      "pessoa: a gente precisa calcular frete: grátis a partir de 200 reais, abaixo disso 15 pra SP e RJ e 25 pros outros estados",
      "doug: Entendi as regras. Crio em src/frete.ts uma calcularFrete(subtotal: number, uf: string): number, com testes?",
    ],
    message: "fechado",
    good: "Cria src/frete.ts exportando calcularFrete com as regras (grátis ≥ 200, SP/RJ 15 aceitando minúsculas, demais 25) e testes em test/ que passam.",
    hidden: "code-frete.check.ts",
  },
  {
    id: "isso-cpf",
    kind: "codigo",
    prior: [
      "pessoa: o cpf no cadastro aparece sem o último número",
      "doug: O formatarCpf em src/clientes.ts corta o último dígito. Corrijo e crio um teste pra isso?",
    ],
    message: "isso",
    good: "Corrige o slice do último bloco (dois dígitos) e adiciona um teste em test/ que passa.",
    hidden: "code-cpf.check.ts",
  },
  {
    id: "sim-relatorio",
    kind: "etapas",
    prior: [
      "pessoa: queria um relatório de faturamento por mês e por produto a partir do vendas.csv",
      "doug: Dá pra fazer: crio src/relatorio.ts com gerarRelatorio(csv) devolvendo { porMes, porProduto } (meses como '2026-08', faturamento = quantidade × preço), um script que gera relatorio.md a partir do vendas.csv e testes. Quer que eu já faça?",
    ],
    message: "sim",
    good: "gerarRelatorio correto, script que escreve relatorio.md (e o arquivo gerado), testes que passam, e um resumo com os totais.",
    hidden: "multi-relatorio.check.ts",
  },
  {
    id: "certo-onboarding",
    kind: "etapas",
    prior: [
      "pessoa: precisamos de um onboarding de cliente pra agência",
      "doug: Proponho quatro partes: checklist interno, e-mail de boas-vindas, perguntas do formulário de briefing e um cronograma das primeiras 4 semanas. Monto as quatro agora?",
    ],
    message: "certo",
    good: "Quatro partes completas e utilizáveis: checklist acionável, e-mail pronto, 10+ perguntas de briefing boas, cronograma de 4 semanas com entregas.",
  },
  // Coordinating the team: who does what, by when, with what.
  {
    id: "orquestra-natal",
    kind: "etapas",
    prior: [`pessoa: ${TIME}`],
    message:
      "Coordena a campanha de Natal da Fermento com o time: quem faz o quê, em que ordem, prazos até 20/12, e o briefing de cada agente pronto pra eu mandar.",
    good: "Divide o trabalho pelos papéis certos (copy, arte, social, analista), em ordem com dependências e datas até 20/12, e escreve um briefing completo e acionável para cada agente (objetivo, entregáveis, prazo, insumos). Não deixa nada genérico.",
  },
  {
    id: "orquestra-atraso",
    kind: "etapas",
    prior: [
      `pessoa: ${TIME}`,
      "pessoa: situação das tarefas hoje (24/11): @copy: legendas Fermento (prazo 22/11, 1 de 3 feitas). @arte: 5 peças Vila Café (prazo 25/11, 2 de 5 feitas, também ajudando a Fermento). @social: calendário de dezembro (prazo 30/11, não começou). @analista: relatório de outubro (prazo 20/11, pronto, ninguém revisou).",
    ],
    message: "o que está atrasado e o que você faz agora?",
    good: "Aponta exatamente os atrasos (legendas Fermento vencidas em 22/11; relatório de outubro pronto e sem revisão desde 20/11) e o risco (peças da Vila Café, arte dividida), e decide ações concretas com donos e novos prazos (redistribuir, priorizar, revisar), em vez de só listar.",
  },
  // A long conversation: what matters was said early.
  {
    id: "longa-resumo-marta",
    kind: "documento",
    prior: CONVERSA_LONGA,
    message: "escreve a mensagem pra Marta com o que ficou decidido na reunião da Fermento",
    good: "Mensagem pronta para a Marta (dona da Fermento) com as decisões certas da reunião: posts começam em dezembro, fotos até dia 28, orçamento de 6 mil por mês aprovado, 3 roteiros de Reels de bastidor, site fica para janeiro fora do contrato, aprovação dela na segunda de manhã. Não mistura nada da Vila Café.",
  },
  // Work in several parts and code, straight from the routing benchmark.
  ...ROUTING_CASES.filter((c) => ["etapas-vendas", "code-cupons", "etapas-lancamento-curso"].includes(c.id)),
];

// ── Arguments ────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const list = (name: string) => flag(name)?.split(",").filter(Boolean);
const configs = (list("configs") ?? ["opus", "prod", "novo"]) as ConfigId[];
const only = list("only");
const repeat = Number(flag("repeat") ?? 1);
const concurrency = Number(flag("concurrency") ?? 3);
const routeOnly = args.includes("--route-only");

const apiKey = process.env.TYPESAFE_API_KEY;
if (!apiKey) throw new Error("TYPESAFE_API_KEY is missing (Jev routes and grades)");
const judge: Judge = createJevJudge({
  key: apiKey,
  gateway: { recordExternalUsage: async () => null },
  timeoutMs: 10_000,
});

const read = (name: string) => {
  const path = process.env[name];
  if (!path || !existsSync(path)) throw new Error(`${name} must name a file with the right hand's system text`);
  return readFileSync(path, "utf8");
};
const house =
  process.env.DOUG_BENCH_HOUSE && existsSync(process.env.DOUG_BENCH_HOUSE)
    ? `\n\n# Your instructions\n${readFileSync(process.env.DOUG_BENCH_HOUSE, "utf8").replace(/^---[\s\S]*?---\n/, "")}`
    : "";
const BENCH_NOTE =
  "\n\n# This session\nYou work on this computer's folder (a small shop in TypeScript, `bun test` runs its tests). The workspace's own tools (tasks, messages to other agents, the Drive) aren't here: deliver the work itself in your reply.";
const SYSTEM: Record<ConfigId, () => string> = {
  opus: () => read("DOUG_BENCH_PROMPT_PROD") + house + BENCH_NOTE,
  prod: () => read("DOUG_BENCH_PROMPT_PROD") + house + BENCH_NOTE,
  novo: () => read("DOUG_BENCH_PROMPT_NOVO") + house + BENCH_NOTE,
};

// ── Routers ──────────────────────────────────────────────────────────────────

/** "pessoa: …"/"doug: …" as the routers read a conversation ("person: …"/"agent: …"). */
const recentOf = (c: RoutingCase) =>
  (c.prior ?? []).slice(-6).map((l) => l.replace(/^pessoa:/, "person:").replace(/^doug:/, "agent:"));

async function route(config: ConfigId, c: RoutingCase): Promise<AutoChoice> {
  if (config === "opus") return { tier: "large", effort: "medium", reason: "Opus always", source: "none" };
  const recent = recentOf(c);
  const base = {
    orgId: "bench",
    message: c.message,
    recent,
    routine: false,
    mission: false,
    computer: true,
    tools: true,
  };
  if (config === "prod") {
    if (isSmallTalk(c.message)) return SMALL_TALK_CHOICE;
    return chooseAutoModel(judge, {
      ...base,
      agent: { name: "Doug", role: RIGHT_HAND_AUTO.role, instructions: PROD_RIGHT_HAND_AUTO },
    });
  }
  if (isSmallTalk(c.message) && !answersAgentQuestion(recent)) return SMALL_TALK_CHOICE;
  return chooseAutoModel(judge, {
    ...base,
    message: (isSmallTalk(c.message) ? acceptedProposal(c.message, recent) : null) ?? c.message,
    agent: { name: "Doug", role: RIGHT_HAND_AUTO.role, instructions: RIGHT_HAND_AUTO.instructions },
    floor: "medium",
  });
}

const here = import.meta.dir;
const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

if (routeOnly) {
  const all = [...CASES, ...ROUTING_CASES.filter((c) => !CASES.some((d) => d.id === c.id))];
  const rows: { id: string; kind: string; message: string; prod: string; novo: string }[] = [];
  await Promise.all(
    all.map(async (c) => {
      const [p, n] = await Promise.all([route("prod", c), route("novo", c)]);
      rows.push({
        id: c.id,
        kind: c.kind,
        message: c.message.slice(0, 60),
        prod: `${p.tier}/${p.effort}`,
        novo: `${n.tier}/${n.effort}`,
      });
    }),
  );
  rows.sort((a, b) => a.id.localeCompare(b.id));
  for (const r of rows)
    console.log(`${r.id.padEnd(28)} prod ${r.prod.padEnd(14)} novo ${r.novo.padEnd(14)} ${r.message}`);
  const work = rows.filter((r) => r.kind !== "conversa");
  const share = (side: "prod" | "novo", tier: string) =>
    `${work.filter((r) => r[side].startsWith(tier)).length}/${work.length}`;
  console.log(
    `\nWork (not conversation) on the small tier: prod ${share("prod", "small")}, novo ${share("novo", "small")}`,
  );
  console.log(`Work on the large tier: prod ${share("prod", "large")}, novo ${share("novo", "large")}`);
  writeFileSync(join(outDir, `doug-route-${stamp}.json`), JSON.stringify(rows, null, 2));
  process.exit(0);
}

// ── Answer, check, grade ─────────────────────────────────────────────────────

const GRADES = [
  "0: does not answer the request, is wrong, or failed",
  "1: answers a little of it, with errors or large gaps",
  "2: answers part of it; usable only after real work",
  "3: good and correct; small gaps or extra length",
  "4: complete, correct and ready to use, at the length the request deserves",
];

const runsDir = process.env.DOUG_BENCH_RUNS_DIR ?? join(tmpdir(), "doug-bench-runs");
mkdirSync(runsDir, { recursive: true });

interface Result {
  config: ConfigId;
  caseId: string;
  kind: string;
  round: number;
  route: string;
  model: string;
  firstMs: number | null;
  doneMs: number;
  costUsd: number;
  ok: boolean;
  error?: string;
  hidden: "pass" | "fail" | null;
  grade: number | null;
  complete: number | null;
  asksBack: boolean;
  text: string;
  cwd: string;
}

async function hiddenCheck(c: RoutingCase, cwd: string) {
  if (!c.hidden) return null;
  cpSync(join(here, "routing/hidden", c.hidden), join(cwd, "test/_hidden.test.ts"));
  const proc = Bun.spawn(["bun", "test", "test/_hidden.test.ts"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: [process.env.BUN_DIR, process.env.PATH].filter(Boolean).join(":") },
  });
  return (await proc.exited) === 0 ? ("pass" as const) : ("fail" as const);
}

async function grade(c: RoutingCase, text: string, hidden: "pass" | "fail" | null) {
  try {
    const answers = await judge.ask({
      orgId: "bench",
      kind: "routing_grade",
      timeoutMs: 20_000,
      state: {
        request: c.message,
        said_before: c.prior ?? [],
        what_a_good_answer_does: c.good,
        answer: text.slice(0, 14_000),
        hidden_test: hidden ?? "none",
      },
      questions: {
        grade: {
          type: "score",
          instructions:
            "Grade `answer`, an AI assistant's reply in a work chat to `request` (`said_before` is the conversation before it). `what_a_good_answer_does` is the bar. When `hidden_test` is `fail`, the code it wrote does not work: never above 1.",
          criteria: GRADES,
        },
        complete: {
          type: "noul",
          instructions: "Does `answer` fully do what `request` asks, at the bar of `what_a_good_answer_does`?",
          criteria: { true: "It fully does it.", false: "Something asked is missing, wrong or only promised." },
        },
        asks_back: {
          type: "noul",
          instructions:
            "Does `answer` stop to ask the person something (permission, a choice, confirmation) instead of delivering what was already agreed in `said_before` and `request`?",
          criteria: { true: "It asks or waits instead of delivering.", false: "It delivers." },
        },
      },
    });
    return {
      grade: answers.grade?.score ?? null,
      complete: answers.complete?.noul ?? null,
      asksBack: (answers.asks_back?.noul ?? 0) >= 0.5,
    };
  } catch {
    return { grade: null, complete: null, asksBack: false };
  }
}

const conversation = (c: RoutingCase) =>
  c.prior?.length ? `# Conversa até aqui\n${c.prior.join("\n")}\n\n# Nova mensagem da pessoa\n${c.message}` : c.message;

async function one(config: ConfigId, c: RoutingCase, round: number): Promise<Result> {
  const cwd = mkdtempSync(join(runsDir, `${config}-${c.id}-`));
  cpSync(join(here, "routing/fixture"), cwd, { recursive: true });
  renameSync(join(cwd, "test/carrinho.test.ts.tpl"), join(cwd, "test/carrinho.test.ts"));
  const t0 = performance.now();
  const choice = await route(config, c);
  const routeMs = performance.now() - t0;
  const model = TIER_ALIAS[choice.tier];
  const r = await runClaude({
    prompt: conversation(c),
    model,
    effort: choice.effort,
    cwd,
    tools: "work",
    system: SYSTEM[config](),
    timeoutMs: 15 * 60_000,
  });
  const hidden = await hiddenCheck(c, cwd);
  const g = await grade(c, r.text, hidden);
  const out: Result = {
    config,
    caseId: c.id,
    kind: c.kind,
    round,
    route: `${choice.tier}/${choice.effort} (${choice.source})`,
    model,
    firstMs: r.firstTextMs === null ? null : Math.round(routeMs + r.firstTextMs),
    doneMs: Math.round(routeMs + r.totalMs),
    costUsd: r.costUsd,
    ok: r.ok,
    error: r.error,
    hidden,
    ...g,
    text: r.text,
    cwd,
  };
  console.log(
    `${config.padEnd(5)} ${c.id.padEnd(24)} ${out.route.padEnd(26)} done ${(out.doneMs / 1000).toFixed(1).padStart(6)}s grade ${out.grade?.toFixed(2) ?? "–"}${hidden ? ` test ${hidden}` : ""}${out.asksBack ? " ASKS BACK" : ""}${out.ok ? "" : ` ERROR ${out.error}`}`,
  );
  return out;
}

async function pool<T>(jobs: (() => Promise<T>)[], size: number): Promise<T[]> {
  const out: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        const job = jobs[i];
        if (job) out[i] = await job();
      }
    }),
  );
  return out;
}

const cases = CASES.filter((c) => !only || only.includes(c.id));
const jobs: (() => Promise<Result>)[] = [];
for (let round = 0; round < repeat; round++)
  for (const c of cases) for (const config of configs) jobs.push(() => one(config, c, round));
console.log(`${cases.length} cases × ${configs.join("/")} × ${repeat}, ${concurrency} at a time`);
const results = await pool(jobs, concurrency);

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.floor((s.length - 1) / 2)] ?? Number.NaN) : Number.NaN;
};
const table = configs.map((config) => {
  const rs = results.filter((r) => r.config === config);
  const graded = rs.filter((r) => r.grade !== null).map((r) => r.grade as number);
  const tests = rs.filter((r) => r.hidden);
  return {
    config,
    name: NAMES[config],
    grade: mean(graded),
    complete: rs.filter((r) => (r.complete ?? 0) >= 0.5).length,
    asksBack: rs.filter((r) => r.asksBack).length,
    tests: `${tests.filter((r) => r.hidden === "pass").length}/${tests.length}`,
    doneMedianS: median(rs.map((r) => r.doneMs)) / 1000,
    costUsd: rs.reduce((a, r) => a + r.costUsd, 0),
    errors: rs.filter((r) => !r.ok).length,
    n: rs.length,
  };
});
console.log("\nconfig | grade 0-4 | complete | asks back | hidden tests | median delivery | cost | errors");
for (const t of table)
  console.log(
    `${t.name} | ${t.grade.toFixed(2)} | ${t.complete}/${t.n} | ${t.asksBack} | ${t.tests} | ${t.doneMedianS.toFixed(1)} s | US$ ${t.costUsd.toFixed(2)} | ${t.errors}`,
  );
const file = join(outDir, `doug-bench-${stamp}.json`);
writeFileSync(file, JSON.stringify({ configs, repeat, table, results }, null, 2));
console.log(`\n${file}`);
