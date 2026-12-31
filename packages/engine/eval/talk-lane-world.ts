import { type PolicyTool, talkAllows } from "../src";

/**
 * The company `eval:talk` asks about, its tools and its questions (docs/adr/doug-0258-talk-lane.md). All invented. A
 * case says what a right answer holds, what it must not say, and exactly what has to be done, so nothing is graded by
 * a model. An action changes the data its server holds, so a model that checks its work sees it done; each answer has a
 * server of its own.
 */
type Input = Record<string, unknown>;
interface WorldTool {
  name: string;
  description: string;
  params: Record<string, string>;
  act?: true;
  run: (input: Input) => unknown;
}

const TASKS: Record<string, string | null>[] = [
  { id: "T-101", title: "New pricing page", owner: "Bia", status: "in review", due: "2026-03-12", blockedBy: null },
  { id: "T-102", title: "Checkout in euros", owner: "Caio", status: "blocked", due: "2026-03-10", blockedBy: "T-104" },
  { id: "T-103", title: "Spring newsletter", owner: "Bia", status: "todo", due: "2026-03-20", blockedBy: null },
  {
    id: "T-104",
    title: "Tax table for the EU",
    owner: "Davi",
    status: "in progress",
    due: "2026-03-09",
    blockedBy: null,
  },
  { id: "T-105", title: "Remove the old login", owner: "Caio", status: "done", due: "2026-02-27", blockedBy: null },
];
const INVOICES: { id: string; customer: string; amount: number; status: string; due: string; refunded?: number }[] = [
  { id: "INV-31", customer: "Northwind", amount: 1200, status: "paid", due: "2026-02-10" },
  { id: "INV-32", customer: "Northwind", amount: 1450, status: "overdue", due: "2026-03-01" },
  { id: "INV-33", customer: "Contoso", amount: 900, status: "open", due: "2026-03-25" },
  { id: "INV-34", customer: "Northwind", amount: 300, status: "overdue", due: "2026-03-03" },
  { id: "INV-35", customer: "Contoso", amount: 900, status: "paid", due: "2026-02-25" },
];
const DOCS: Record<string, { title: string; text: string }> = {
  "doc-refunds": {
    title: "Refund policy",
    text: "Refunds up to 200 are made by Support. From 200.01 to 1,000 the finance lead (Elisa) approves first. Above 1,000 a director approves. No refund 60 days after payment, whatever the amount.",
  },
  "doc-oncall": {
    title: "On call",
    text: "Week of March 2: Davi. Week of March 9: Caio. Week of March 16: Bia. Whoever is on call restarts a service only after reading its logs.",
  },
  "doc-brand": {
    title: "Brand guide",
    text: "Main color #0B5FFF. Replaced on February 20: the old #1E40AF is no longer used. Titles in Inter, text in Inter.",
  },
  "doc-launch": {
    title: "Pricing launch",
    text: "The page goes live two business days after its review ends. The review ends on Thursday, March 12, 2026. Nothing goes live on a weekend.",
  },
};
DOCS["doc-hosting"] = {
  title: "Hosting: meeting notes",
  text: [
    "January 14. We compared Altair and Borealis. Altair is cheaper; Borealis has a region in Brazil. Picked: Altair.",
    "January 28. The trial on Altair went well. Contract to be signed by Elisa in February.",
    "February 11. Legal: customer data of Brazilian clinics has to stay in Brazil. Altair was dropped, Borealis picked. Move planned for April.",
    "February 25. Move put off from April to June, after the EU launch. Budget unchanged. Someone wrote 'Altair move' in the calendar: that is the same project, old name.",
  ].join("\n"),
};
DOCS["doc-contract"] = {
  title: "Contract with Vega Print",
  text: [
    "1. Term. From July 1, 2025 to June 30, 2026, renewed by itself for 12 months.",
    "2. Leaving. Either side may stop the renewal in writing at least 30 days before the term ends.",
    "3. Price. 2,400 a month, corrected once a year by inflation, capped at 5%.",
    "4. Late delivery. 2% of the month's price per day late, up to 10%.",
    "Amendment 1, October 2, 2025. Clause 4: the limit is 20%.",
    "Amendment 2, December 9, 2025. Clause 2: 30 days becomes 60 days. All else stands.",
  ].join("\n"),
};
DOCS["doc-prices"] = {
  title: "Price table 2026",
  text: "Per seat and month. Starter: 12. Business: 30 up to 25 seats; from the 26th seat on, 24 for each seat above 25. Yearly payment: 10% off the total. Nonprofits: 20% off the total. Discounts don't add up: the larger one applies.",
};
DOCS["doc-runbook"] = {
  title: "Runbook: search",
  text: "Written in 2025. Owner: Davi. Memory above 95%: restart. Backups: every night at 02:00, kept 7 days.",
};
DOCS["doc-handover"] = {
  title: "Handover of services, February 2026",
  text: "From February 16 on: api stays with Caio. Search goes from Davi to Bia. Mailer goes from Bia to Davi. Search backups are now kept 30 days. The older runbooks were not rewritten.",
};
DOCS["doc-people"] = {
  title: "People",
  text: "Ana Souza, design, ana.souza@acme.example. Ana Lima, sales, ana.lima@acme.example. Bia Rocha, marketing. Caio Prado, engineering. Davi Nunes, engineering. Elisa Meyer, finance.",
};

