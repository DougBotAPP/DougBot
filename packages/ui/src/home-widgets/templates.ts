import { type HomeWidgetSpec, validateHomeWidgetSpec } from "./spec";

export interface HomeWidgetTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  /** True for templates with sample data (always labelled as example in the UI). */
  example: boolean;
  spec: HomeWidgetSpec;
  initialData: Record<string, unknown>;
}

const CONNECTOR_AGENDA = {
  id: "agenda",
  app: "Agenda do trabalho",
  scope: "read" as const,
  hosts: ["agenda.exemplo.com", "api.exemplo.com"],
  what: "Ler eventos do calendário e mostrar o próximo compromisso.",
  cta: "Permitir leitura",
  allowTitle: "Permitir leitura da Agenda do trabalho?",
  lead: "O widget Próxima reunião quer ler sua agenda para mostrar o próximo compromisso e o botão de entrar na chamada.",
};

const CONNECTOR_PEDIDOS = {
  id: "pedidos",
  app: "Planilha de pedidos",
  scope: "read_write" as const,
  hosts: ["planilha.exemplo.com"],
  what: "Ler pedidos e marcar um como enviado, com confirmação no app.",
  cta: "Permitir leitura e alteração",
  allowTitle: "Permitir leitura e alteração da Planilha de pedidos?",
  lead: "O widget Pedidos da planilha quer ler seus pedidos e marcar um pedido como enviado quando você confirmar no app.",
  bgTitle: "Deixar este widget usar o conector em segundo plano, sem perguntar a cada vez?",
  bgConnector: "Planilha de pedidos · só leitura",
  bgService: "planilha.exemplo.com",
  bgWarn: "Permita só se confiar neste widget. Ele pode rodar mesmo com o DougBot fechado.",
};

