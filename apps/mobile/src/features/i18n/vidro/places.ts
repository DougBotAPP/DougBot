/**
 * The redesign's words for Decisões and the agent's profile (docs/adr/doug-0057-redesign-vidro-celular.md), English (the
 * source) and Brazilian Portuguese.
 */
export const placesEn = {
  places: {
    /** A post ready to schedule, after its client's name ("Fontes · approved"). */
    approvedShort: "approved",
    chipAll: "All · {{count}}",
    chip: {
      /** Tudo before its count is known (loading, or the list failed): never "All · 0". */
      all: "All",
      approve: "Approve",
      connect: "Connect",
      spend: "Spending",
      history: "History",
    },
    noneOfKind: "Nothing of this kind waits on you.",
    /** Under the decisions: the way to what already happened (the mock's four chips have no room for it). */
    seeHistory: "See the history",
    connect: "Connect",
    see: "See",
    schedule: "Schedule",
    ideas: "Team ideas",
    seeAll: "See all",
    accept: "Accept",
    clientChanges: "Client changes",
    clientAsked_one: "{{name}} asked for a change",
    clientAsked_other: "{{name}} asked for {{count}} changes",
    canUse: "Can use",
    howItWorks: "How it works",
    on: "On",
    off: "Off",
    readOnly: "Only reads",
    asksOk: "Asks for your ok",
    knows: "What it already knows",
    things_one: "{{count}} thing",
    things_other: "{{count}} things",
    callTitle: "Call {{name}}",
    callVoice: "Live voice",
    callPhone: "Phone call",
  },
};

export const placesPtBR = {
  places: {
    /** A post ready to schedule, after its client's name ("Fontes · aprovado"). */
    approvedShort: "aprovado",
    chipAll: "Tudo · {{count}}",
    chip: {
      all: "Tudo",
      approve: "Aprovar",
      connect: "Conectar",
      spend: "Gastos",
      history: "Histórico",
    },
    noneOfKind: "Nada desse tipo espera você.",
    seeHistory: "Ver o histórico",
    connect: "Conectar",
    see: "Ver",
    schedule: "Agendar",
    ideas: "Ideias do time",
    seeAll: "Ver todas",
    accept: "Aceitar",
    clientChanges: "Alterações de clientes",
    clientAsked_one: "{{name}} pediu uma alteração",
    clientAsked_other: "{{name}} pediu {{count}} alterações",
    canUse: "Pode usar",
    howItWorks: "Como trabalha",
    on: "Ligado",
    off: "Desligado",
    readOnly: "Só lê",
    asksOk: "Pede seu ok",
    knows: "O que já sabe",
    things_one: "{{count}} coisa",
    things_other: "{{count}} coisas",
    callTitle: "Ligar para {{name}}",
    callVoice: "Voz ao vivo",
    callPhone: "Ligação pelo telefone",
  },
};