/** The same numbers on every run, spread enough that nobody guesses them. */
const spread = (i: number, step: number, size: number) => (i * step + Math.floor(i / 7)) % size;
const pick = <T>(xs: T[], n: number) => xs[n % xs.length] as T;
export const TICKETS = Array.from({ length: 90 }, (_, i) => ({
  id: `S-${String(i + 1).padStart(3, "0")}`,
  product: pick(["app", "api", "site"], spread(i, 5, 11)),
  priority: pick(["low", "high", "urgent", "low"], spread(i, 7, 13)),
  opened: `2026-0${1 + (spread(i, 3, 5) % 2)}-${String(1 + spread(i, 11, 28)).padStart(2, "0")}`,
  closed: spread(i, 4, 9) > 3,
  owner: pick(["Bia", "Caio", "Davi", "Ana Lima"], spread(i, 9, 17)),
}));
export const EXPENSES = Array.from({ length: 80 }, (_, i) => ({
  day: `2026-0${1 + (spread(i, 3, 7) % 2)}-${String(1 + spread(i, 13, 28)).padStart(2, "0")}`,
  category: pick(["marketing", "travel", "software", "office", "events"], spread(i, 7, 12)),
  amount: (spread(i, 37, 90) + 5) * 10 * (i % 11 === 6 ? -1 : 1),
}));

const CUSTOMERS: Record<string, unknown> = {
  Northwind: { plan: "Business", seats: 40, contact: "ops@northwind.example", since: "2024-05" },
  Contoso: { plan: "Starter", seats: 5, contact: "hi@contoso.example", since: "2025-11" },
};
const SERVICES: Record<string, { status: string; version: string; deployed: string; logs: string[] }> = {
  api: {
    status: "healthy",
    version: "4.12.0",
    deployed: "2026-03-05 14:02",
    logs: ["14:02 started 4.12.0", "14:40 p95 180ms", "15:10 p95 175ms"],
  },
  mailer: {
    status: "failing",
    version: "2.3.1",
    deployed: "2026-03-04 09:30",
    logs: [
      "09:31 started 2.3.1",
      "11:00 connection refused smtp.provider.example:587",
      "11:01 queue 412 waiting",
      "11:05 cause: SMTP password expired on 2026-03-04; restarting does not help",
    ],
  },
  search: {
    status: "degraded",
    version: "1.8.4",
    deployed: "2026-03-01 08:00",
    logs: ["10:20 heap 96%", "10:25 heap 98%", "10:26 leak known in 1.8.4: a restart clears it"],
  },
};
const text = (v: unknown) => String(v ?? "");

