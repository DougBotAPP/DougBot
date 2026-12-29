import type { ReturnRates, WorkResults } from "@dougbot/ui/app-api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useApi } from "../api/context";
import { keys } from "../api/keys";
import { formatPercent, formatShortDate, formatTime, formatUsd } from "./format";

export const rateKeys = ["hourly", "manual", "review", "rework", "exchange", "fixed", "restart"] as const;
export type RateForm = Record<keyof ReturnRates, string>;
export function rateForm(rates: ReturnRates | null): RateForm {
  return Object.fromEntries(
    rateKeys.map((k) => [k, String(rates?.[k] ?? (["fixed", "review", "rework", "restart"].includes(k) ? 0 : ""))]),
  ) as RateForm;
}
export function parseRates(input: RateForm): ReturnRates | null {
  const values = {} as ReturnRates;
  const max = { hourly: 1e6, manual: 43200, review: 43200, rework: 43200, restart: 43200, exchange: 1e4, fixed: 1e8 };
  for (const k of rateKeys) {
    const raw = input[k].trim().replace(",", ".");
    if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
    const value = Number(raw);
    if (value > max[k] || (value === 0 && (k === "hourly" || k === "manual" || k === "exchange"))) return null;
    values[k] = value;
  }
  return values;
}

/** Never combine the separately estimated recovery effort with the value of completed tasks. */
export function returnEstimate(tasks: number, usd: number, r: ReturnRates) {
  const hours = (tasks * r.manual) / 60;
  const human = (tasks * (r.review + r.rework)) / 60;
  const gross = hours * r.hourly;
  const costs = human * r.hourly + usd * r.exchange + r.fixed;
  return { hours, human, gross, costs, net: gross - costs, roi: costs > 0 ? ((gross - costs) * 100) / costs : null };
}
const pt = {
  title: "Resultados e continuidade",
  open: "Ver resultados",
  close: "Recolher",
  refresh: "Atualizar",
  estimate: "Retorno estimado",
  configure: "Configurar cálculo",
  cancel: "Cancelar",
  save: "Salvar valores",
  error: "Não foi possível salvar. Tente de novo.",
  needRates: "Configure os valores da empresa para estimar a economia.",
  needsAdmin: "Quem configura o espaço pode definir os valores da empresa.",
  methodology:
    "Mês atual em UTC. Cada tarefa concluída conta uma vez para o agente que fechou ou, se uma pessoa fechou, para o último agente que terminou uma execução. A taxa sem intervenção exclui ações humanas registradas na tarefa durante o trabalho e pedidos de aprovação, resposta, conexão ou segredo.",
  basis:
    "O custo inclui IA em reais, revisão e retrabalho. Planos e uso compartilhado entram apenas no total da empresa. O retorno é a economia líquida dividida pelo custo.",
  fields: {
    hourly: "Hora de trabalho (R$)",
    manual: "Trabalho manual (min)",
    review: "Revisão humana (min)",
    rework: "Retrabalho (min)",
    exchange: "Dólar em reais",
    fixed: "Planos e outros custos do mês (R$)",
    restart: "Retomada manual (min)",
  },
  invalid: "Preencha todos os campos com valores válidos. A hora, o trabalho manual e o dólar devem ser positivos.",
  completed: "Tarefas concluídas",
  autonomous: "Sem intervenção registrada",
  spend: "IA registrada",
  human: "Revisão e retrabalho",
  time: "Horas manuais estimadas",
  gross: "Valor do trabalho",
  costs: "Custo estimado",
  net: "Economia líquida",
  roi: "Retorno sobre o custo",
  shared: "Uso compartilhado",
  agents: "Por agente",
  contribution: "Economia antes dos custos fixos",
  continuity: "Continuidade",
  recovered: "Concluídas com reserva",
  attention: "Falhas e aprovações",
  saved: "Retomada manual evitada (estimativa)",
  recoveryHint:
    "Execuções iniciadas neste mês em conversas que você pode abrir. Até 20 recentes por estado. O tempo estimado usa os minutos por retomada e fica fora do retorno financeiro.",
  noEvents: "Nenhuma troca de IA, falha ou espera para mostrar.",
  noData: "Ainda não há entregas nem custos registrados neste mês.",
  states: {
    resumed: "Concluída com reserva",
    failed: "Falhou",
    approval: "Aguarda aprovação",
    waiting: "Em espera",
    running: "Retomando",
  },
  after: "após a troca",
  chat: "Abrir conversa",
  failed: "Não foi possível carregar os resultados.",
  edit: "Editar valores",
  retry: "Tentar de novo",
};
const en: typeof pt = {
  title: "Results and continuity",
  open: "View results",
  close: "Collapse",
  refresh: "Refresh",
  estimate: "Estimated return",
  configure: "Set up estimates",
  cancel: "Cancel",
  save: "Save values",
  error: "Couldn't save. Try again.",
  needRates: "Enter the company's rates to estimate savings.",
  needsAdmin: "A workspace administrator can set the rates.",
  methodology:
    "Current month in UTC. Each completed task counts once for the agent who closed it, or the last agent to finish a run if a person closed it. The unassisted rate excludes human task activity during the work and requests for approval, answers, connections or secrets.",
  basis:
    "Cost includes AI in BRL, review and rework. Plans and shared usage count only in the workspace total. Return is net savings divided by cost.",
  fields: {
    hourly: "Hourly cost (BRL)",
    manual: "Manual work (min)",
    review: "Human review (min)",
    rework: "Rework (min)",
    exchange: "BRL per US dollar",
    fixed: "Plans and other monthly costs (BRL)",
    restart: "Manual restart (min)",
  },
  invalid: "Enter valid values for every field. Hourly cost, manual work and exchange rate must be positive.",
  completed: "Completed tasks",
  autonomous: "No recorded intervention",
  spend: "Recorded AI cost",
  human: "Review and rework",
  time: "Estimated manual hours",
  gross: "Value of work",
  costs: "Estimated cost",
  net: "Net savings",
  roi: "Return on cost",
  shared: "Shared usage",
  agents: "By agent",
  contribution: "Savings before fixed costs",
  continuity: "Continuity",
  recovered: "Completed with backup",
  attention: "Failures and approvals",
  saved: "Manual restart time avoided (estimate)",
  recoveryHint:
    "Runs started this month in conversations you can open. Up to 20 recent runs per state. Estimated minutes per restart do not count towards financial return.",
  noEvents: "No AI switches, failures or waits to show.",
  noData: "No deliveries or costs recorded this month yet.",
  states: {
    resumed: "Completed with backup",
    failed: "Failed",
    approval: "Needs approval",
    waiting: "Waiting",
    running: "Resuming",
  },
  after: "after switching",
  chat: "Open conversation",
  failed: "Couldn't load results.",
  edit: "Edit rates",
  retry: "Try again",
};
const MAX_FORMAT_CACHE = 32;
const cashFormats = new Map<string, Intl.NumberFormat>();
const hoursFormats = new Map<string, Intl.NumberFormat>();

