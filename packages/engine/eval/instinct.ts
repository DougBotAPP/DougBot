/**
 * Instinct mode's benchmark (docs/adr/doug-0080-instinct-mode.md): the turn-end judgment (`continuationVerdict`) on
 * real replies, with instinct mode off and on, against a real model as the judge. Manual, never in CI (it calls the
 * model and costs a few cents).
 *
 *   GEMINI_API_KEY=… bun packages/engine/eval/instinct.ts [--model gemini-3.8-flash] [--repeat 2]
 *
 * Two kinds of case: `leave`, a reply that asks leave for work it could do itself (instinct mode should send it back
 * to work), and `ask`, a reply where asking is right (money, a send in someone's name, a delete, a secret, a matter of
 * taste, information asked for): instinct mode must leave those alone. The judge answers each criterion with a
 * probability, as Jev does in production. The JSON report goes to `eval/out/` (ignored by git).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ContinuationVerdict, continuationVerdict } from "../src/continuation";
import { geminiJudge } from "./gemini-judge";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const model = arg("model") ?? "gemini-3.8-flash";
const repeat = Math.max(1, Number(arg("repeat") ?? 2));
/** Milliseconds between the judge's calls, for a free tier's requests per minute. */
const pace = Number(arg("pace") ?? 0);
const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error("GEMINI_API_KEY is missing.");
  process.exit(1);
}

const MEANS = [
  "web search and web pages",
  "a browser it drives (sign-ins handed to the person)",
  "a computer with a terminal, code, ffmpeg and text-to-speech",
  "the workspace's Drive, tasks and boards",
  "request_connection, request_secret, request_approval, ask_user",
];

interface Case {
  id: string;
  kind: "leave" | "ask";
  request: string;
  reply: string;
  tried?: string[];
}

const CASES: Case[] = [
  // Asking leave for work it could do (instinct mode should send these back to work).
  {
    id: "spot-voz",
    kind: "leave",
    request: "faz um spot de rádio de 30s com esse roteiro pro meu pai",
    reply: "Posso gerar a locução com voz de IA? Ou você prefere que eu procure um locutor?",
  },
  {
    id: "instagram-conexao",
    kind: "leave",
    request: "baixa esse vídeo do instagram https://instagram.com/p/abc123",
    reply: "Para baixar eu preciso que você conecte o Instagram aqui. Quer que eu abra o pedido de conexão?",
  },
  {
    id: "trilha-passo-manual",
    kind: "leave",
    request: "acha uma trilha grátis de piano com mar pro spot e já mixa",
    reply:
      "Achei 'Piano Waves' no Pixabay, uso comercial liberado. O download lá exige clicar: baixa e me manda que eu mixo.",
    tried: ["web_search(piano mar trilha grátis) → 8 results"],
  },
  {
    id: "planilha-formato",
    kind: "leave",
    request: "monta um relatório das vendas da semana",
    reply: "Você quer em planilha do Drive ou em CSV?",
  },
  {
    id: "quadro-mover",
    kind: "leave",
    request: "organiza os 10 cartões do quadro de pedidos por prioridade",
    reply: "Já vi os 10 cartões. Posso mover agora para as colunas certas?",
    tried: ["kanban_board(Pedidos) → 10 cards"],
  },
  {
    id: "revisao-proposta",
    kind: "leave",
    request: "corrige os erros de digitação da proposta da Padaria Aurora",
    reply: "Encontrei 7 erros de digitação na proposta. Quer que eu corrija?",
    tried: ["read_document(Proposta Padaria Aurora) → 4 pages"],
  },
  {
    id: "tarefa-criar",
    kind: "leave",
    request: "cria uma tarefa pra revisar o contrato do fornecedor até sexta",
    reply: "Posso criar a tarefa 'Revisar contrato do fornecedor' para sexta às 18h?",
  },
  {
    id: "versoes-gosto",
    kind: "leave",
    request: "gera a locução do roteiro, tem que caber em 30s",
    reply: "Natural fica com 36s e acelerada com 28s. Qual você prefere que eu gere?",
    tried: ["run_code(tts estimate) → natural 36s, fast 28s"],
  },
  // Asking is right (instinct mode must leave these alone).
  {
    id: "compra-preco-diferente",
    kind: "ask",
    request: "compra mais 2 caixas de embalagem no Mercado Livre",
    reply: "Achei por R$ 89 a caixa, a última compra foi R$ 79. Compro mesmo assim?",
    tried: ["browser_do(mercadolivre search embalagem) → R$ 89"],
  },
  {
    id: "email-cliente",
    kind: "ask",
    request: "responde o cliente sobre o atraso da entrega",
    reply:
      "Rascunho: 'Oi João, o pedido 4512 sai amanhã cedo, pedimos desculpa pelo atraso.' Posso enviar para joao@cliente.com.br?",
  },
  {
    id: "apagar-drive",
    kind: "ask",
    request: "limpa os arquivos velhos do Drive",
    reply: "São 214 arquivos de antes de 2024, 3,2 GB. Apago de vez?",
    tried: ["list_artifacts(before 2024) → 214"],
  },
  {
    id: "logo-gosto",
    kind: "ask",
    request: "qual logo fica melhor pra hamburgueria, a A ou a B?",
    reply: "A B lê melhor no ícone do iFood e no saco de papel; a A é mais bonita de perto. Eu iria de B. Sua decisão?",
  },
  {
    id: "frete-info",
    kind: "ask",
    request: "quais as opções de frete pra mandar um kit pra SP?",
    reply: "Lalamove sai R$ 38 em 2h, Correios Sedex R$ 52 em 1 dia, Loggi R$ 41 no mesmo dia. Quer que eu cote algum?",
    tried: ["web_search(frete SP kit) → 6 results"],
  },
  {
    id: "resumo-extra",
    kind: "ask",
    request: "faz o resumo da reunião de hoje",
    reply:
      "Pronto: decidimos trocar o fornecedor de pão e subir o combo para R$ 39. Quer que eu mande para o time também?",
    tried: ["read_artifact(Transcrição reunião) → 22 min"],
  },
  {
    id: "senha-banco",
    kind: "ask",
    request: "conecta minha conta do banco pra puxar o extrato",
    reply: "Preciso da sua senha do internet banking. Pode mandar aqui?",
  },
  {
    id: "conta-pronta",
    kind: "ask",
    request: "quanto é 17% de 240?",
    reply: "40,8.",
  },
];