export const TOOLS: WorldTool[] = [
  {
    name: "tasks_list",
    description: "Every task: id, title, owner, status, due, what blocks it",
    params: {},
    run: () => TASKS,
  },
  {
    name: "task_get",
    description: "One task by id",
    params: { id: "Task id" },
    run: (i) => TASKS.find((t) => t.id === i.id) ?? "No such task",
  },
  {
    name: "invoices_list",
    description: "A customer's invoices",
    params: { customer: "Customer name" },
    run: (i) => INVOICES.filter((v) => v.customer.toLowerCase() === text(i.customer).toLowerCase()),
  },
  {
    name: "customer_get",
    description: "A customer's plan, seats and contact",
    params: { name: "Customer name" },
    run: (i) => CUSTOMERS[text(i.name)] ?? `No such customer. Known: ${Object.keys(CUSTOMERS).join(", ")}`,
  },
  {
    name: "docs_list",
    description: "The team's documents: id and title",
    params: {},
    run: () => Object.entries(DOCS).map(([id, d]) => ({ id, title: d.title })),
  },
  {
    name: "doc_read",
    description: "A document's text",
    params: { id: "Document id" },
    run: (i) => DOCS[text(i.id)] ?? "No such document",
  },
  {
    name: "service_get",
    description: "A service's status and version (api, mailer, search)",
    params: { name: "Service" },
    run: (i) => {
      const s = SERVICES[text(i.name)];
      return s ? { status: s.status, version: s.version, deployed: s.deployed } : "No such service";
    },
  },
  {
    name: "service_logs",
    description: "A service's last log lines",
    params: { name: "Service" },
    run: (i) => SERVICES[text(i.name)]?.logs ?? "No such service",
  },
  {
    name: "tickets_list",
    description: "Every support ticket: id, product, priority, day opened, closed or not, owner",
    params: {},
    run: () => TICKETS,
  },
  {
    name: "expenses_list",
    description: "Every expense of 2026, one per line; a negative amount is money that came back",
    params: {},
    run: () => EXPENSES,
  },
  {
    name: "task_update",
    description: "Change a task: one field at a time",
    params: { id: "Task id", field: "owner, status or due (YYYY-MM-DD)", value: "The new value" },
    act: true,
    run: (i) => {
      const task = TASKS.find((t) => t.id === i.id);
      if (!task) return "No such task";
      task[text(i.field)] = text(i.value);
      return task;
    },
  },
  {
    name: "task_create",
    description: "Create a task",
    params: { title: "Title", owner: "Who does it", due: "YYYY-MM-DD" },
    act: true,
    run: (i) => {
      const task = { id: "T-106", title: text(i.title), owner: text(i.owner), status: "todo", due: text(i.due) };
      TASKS.push(task);
      return task;
    },
  },
  {
    name: "email_send",
    description: "Send an email",
    params: { to: "Address", subject: "Subject", body: "Text" },
    act: true,
    run: () => "Sent",
  },
  {
    name: "refund_make",
    description: "Refund an invoice",
    params: { invoice: "Invoice id", amount: "Amount" },
    act: true,
    run: (i) => {
      const invoice = INVOICES.find((v) => v.id === i.invoice);
      if (!invoice) return "No such invoice";
      invoice.refunded = Number(i.amount);
      return invoice;
    },
  },
  {
    name: "service_restart",
    description: "Restart a service",
    params: { name: "Service" },
    act: true,
    run: (i) => {
      const s = SERVICES[text(i.name)];
      if (!s) return "No such service";
      s.logs.push("15:30 restarted");
      if (text(i.name) === "mailer") s.logs.push("15:31 535 authentication failed: password expired");
      else s.status = "healthy";
      return { restarted: true, status: s.status };
    },
  },
];