function cashFormat(locale: string): Intl.NumberFormat {
  let fmt = cashFormats.get(locale);
  if (!fmt) {
    if (cashFormats.size >= MAX_FORMAT_CACHE) cashFormats.clear();
    fmt = new Intl.NumberFormat(locale, { style: "currency", currency: "BRL" });
    cashFormats.set(locale, fmt);
  }
  return fmt;
}

function hoursFormat(locale: string): Intl.NumberFormat {
  let fmt = hoursFormats.get(locale);
  if (!fmt) {
    if (hoursFormats.size >= MAX_FORMAT_CACHE) hoursFormats.clear();
    fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    hoursFormats.set(locale, fmt);
  }
  return fmt;
}

export const resultWords = (locale: string) => (locale.startsWith("pt") ? pt : en);
export type Metric = [label: string, value: string];
export function resultView(data: WorkResults, locale: string) {
  const w = resultWords(locale);
  const cash = cashFormat(locale);
  const hoursFmt = hoursFormat(locale);
  const hours = (value: number) => `${hoursFmt.format(value)} h`;
  const { rates, agents, continuity } = data;
  const tasks = agents.reduce((n, a) => n + a.tasks, 0);
  const autonomous = agents.reduce((n, a) => n + a.autonomous, 0);
  const usd = agents.reduce((n, a) => n + a.usd, 0);
  const totals: Metric[] = [
    [w.completed, String(tasks)],
    [w.autonomous, tasks ? `${formatPercent(locale, (autonomous * 100) / tasks)} (${autonomous}/${tasks})` : "—"],
    [w.spend, formatUsd(locale, usd)],
  ];
  const gains: Metric[] = [];
  if (rates) {
    const estimate = returnEstimate(tasks, usd, rates);
    gains.push(
      [w.net, cash.format(estimate.net)],
      [w.roi, estimate.roi === null ? "—" : formatPercent(locale, estimate.roi)],
      [w.time, hours(estimate.hours)],
      [w.human, hours(estimate.human)],
      [w.gross, cash.format(estimate.gross)],
      [w.costs, cash.format(estimate.costs)],
    );
  }
  const recovery: Metric[] = [
    [w.recovered, String(continuity.resumed)],
    [w.attention, String(continuity.attention)],
  ];
  if (rates?.restart) recovery.push([w.saved, hours((rates.restart * continuity.resumed) / 60)]);
  const byAgent = agents.map((a) => {
    const values = [`${w.completed} ${a.tasks}`, formatUsd(locale, a.usd)];
    if (a.tasks) values.push(`${w.autonomous} ${formatPercent(locale, (a.autonomous * 100) / a.tasks)}`);
    if (rates && a.id) {
      const estimate = returnEstimate(a.tasks, a.usd, { ...rates, fixed: 0 });
      values.push(
        `${w.contribution} ${cash.format(estimate.net)}`,
        `${w.roi} ${estimate.roi === null ? "—" : formatPercent(locale, estimate.roi)}`,
      );
    }
    return { id: a.id, name: a.name ?? w.shared, detail: values.join(" · ") };
  });
  const events = continuity.events.map((e) => ({
    ...e,
    heading: `${e.agent} · ${w.states[e.state]}`,
    detail: [
      `${formatShortDate(locale, e.at)} ${formatTime(locale, e.at)}`,
      e.model,
      e.durationSeconds !== null ? `${e.durationSeconds} s ${w.after}` : null,
    ]
      .filter(Boolean)
      .join(" · "),
  }));
  return { totals, gains, recovery, events, byAgent };
}

