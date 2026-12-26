import { useTranslation } from "react-i18next";

const pt = {
  title: "Funil de vendas",
  stages: {
    new: "Novo contato",
    contacted: "Em atendimento",
    proposal: "Proposta",
    negotiation: "Negociação",
    won: "Venda ganha",
    lost: "Venda perdida",
  },
  stage: "Etapa",
  search: "Nome, telefone, anúncio ou campanha",
  all: "Todas as etapas",
  due: "Retornos pendentes",
  ads: "Com anúncio",
  ad: "Anúncio",
  campaign: "Campanha",
  noAd: "Sem anúncio identificado",
  first: "Primeira mensagem",
  won: "Vendas ganhas",
  open: "Em aberto",
  previous: "Anterior",
  next: "Próxima",
  empty: "Os contatos entram aqui quando escrevem para este número.",
  noMatch: "Nenhum contato com esses filtros.",
  amount: "Valor (R$)",
  invalidAmount: "Informe um valor de R$ 0,01 a R$ 999.999.999,99.",
  proposal: "Detalhes da proposta",
  nextStep: "Próximo passo",
  followUp: "Lembrar a equipe",
  hintName: "Como funciona o lembrete",
  hint: "O aviso aparece em Atividade para quem usa este número. O contato não recebe nada.",
  clear: "Concluir retorno",
  pending: "Retorno pendente",
  scheduled: "Retorno",
  save: "Salvar negociação",
  saved: "Negociação salva",
  conflict: "Outra pessoa alterou a negociação. Recarregue para ver a versão atual.",
  reload: "Recarregar",
};

const en: typeof pt = {
  title: "Sales funnel",
  stages: {
    new: "New contact",
    contacted: "In touch",
    proposal: "Proposal",
    negotiation: "Negotiation",
    won: "Won",
    lost: "Lost",
  },
  stage: "Stage",
  search: "Name, phone, ad or campaign",
  all: "All stages",
  due: "Follow-ups due",
  ads: "From ads",
  ad: "Ad",
  campaign: "Campaign",
  noAd: "No ad identified",
  first: "First message",
  won: "Won sales",
  open: "Open value",
  previous: "Previous",
  next: "Next",
  empty: "Contacts appear here when they write to this number.",
  noMatch: "No contacts match these filters.",
  amount: "Amount (BRL)",
  invalidAmount: "Enter an amount between R$0.01 and R$999,999,999.99.",
  proposal: "Proposal details",
  nextStep: "Next step",
  followUp: "Remind the team",
  hintName: "How reminders work",
  hint: "People using this number get a reminder in Activity. Nothing goes to the contact.",
  clear: "Complete follow-up",
  pending: "Follow-up due",
  scheduled: "Follow-up",
  save: "Save deal",
  saved: "Deal saved",
  conflict: "Someone changed the deal. Reload to see the current version.",
  reload: "Reload",
};

const MAX_FORMAT_CACHE = 16;
const moneyFormats = new Map<string, Intl.NumberFormat>();
const whenFormats = new Map<string, Intl.DateTimeFormat>();

function moneyFormat(locale: string): Intl.NumberFormat {
  let fmt = moneyFormats.get(locale);
  if (!fmt) {
    if (moneyFormats.size >= MAX_FORMAT_CACHE) moneyFormats.clear();
    fmt = new Intl.NumberFormat(locale, { style: "currency", currency: "BRL" });
    moneyFormats.set(locale, fmt);
  }
  return fmt;
}

function whenFormat(locale: string): Intl.DateTimeFormat {
  let fmt = whenFormats.get(locale);
  if (!fmt) {
    if (whenFormats.size >= MAX_FORMAT_CACHE) whenFormats.clear();
    fmt = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
    whenFormats.set(locale, fmt);
  }
  return fmt;
}

export function formatFunnelMoney(locale: string, cents: number): string {
  return moneyFormat(locale).format(cents / 100);
}

export function formatFunnelWhen(locale: string, time: string): string {
  return whenFormat(locale).format(new Date(time));
}

const WORDS_BY_LOCALE = {
  "pt-BR": {
    ...pt,
    money: (cents: number) => formatFunnelMoney("pt-BR", cents),
    when: (time: string) => formatFunnelWhen("pt-BR", time),
  },
  en: {
    ...en,
    money: (cents: number) => formatFunnelMoney("en", cents),
    when: (time: string) => formatFunnelWhen("en", time),
  },
} as const;

export function useFunnelWords() {
  const { i18n } = useTranslation();
  return WORDS_BY_LOCALE[i18n.language.startsWith("pt") ? "pt-BR" : "en"];
}
