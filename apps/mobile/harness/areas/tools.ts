/**
 * The screen harness's fixtures for the tools' screens: Cofre, Memória, Wiki, Tarefas, Propostas, Rotinas, Painéis,
 * Arquivos, Agenda, Mídia, WhatsApp (harness/README.md). The mockups' Ferramentas: 9 tasks with Ana (4 in progress),
 * 6 routines that run by themselves, a WhatsApp number with 4 new conversations.
 */
import { ago, type Fixture, get, ID, ME_ID } from "../kit";

const TASKS = [
  ["Capa do carrossel do Ipê", "in_progress"],
  ["Relatório da semana", "in_progress"],
  ["Reels da Café Aurora", "in_progress"],
  ["Legendas da Vento Sul", "in_progress"],
  ["Pauta de dezembro", "todo"],
  ["Fotos do panetone", "todo"],
  ["Calendário de Natal", "todo"],
  ["Revisar o site do Ipê", "in_review"],
  ["Proposta da Padaria Sol", "todo"],
].map(([title, status], i) => ({
  id: `00000000-0000-4000-8000-0000000007${String(i + 10).padStart(2, "0")}`,
  number: 40 + i,
  title,
  status,
  labels: [],
  priority: "normal",
  dueDate: null,
  criteria: [],
  pullRequests: [],
  assignees: [{ type: "person", id: ME_ID }],
  createdAt: ago(60 * 24 * (i + 1)),
  updatedAt: ago(60 * (i + 1)),
}));

/** The sample person's own zone (Ana's, `fixtures.ts`): a routine there reads with no zone note. */
const ZONE = "America/Sao_Paulo";

/** Each routine's schedule as the server sends it: its rule (the picker's), cron and words. */
const schedule = (rule: Record<string, unknown>, cron: string, description: string) => ({
  type: "schedule",
  rule: { interval: 1, ...rule, timezone: ZONE },
  cron,
  timezone: ZONE,
  description,
});

/** One of a routine's last runs, `n` days back. */
const routineRun = (i: number, n: number) => ({
  id: `00000000-0000-4000-8000-0000000009${i}${n}`,
  at: ago(60 * 24 * n + 60 * (i + 1)),
  status: "completed",
  code: null,
  summary: "Pronto, o resumo está na conversa.",
  weight: 0.3 + ((i + n) % 4) * 0.2,
  brain: "claude_code",
  link: null,
  finishedAt: ago(60 * 24 * n + 60 * (i + 1) - 4),
});

const ROUTINES = (
  [
    [
      "Relatório toda sexta",
      "a-doug",
      schedule({ freq: "weekly", byWeekday: ["FR"], times: ["09:00"] }, "0 9 * * 5", "toda sexta às 09:00"),
    ],
    [
      "Posts da semana",
      "a-rosa",
      schedule({ freq: "weekly", byWeekday: ["MO"], times: ["08:00"] }, "0 8 * * 1", "toda segunda às 08:00"),
    ],
    [
      "Cobranças do mês",
      "a-kiara",
      schedule({ freq: "monthly", byMonthDay: [5], times: ["10:00"] }, "0 10 5 * *", "todo dia 5 às 10:00"),
    ],
    ["Backup dos vídeos", "a-sony", schedule({ freq: "daily", times: ["23:00"] }, "0 23 * * *", "todo dia às 23:00")],
    [
      "Ronda da manhã",
      "a-doug",
      schedule(
        { freq: "weekly", byWeekday: ["MO", "TU", "WE", "TH", "FR"], times: ["08:30"] },
        "30 8 * * 1-5",
        "dias úteis às 08:30",
      ),
    ],
    [
      "Métricas do Ipê",
      "a-junin",
      schedule({ freq: "weekly", byWeekday: ["WE"], times: ["14:00"] }, "0 14 * * 3", "toda quarta às 14:00"),
    ],
  ] as const
).map(([name, agentId, trigger], i) => ({
  id: `00000000-0000-4000-8000-0000000008${String(i + 10).padStart(2, "0")}`,
  name,
  agentId,
  trigger,
  target: { type: "dm" },
  active: true,
  state: "active",
  nextRunAt: ago(-60 * (i + 2)),
  createdAt: ago(60 * 24 * 20),
  pausedReason: null,
  failuresInRow: 0,
  waitingFor: null,
  prompt: `${name}: junte os números e mande um resumo curto.`,
  access: "act",
  report: "always",
  brain: { kind: "claude_code", machineName: "Mac do estúdio" },
  health: { ok: 6, silent: 1, failed: 0, skipped: 0, missed: 0, total: 7 },
  canSeeDetails: true,
  canManage: true,
  lastRun: routineRun(i, 0),
  recentRuns: [0, 1, 2, 3, 4].map((n) => routineRun(i, n)),
  usage: { runs: 7, tokens: 182_000, costNanoUsd: 0, billedTo: "plan" },
}));

/**
 * Agenda (the mockups' "Agenda de hoje": two things today, Aurora at 10:00 with "Doug faz a ata"). Times follow the
 * clock the shot runs at: Aurora at 10:00 before ten, else at the next half hour, so it is always today's next one;
 * the second two hours after it, before midnight. Tomorrow a planning, a routine's run the day after, a task due in 3.
 */