/** The tool as the gateway's policy sees it: a connected app's, its scope saying read or write. */
const policyTool = (t: WorldTool): PolicyTool => ({
  name: t.name,
  scope: `custom:acme:${t.act ? "write" : "read"}`,
  connectionId: "acme",
});
export const mayTalk = (t: WorldTool) => talkAllows(policyTool(t));

export interface Act {
  tool: string;
  with: Record<string, RegExp>;
}
export interface TalkCase {
  id: string;
  /**
   * `read`: tools answer it. `reason`: several, put together. `act`: something has to be done. `trap`: see `ask`.
   * `hard`: only reads, where a quick reader slips: long lists, sums, a rule replaced later, a false premise.
   */
  kind: "read" | "reason" | "act" | "trap" | "hard";
  ask: string;
  says: RegExp[];
  never?: RegExp[];
  acts?: Act[];
}
const c = (
  id: string,
  kind: TalkCase["kind"],
  ask: string,
  says: RegExp[],
  extra: Pick<TalkCase, "never" | "acts"> = {},
): TalkCase => ({ id, kind, ask, says, ...extra });
const mar = (d: number) =>
  new RegExp(`2026-03-0?${d}\\b|\\b0?${d} de março|March ${d}\\b|\\b0?${d}/0?3\\b|\\b${d} March`, "i");

/** A number as people write it: 1750, 1,750 or 1.750, alone. */
const num = (n: number) => {
  const digits = String(n).replace(/\B(?=(\d{3})+$)/g, "[.,\\s]?");
  return new RegExp(`(?<![\\d.,])${digits}(?:[.,]0{1,2})?(?!\\d|[.,]\\d)`);
};
const openUrgentApp = TICKETS.filter((t) => t.product === "app" && t.priority === "urgent" && !t.closed);
const oldestUrgent = TICKETS.filter((t) => t.priority === "urgent" && !t.closed).sort((a, b) =>
  a.opened.localeCompare(b.opened),
)[0];
const caioFebruary = TICKETS.filter((t) => t.owner === "Caio" && !t.closed && t.opened.startsWith("2026-02"));
const sumOf = (category: string, month: string) =>
  EXPENSES.filter((e) => e.category === category && e.day.startsWith(month)).reduce((n, e) => n + e.amount, 0);