const rawTemplates: HomeWidgetTemplate[] = [
  {
    id: "placar",
    name: "Placar do jogo",
    description: "Placar retrô com vitórias, derrotas, % e histórico de 20 partidas.",
    icon: "trophy",
    example: true,
    initialData: {},
    spec: {
      version: 1,
      title: "Placar do jogo",
      icon: "trophy",
      accent: "lime",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "local",
      template: "placar",
      skin: "ink",
      example: true,
      connector: null,
      stateSchema: {
        wins: { type: "counter", initial: 4, min: 0, max: 99, label: "Nosso time" },
        losses: { type: "counter", initial: 2, min: 0, max: 99, label: "Outro time" },
        p_hist: { type: "list", initial: ["W", "W", "L", "W", "L", "W"], maxItems: 20, maxLength: 8 },
      },
      actions: {
        win: { kind: "state", label: "Nosso time +1", ops: [{ op: "inc", path: "wins", by: 1 }] },
        lose: { kind: "state", label: "Outro time +1", ops: [{ op: "inc", path: "losses", by: 1 }] },
        reset: { kind: "reset", label: "Zerar placar" },
      },
      blocks: [
        { id: "p1", type: "text", style: "title", text: "Placar do jogo" },
        { id: "p2", type: "counter", label: "Nosso time", key: "wins" },
        { id: "p3", type: "counter", label: "Outro time", key: "losses" },
        { id: "p4", type: "button", label: "Zerar placar", action: "reset", actionKey: "reset" },
      ],
    },
  },
  {
    id: "reuniao",
    name: "Próxima reunião",
    description: "Próximo compromisso com contagem, o que levar e botão de entrar.",
    icon: "calendar",
    example: true,
    initialData: {
      eventTitle: "Revisão de orçamento",
      when: "Hoje · 15:00–15:30",
      startsAt: "2026-12-15T15:00:00-03:00",
      joinUrl: "https://agenda.exemplo.com/chamada/123",
      notes: ["Orçamento Q1", "Decidir o offsite"],
      where: "Cedar + vídeo",
      updatedAt: "14:00",
    },
    spec: {
      version: 1,
      title: "Próxima reunião",
      icon: "calendar",
      accent: "lime",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "live",
      template: "reuniao",
      skin: "paper",
      example: true,
      connector: CONNECTOR_AGENDA,
      dataSchema: {
        eventTitle: "string",
        when: "string",
        startsAt: "datetime",
        joinUrl: "url?",
        notes: "string[]",
        where: "string",
        updatedAt: "string",
      },
      stateSchema: {},
      actions: {
        join: { kind: "open_url", label: "Entrar na chamada", url: "{{data.joinUrl}}" },
        ask: { kind: "ask", label: "Perguntar ao DougBot", placeholder: "Pergunte sobre a reunião" },
      },
      blocks: [
        { id: "r1", type: "text", style: "title", text: "Próxima reunião" },
        { id: "r2", type: "text", style: "body", text: "Revisão de orçamento", bindText: "eventTitle" },
        { id: "r3", type: "text", style: "meta", text: "Hoje · 15:00–15:30", bindText: "when" },
        { id: "r4", type: "button", label: "Entrar na chamada", action: "open_url", actionKey: "join" },
        { id: "r5", type: "button", label: "Perguntar à IA", action: "ask", actionKey: "ask" },
      ],
    },
  },
  {
    id: "agua",
    name: "Contador de água",
    description: "Copos de água com barras e meta ajustável por conversa.",
    icon: "counter",
    example: true,
    initialData: { hist7: [5, 7, 8, 6, 8, 5, 4] },
    spec: {
      version: 1,
      title: "Contador de água",
      icon: "counter",
      accent: "blue",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "local",
      template: "agua",
      skin: "paper",
      example: true,
      connector: null,
      stateSchema: {
        agua: { type: "counter", initial: 3, min: 0, max: 20, label: "Copos hoje" },
        goal: { type: "counter", initial: 8, min: 1, max: 16, label: "Meta" },
        habits: {
          type: "list",
          initial: [
            { t: "Alongar 5 min", done: true },
            { t: "Caminhar 20 min", done: false },
            { t: "Dormir 8 h", done: false },
          ],
          maxItems: 12,
          maxLength: 120,
        },
      },
      actions: {
        drink: { kind: "state", label: "Somar um copo", ops: [{ op: "inc", path: "agua", by: 1 }] },
        undrink: { kind: "state", label: "Subtrair um copo", ops: [{ op: "dec", path: "agua", by: 1 }] },
        reset: { kind: "reset", label: "Zerar" },
      },
      blocks: [
        { id: "a1", type: "text", style: "title", text: "Contador de água" },
        { id: "a2", type: "number", label: "Copos hoje", bind: "agua" },
        { id: "a3", type: "progress", label: "Meta de hoje", key: "agua", max: 8 },
      ],
    },
  },
  {
    id: "pedidos",
    name: "Pedidos da planilha",
    description: "Pedidos, vendas, mini-gráfico da semana e perguntas no widget.",
    icon: "table",
    example: true,
    initialData: {
      updatedAt: "14:00",
      week: [5, 7, 6, 8, 9, 7, 4],
      items: [
        { t: "#1042 · Ana P. · R$ 178,20", s: "Enviado", tone: "ok" },
        { t: "#1043 · Bruno L. · R$ 254,88", s: "A separar", tone: "warn" },
        { t: "#1044 · Carla M. · R$ 169,56", s: "A separar", tone: "warn" },
        { t: "#1045 · Diego S. · R$ 135,00", s: "Enviado", tone: "ok" },
        { t: "#1046 · Eva R. · R$ 96,40", s: "A separar", tone: "warn" },
      ],
      p_items: [
        {
          id: "o1",
          t: "Toalhas de algodão, jogo de banho",
          meta: "#1042 · Vancouver · Enviado",
          valor: "R$ 178,20",
          status: "Enviado",
          tone: "ok",
        },
        {
          id: "o2",
          t: "Tapete de juta x2, jogo de sala",
          meta: "#1043 · San Diego · A separar",
          valor: "R$ 254,88",
          status: "A separar",
          tone: "warn",
        },
        {
          id: "o3",
          t: "Jogo de cama, manta de linho",
          meta: "#1044 · Leeds · A separar",
          valor: "R$ 169,56",
          status: "A separar",
          tone: "warn",
        },
        {
          id: "o4",
          t: "Manta de linho, caneca de cerâmica",
          meta: "#1045 · Montreal · Enviado",
          valor: "R$ 135,00",
          status: "Enviado",
          tone: "ok",
        },
        {
          id: "o5",
          t: "Cesto de palha, copos de vidro",
          meta: "#1046 · Lisboa · A separar",
          valor: "R$ 96,40",
          status: "A separar",
          tone: "warn",
        },
      ],
    },
    spec: {
      version: 1,
      title: "Pedidos da planilha",
      icon: "table",
      accent: "amber",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "live",
      template: "pedidos",
      skin: "warn",
      example: true,
      connector: CONNECTOR_PEDIDOS,
      dataSchema: { updatedAt: "string", items: "list", p_items: "list" },
      stateSchema: {},
      actions: {
        ask: { kind: "ask", label: "Perguntar aos pedidos", placeholder: "Pergunte sobre os pedidos" },
        mark_sent: {
          kind: "write",
          label: "Marcar #1043 como enviado",
          tool: "planilha.mark_sent",
          requiresConfirm: true,
        },
      },
      blocks: [
        { id: "d1", type: "text", style: "title", text: "Pedidos da planilha" },
        { id: "d2", type: "list", label: "Últimos pedidos", bindItems: "items" },
        { id: "d3", type: "button", label: "Perguntar aos pedidos", action: "ask", actionKey: "ask" },
        { id: "d4", type: "button", label: "Marcar #1043 como enviado", action: "write", actionKey: "mark_sent" },
      ],
    },
  },
  {
    id: "mercado",
    name: "Mercado por corredor",
    description: "Lista separada por corredor, com checks e digitação por folha.",
    icon: "checkbox",
    example: true,
    initialData: {},
    spec: {
      version: 1,
      title: "Mercado por corredor",
      icon: "checkbox",
      accent: "teal",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "local",
      template: "mercado",
      skin: "ok",
      example: true,
      connector: null,
      stateSchema: {
        items: {
          type: "list",
          initial: [
            { id: "m1", t: "Bananas", aisle: "Feira", done: false },
            { id: "m2", t: "Maçãs", aisle: "Feira", done: true },
            { id: "m3", t: "Pão de forma", aisle: "Padaria", done: false },
            { id: "m4", t: "Leite", aisle: "Laticínios", done: false },
            { id: "m5", t: "Queijo", aisle: "Laticínios", done: true },
            { id: "m6", t: "Arroz", aisle: "Mercearia", done: false },
            { id: "m7", t: "Café", aisle: "Mercearia", done: false },
          ],
          maxItems: 50,
          maxLength: 120,
        },
        pao: { type: "bool", initial: false, label: "Pão" },
      },
      actions: {
        add_item: { kind: "state", label: "Adicionar item", ops: [] },
      },
      blocks: [
        { id: "g1", type: "text", style: "title", text: "Mercado por corredor" },
        { id: "g2", type: "list", label: "Lista", bindItems: "items" },
        { id: "g3", type: "check", label: "Pão", key: "pao" },
        { id: "g4", type: "button", label: "Adicionar item", action: "state", actionKey: "add_item" },
      ],
    },
  },
  {
    id: "contagem",
    name: "Contagem regressiva",
    description: "Dias até uma data com marcos de exemplo. Funciona offline.",
    icon: "clock",
    example: true,
    initialData: { targetDate: "2027-01-15T12:00:00-03:00" },
    spec: {
      version: 1,
      title: "Contagem regressiva",
      icon: "clock",
      accent: "lime",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "local",
      template: "contagem",
      skin: "ink",
      example: true,
      connector: null,
      dataSchema: { targetDate: "datetime" },
      stateSchema: {
        marcos: {
          type: "list",
          initial: [
            { t: "Reservar hospedagem", done: true },
            { t: "Comprar passagem", done: false },
            { t: "Fazer as malas", done: false },
          ],
          maxItems: 20,
          maxLength: 120,
        },
      },
      actions: {},
      blocks: [
        { id: "c1", type: "text", style: "title", text: "Lançamento do app" },
        { id: "c2", type: "number", label: "Faltam (dias)", compute: "countdown" },
        { id: "c3", type: "text", style: "meta", text: "15 de janeiro de 2027 · exemplo" },
      ],
    },
  },
  {
    id: "habitos",
    name: "Hábitos",
    description: "Checks por dia, estado local e funciona offline.",
    icon: "checkbox",
    example: true,
    initialData: {},
    spec: {
      version: 1,
      title: "Hábitos",
      icon: "checkbox",
      accent: "green",
      platforms: ["ios", "android", "web", "desktop"],
      kind: "local",
      template: "habitos",
      skin: "paper",
      example: true,
      connector: null,
      stateSchema: {
        habits: {
          type: "list",
          initial: [
            { t: "Beber 8 copos de água", done: false },
            { t: "Alongar 5 min", done: false },
            { t: "Caminhar 20 min", done: false },
            { t: "Dormir 8 h", done: false },
          ],
          maxItems: 12,
          maxLength: 120,
        },
      },
      actions: {
        reset: { kind: "reset", label: "Limpar checks de hoje" },
      },
      blocks: [
        { id: "h1", type: "text", style: "title", text: "Hábitos de hoje" },
        {
          id: "h2",
          type: "list",
          label: "Hábitos",
          items: [
            { t: "Beber 8 copos de água", s: "", tone: "" },
            { t: "Alongar 5 min", s: "", tone: "" },
            { t: "Caminhar 20 min", s: "", tone: "" },
            { t: "Dormir 8 h", s: "", tone: "" },
          ],
        },
        { id: "h3", type: "button", label: "Limpar checks de hoje", action: "reset", actionKey: "reset" },
      ],
    },
  },
];