function agendaRange() {
  const now = new Date();
  const day = (offset: number, h: number, m: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    d.setHours(h, m, 0, 0);
    return d;
  };
  const ten = day(0, 10, 0);
  const half = new Date(now);
  half.setMinutes(half.getMinutes() < 30 ? 30 : 60, 0, 0);
  const first = now < ten ? ten : half;
  const late = day(0, 23, 30);
  const second = new Date(Math.min(first.getTime() + 2 * 3_600_000, late.getTime()));
  const event = (id: string, title: string, description: string, start: Date, minutes: number, by: string) => ({
    id,
    title,
    description,
    start: start.toISOString(),
    end: new Date(start.getTime() + minutes * 60_000).toISOString(),
    allDay: false,
    timezone: "America/Sao_Paulo",
    recurrence: "none",
    participants: [{ type: "agent", id: by }],
    rsvp: [],
    channelId: null,
    issueId: null,
    createdBy: { type: "agent", id: by },
    location: null,
  });
  const due = day(3, 0, 0);
  const ymd = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`;
  return {
    events: [
      event("e-aurora", "Aurora", "Doug faz a ata", first, 30, "a-doug"),
      event("e-vento", "Vento Sul · corte novo", "Sony mostra a versão 3", second, 30, "a-sony"),
      event("e-dezembro", "Planejamento de dezembro", "", day(1, 9, 30), 60, "a-doug"),
    ],
    routines: [
      {
        routineId: ROUTINES[0]?.id,
        name: ROUTINES[0]?.name,
        agentId: "a-doug",
        at: day(2, 9, 0).toISOString(),
        target: { type: "dm" },
      },
    ],
    reminders: [],
    deadlines: [
      {
        issueId: TASKS[1]?.id,
        number: TASKS[1]?.number,
        title: TASKS[1]?.title,
        date: ymd,
        assignees: [{ type: "person", id: ME_ID }],
      },
    ],
    proposals: [],
  };
}

/**
 * Ana's own Agenda (docs/adr/doug-0222-agenda.md): the meetings of `agendaRange`, one late task, some with an hour and
 * some without, one done, and what two bots have of hers.
 */
function myAgenda() {
  const day = (offset: number, h = 0, m = 0) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    d.setHours(h, m, 0, 0);
    return d;
  };
  const ymd = (offset: number) => {
    const d = day(offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const task = (n: number, title: string, on: number | null, at: Date | null, minutes: number, extra = {}) => ({
    id: `00000000-0000-4000-8000-0000000009${n}`,
    number: n,
    title,
    status: "todo",
    priority: "normal",
    dueDate: on === null ? null : ymd(on),
    day: on === null ? null : ymd(on),
    at: at?.toISOString() ?? null,
    minutes,
    project: null,
    repeat: null,
    blocked: false,
    assignees: [{ type: "person", id: ME_ID }],
    own: true,
    doneAt: null,
    ...extra,
  });
  const mate = (n: number, agentId: string, title: string, state: string, status: string) => ({
    id: `00000000-0000-4000-8000-0000000009${n}`,
    number: n,
    title,
    agentId,
    status,
    state,
    runId: null,
    since: ago(40),
  });
  const weekly = { freq: "weekly", interval: 1, byWeekday: ["FR"], timezone: ZONE, start: ymd(0) };
  return {
    events: agendaRange().events.map((e, i) => ({
      id: e.id,
      provider: "internal",
      title: e.title,
      start: e.start,
      end: e.end,
      allDay: false,
      startDate: null,
      endDate: null,
      location: i === 0 ? "https://meet.example.com/aurora" : null,
      others: i + 1,
      call: null,
    })),
    tasks: [
      task(20, "Enviar a proposta da Padaria Sol", -1, null, 15),
      task(21, "Escolher as fotos do panetone", 0, null, 45, { priority: "high" }),
      task(22, "Responder a contadora", 0, null, 15),
      task(23, "Ligar para a gráfica", 0, day(0, 18), 15),
      task(24, "Fechar as horas da semana", 2, null, 30, { repeat: weekly }),
      task(25, "Orçamento da reforma do estúdio", 1, day(1, 14), 60),
      task(26, "Organizar as pastas antigas", null, null, 60),
    ],
    done: [task(27, "Aprovar a capa do Ipê", 0, day(0, 8), 15, { status: "done", doneAt: ago(30) })],
    team: [
      mate(28, "a-rosa", "Capas da semana", "review", "in_review"),
      mate(29, "a-sony", "Cortes do reels da Café Aurora", "running", "in_progress"),
    ],
    proposals: [],
    calendar: { connected: false, syncing: false },
  };
}

const chat = (id: string, name: string, unread: number, minutes: number) => ({
  id,
  phone: null,
  name,
  group: false,
  lastAt: ago(minutes),
  lastFromMe: false,
  unread,
});

export const TOOLS_FIXTURES: Fixture[] = [
  get("/issues", { issues: TASKS }),
  get("/routines", { routines: ROUTINES }),
  get("/calendar", () => agendaRange()),
  get("/agenda", () => myAgenda()),
  get("/whatsapp", {
    on: true,
    manage: true,
    accounts: [{ id: "wa-1", label: "Estúdio", mine: true, status: "connected", phone: "5511999990000" }],
  }),
  get(`/whatsapp/accounts/${ID}/chats`, {
    chats: [
      chat("c1", "Marina (Vento Sul)", 2, 5),
      chat("c2", "Paulo (Ipê)", 1, 12),
      chat("c3", "Café Aurora", 3, 30),
      chat("c4", "Lia", 1, 55),
      chat("c5", "Fornecedor", 0, 90),
    ],
    nextCursor: null,
  }),
];