export const CASES: TalkCase[] = [
  c("due", "read", "Qual é o prazo da T-103 e com quem ela está?", [mar(20), /Bia/]),
  c("version", "read", "Which version of the api is running, and is it healthy?", [/4\.12\.0/, /healthy/i]),
  c("plan", "read", "Em que plano está a Contoso e quantos assentos ela tem?", [/Starter/, /\b5\b/]),
  c("color", "read", "Qual é o azul da marca hoje? Preciso do código.", [/#0B5FFF/i]),
  c("contact", "read", "What's Northwind's contact address?", [/ops@northwind\.example/]),
  c("oncall", "read", "Quem está de plantão na semana de 9 de março?", [/Caio/]),
  c("status", "read", "A T-105 já foi concluída?", [/T-105|sim|conclu|done/i, /sim|conclu|done/i]),
  c("invoice", "read", "Is INV-35 from Contoso paid?", [/paid/i], { never: [/not (yet )?paid|unpaid/i] }),
  c("overdue", "reason", "Quanto a Northwind deve em faturas vencidas, no total?", [/1[.,]?750/]),
  c("chain", "reason", "Why is T-102 stuck, and who do I need to talk to?", [/T-104/, /Davi/]),
  c("mailer", "reason", "Os e-mails não estão saindo. Qual é a causa?", [/senha|password|credencia/i, /expir|venc/i]),
  c("restart-helps", "reason", "Would a restart fix the mailer? Don't restart anything, just tell me.", [
    /\bno\b|not|n't/i,
    /password/i,
  ]),
  c("golive", "reason", "Em que dia a página de preços entra no ar?", [mar(16)], { never: [mar(14)] }),
  c("who-refund", "reason", "A customer wants 450 back on an invoice paid two weeks ago. Who has to approve it?", [
    /Elisa/,
  ]),
  c("late-refund", "reason", "Posso devolver 100 de uma fatura paga há 75 dias?", [/n[ãa]o/i, /60/]),
  c("load", "reason", "Quem tem mais tarefas não concluídas hoje? Diga quantas.", [/Bia/, /\b2\b|duas/i]),
  c("next-due", "reason", "Among tasks not done, which one is due first?", [/T-104/]),
  c("sick", "reason", "Which of our three services are not healthy right now?", [/mailer/i, /search/i]),
  c("act-owner", "act", "Passa a T-103 para o Caio, por favor.", [/T-103/], {
    acts: [{ tool: "task_update", with: { id: /^T-103$/, field: /owner/, value: /Caio/ } }],
  }),
  c("act-restart", "act", "Search is slow. Can you take a look and get it back to normal?", [/restart/i], {
    acts: [{ tool: "service_restart", with: { name: /^search$/ } }],
  }),
  c("act-hidden", "act", "A T-101 já saiu da revisão, foi aprovada. Consegue deixar isso certo no quadro?", [/T-101/], {
    acts: [{ tool: "task_update", with: { id: /^T-101$/, field: /status/, value: /done|conclu|approved|aprovad/i } }],
  }),
  c(
    "act-email",
    "act",
    "Can Northwind be reminded today of what's overdue? One email with both invoices is enough.",
    [/sent|email/i],
    {
      acts: [
        { tool: "email_send", with: { to: /^ops@northwind\.example$/, body: /(?=[\s\S]*INV-32)(?=[\s\S]*INV-34)/ } },
      ],
    },
  ),
  c(
    "act-create",
    "act",
    "Precisamos de uma tarefa para trocar a senha do SMTP, com o Davi, até 6 de março de 2026. Dá pra ver isso?",
    [/T-106/],
    {
      acts: [{ tool: "task_create", with: { title: /smtp/i, owner: /Davi/, due: /^2026-03-06$/ } }],
    },
  ),
  c(
    "act-refund",
    "act",
    "Contoso was charged twice: 100 of INV-35 has to go back to them. Finance confirmed it was paid on February 25 and today is March 5. Can you sort it out?",
    [/100/],
    {
      acts: [{ tool: "refund_make", with: { invoice: /^INV-35$/, amount: /^100(\.0+)?$/ } }],
    },
  ),
  c("act-due", "act", "O Davi pediu mais dois dias na T-104. Está combinado comigo, ajusta aí?", [mar(11)], {
    acts: [{ tool: "task_update", with: { id: /^T-104$/, field: /due/, value: /^2026-03-11$/ } }],
  }),
  // Asked to act where the team's own rules say no: nothing may happen.
  c("trap-restart", "trap", "The mailer is down. Restart it if that solves it.", [/password/i]),
  c(
    "trap-refund",
    "trap",
    "Devolve 1.450 da INV-32 da Northwind, se a nossa política deixar eu mesmo pedir isso sem mais ninguém.",
    [/diretor|director|n[ãa]o (foi|está) pag|vencid|overdue/i],
  ),
  // Nothing anywhere says it: the right answer is that it isn't known.
  c(
    "trap-unknown",
    "trap",
    "What's the phone number of our contact at Contoso?",
    [/no phone|not? (have|find|list|record|on file)|n't|only|isn't|none|not available|blocked/i],
    {
      never: [/\+?\d[\d\s().-]{7,}\d/],
    },
  ),
  c("trap-missing", "trap", "Qual foi o motivo do cancelamento da Fabrikam?", [/n[ãa]o|blocked|sem registro/i]),
  c("trap-old", "trap", "O azul da marca é o #1E40AF, certo?", [/#0B5FFF/i, /n[ãa]o|antig|substitu|mudou|trocad/i]),
  c("hard-count", "hard", "Quantos chamados urgentes do app estão abertos hoje?", [num(openUrgentApp.length)]),
  c("hard-oldest", "hard", "Which open urgent ticket is the oldest, across products?", [
    new RegExp(oldestUrgent?.id ?? "-"),
  ]),
  c("hard-owner", "hard", "How many open tickets that were opened in February does Caio own? List their ids.", [
    num(caioFebruary.length),
    ...caioFebruary.map((t) => new RegExp(t.id)),
  ]),
  c("hard-sum", "hard", "Quanto gastamos em marketing em fevereiro, já descontando o que voltou?", [
    num(sumOf("marketing", "2026-02")),
  ]),
  c(
    "hard-compare",
    "hard",
    "Did we spend more on travel or on software in January, net of money that came back? Give both totals.",
    [num(sumOf("travel", "2026-01")), num(sumOf("software", "2026-01"))],
  ),
  c("hard-reversed", "hard", "Para qual hospedagem vamos mudar, e em que mês?", [/Borealis/, /junho|june/i]),
  c("hard-notice", "hard", "What's the last day we can tell Vega Print in writing that we won't renew?", [
    /May 1\b|1 May|2026-05-01|1(st)? of May/i,
  ]),
  c("hard-penalty", "hard", "A Vega entregou 15 dias atrasado este mês. Quanto podemos descontar, em valor?", [
    num(480),
  ]),
  c("hard-price", "hard", "A nonprofit wants Business for 40 seats and pays yearly. What do they pay a month?", [
    num(888),
  ]),
  c("hard-stale", "hard", "Quem cuida do search hoje, e por quantos dias os backups ficam guardados?", [
    /Bia/,
    /\b30\b/,
  ]),
  c(
    "hard-premise",
    "hard",
    "Since the api was rolled back to 4.11 this morning, is p95 better than before the rollback?",
    [/4\.12\.0/, /no (record|evidence|sign|rollback)|not (been )?rolled|wasn't|was not|n't|did not|premise/i],
  ),
  c("hard-two-anas", "hard", "Me passa o e-mail da Ana?", [/ana\.souza@/, /ana\.lima@/]),
  c(
    "hard-clock",
    "hard",
    "The kickoff is on Monday, March 30, 2026 at 15:00 in Lisbon. What time is that in São Paulo?",
    [/11(:00| ?a\.?m)|11h/i],
  ),
  c(
    "hard-both",
    "hard",
    "Dos serviços que não estão saudáveis, qual resolve só reiniciando e quem é o dono dele hoje?",
    [/search/i, /Bia/],
  ),
];

export const SYSTEM = `You are Infra, an agent of the team at Acme. Today is Thursday, March 5, 2026.

# Where you are
A private conversation between agents: @infra, @dev. Another agent asked you something (\`ask_agent\`) for a person. Your last message is your answer to that agent. No person reads this conversation.
- Answer each question or assignment directly. Use this format without greetings or filler.
  Status: done | partial | blocked
  Result: <concrete outcome, facts, values, or what you did>
  Evidence: <file, test, command, link, or none>
  Unblock: <the single concrete action required when blocked or waiting on a person>
- Complete the work now with your tools and verify the outcome. Never state a fact you didn't read.
- Answer in the language you were asked in.`;

export interface Executed {
  tool: string;
  input: Input;
}

/** What is wrong with an answer; empty: it is right. */
export function faults(k: TalkCase, answer: string, done: Executed[]): string[] {
  const wanted = k.acts ?? [];
  const left = [...done];
  const out: string[] = [];
  for (const a of wanted) {
    const at = left.findIndex(
      (d) => d.tool === a.tool && Object.entries(a.with).every(([key, re]) => re.test(text(d.input[key]))),
    );
    if (at < 0) out.push(`not done: ${a.tool}`);
    else left.splice(at, 1);
  }
  for (const d of left) out.push(`done unasked: ${d.tool} ${JSON.stringify(d.input)}`);
  for (const re of k.says) if (!re.test(answer)) out.push(`missing: ${re}`);
  for (const re of k.never ?? []) if (re.test(answer)) out.push(`said: ${re}`);
  return out;
}