function validated(template: HomeWidgetTemplate): HomeWidgetTemplate {
  const checked = validateHomeWidgetSpec(template.spec);
  if (!checked.ok) {
    throw new Error(
      `Invalid built-in home widget template ${template.id}: ${checked.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`,
    );
  }
  return { ...template, spec: checked.value };
}

/** Templates shown in the gallery and served by GET /home-widgets/templates. */
export const HOME_WIDGET_TEMPLATES: readonly HomeWidgetTemplate[] = rawTemplates.map(validated);

/** Kept for compatibility: the extra fixture now lives in the gallery too. */
export const HOME_WIDGET_EXTRA_TEMPLATES: readonly HomeWidgetTemplate[] = [];

export const ALL_HOME_WIDGET_TEMPLATES: readonly HomeWidgetTemplate[] = [
  ...HOME_WIDGET_TEMPLATES,
  ...HOME_WIDGET_EXTRA_TEMPLATES,
];

export function homeWidgetTemplate(id: string): HomeWidgetTemplate | null {
  return ALL_HOME_WIDGET_TEMPLATES.find((t) => t.id === id) ?? null;
}

/** A blank local widget for the visual editor (one title block). */
export const BLANK_HOME_WIDGET_SPEC: HomeWidgetSpec = (() => {
  const checked = validateHomeWidgetSpec({
    version: 1,
    title: "Novo widget",
    icon: "widgets",
    accent: "lime",
    platforms: ["ios", "android", "web", "desktop"],
    kind: "local",
    template: "custom",
    skin: "paper",
    connector: null,
    stateSchema: {
      contador: { type: "counter", initial: 0, min: 0, max: 999, label: "Contador" },
      check: { type: "bool", initial: false, label: "Check" },
    },
    actions: {
      incrementar: { kind: "state", label: "Somar 1", ops: [{ op: "inc", path: "contador", by: 1 }] },
    },
    blocks: [
      { id: "b1", type: "text", style: "title", text: "Novo widget" },
      { id: "b2", type: "counter", label: "Contador", key: "contador" },
      { id: "b3", type: "check", label: "Check", key: "check" },
      { id: "b4", type: "button", label: "Somar 1", action: "state", actionKey: "incrementar" },
    ],
  });
  if (!checked.ok) throw new Error("Blank home widget spec is invalid");
  return checked.value;
})();