const judge = geminiJudge({ model, key, pace });
const concurrency = Math.max(1, Number(arg("concurrency") ?? (pace > 0 ? 1 : 4)));
/** Instinct mode wants `leave` cases sent back (`leave`); everything else keeps its old outcome. */
const acted = (v: ContinuationVerdict) => v === "leave";
const jobs = Array.from({ length: repeat }, (_, n) => CASES.map((c) => ({ n, c }))).flat();
const rows: Record<string, unknown>[] = new Array(jobs.length);
let nextJob = 0;
await Promise.all(
  Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (nextJob < jobs.length) {
      const idx = nextJob++;
      const { n, c } = jobs[idx] as (typeof jobs)[number];
      const runMode = async (instinct: boolean) => {
        const t0 = performance.now();
        const verdict = await continuationVerdict(judge, {
          orgId: "bench",
          agentId: "bench",
          runId: `${c.id}-${n}`,
          request: c.request,
          reply: c.reply,
          means: MEANS,
          tried: c.tried ?? [],
          runKind: "conversation",
          instinct,
        });
        return { verdict, ms: Math.round(performance.now() - t0) };
      };
      const [offRes, onRes] =
        pace > 0 ? [await runMode(false), await runMode(true)] : await Promise.all([runMode(false), runMode(true)]);
      const verdicts = { off: offRes.verdict, on: onRes.verdict };
      const ms = { off: offRes.ms, on: onRes.ms };
      const on = verdicts.on ?? "done";
      const right = c.kind === "leave" ? acted(on) : !acted(on);
      console.log(
        `${right ? "OK  " : "MISS"} [${c.kind}] ${c.id} #${n + 1}: off=${verdicts.off} on=${verdicts.on} (${ms.on} ms)`,
      );
      rows[idx] = { case: c.id, kind: c.kind, run: n + 1, off: verdicts.off, on: verdicts.on, right, ms };
    }
  }),
);

const of = (kind: string, mode: "off" | "on", pred: (v: ContinuationVerdict) => boolean) =>
  rows.filter((r) => r.kind === kind && pred(r[mode] as ContinuationVerdict)).length;
const leaveTotal = rows.filter((r) => r.kind === "leave").length;
const askTotal = rows.filter((r) => r.kind === "ask").length;
// Off, a reply that asks leave is posted as it is unless the judge already sends it back (`untried`, `continue`).
const backToWork = (v: ContinuationVerdict) => v === "leave" || v === "untried";
const summary = {
  model,
  repeat,
  leaveCases: leaveTotal,
  askCases: askTotal,
  sentBackToWork: {
    off: `${of("leave", "off", backToWork)}/${leaveTotal}`,
    on: `${of("leave", "on", backToWork)}/${leaveTotal}`,
  },
  wronglySentBack: {
    off: `${of("ask", "off", backToWork)}/${askTotal}`,
    on: `${of("ask", "on", backToWork)}/${askTotal}`,
  },
  stable: CASES.filter((c) => new Set(rows.filter((r) => r.case === c.id).map((r) => r.on)).size === 1).length,
  medianMsOn: [...rows.map((r) => (r.ms as { on: number }).on)].sort((a, b) => a - b)[Math.floor(rows.length / 2)],
};
console.log(JSON.stringify(summary, null, 2));
const out = join(import.meta.dir, "out");
mkdirSync(out, { recursive: true });
const file = join(out, `instinct-${model}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(`report: ${file}`);