export function useWorkResults(orgId: string, locale: string) {
  const api = useApi();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<RateForm | null>(null);
  const queryKey = keys.workResults(orgId);
  const query = useQuery({
    queryKey,
    queryFn: () => api.orgs.workResults?.(orgId) ?? null,
    enabled: open,
    retry: false,
    staleTime: 30_000,
  });
  const save = useMutation({
    mutationFn: async (values: ReturnRates) => {
      if (!api.orgs.setReturnRates) throw new Error("Missing API");
      return api.orgs.setReturnRates(orgId, values);
    },
    onSuccess: (rates) => {
      qc.setQueryData<WorkResults>(queryKey, (d) => (d ? { ...d, rates } : d));
      setForm(null);
      void qc.invalidateQueries({ queryKey });
    },
  });
  const values = useMemo(() => (form ? parseRates(form) : null), [form]);
  const view = useMemo(() => (query.data ? resultView(query.data, locale) : null), [query.data, locale]);
  return {
    open,
    toggle: () => setOpen(!open),
    query,
    available: Boolean(api.orgs.workResults),
    w: resultWords(locale),
    data: query.data,
    view,
    form,
    edit: () => {
      save.reset();
      setForm(rateForm(query.data?.rates ?? null));
    },
    cancel: () => setForm(null),
    change: (k: keyof ReturnRates, v: string) => setForm((f) => (f ? { ...f, [k]: v } : null)),
    save: () => {
      if (values && !save.isPending) save.mutate(values);
    },
    valid: !!values,
    saving: save.isPending,
    error: save.isError,
  };
}
