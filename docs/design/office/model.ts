export type Agent = "rosa" | "junin" | "mark" | "sony" | "kiara" | "chess";
export type Status = "running" | "waiting" | "free";
export type Step = [start: number, title: string, operation: string];
type Desk = {
  id: Agent;
  name: string;
  role: string;
  task: string;
  app: string;
  elapsed: number;
  duration: number;
  steps: Step[];
};

export const team: Desk[] = [
  {
    id: "rosa",
    name: "Rosa",
    role: "Design",
    task: "Carrossel da campanha Flora",
    app: "Editor de design",
    elapsed: 290,
    duration: 540,
    steps: [
      [0, "Leu o briefing da campanha", "Drive · Flora / Briefing de verão.pdf"],
      [65, "Criou a paleta e as ilustrações", "Tela de desenho · 3 ilustrações vetoriais"],
      [194, "Montou a capa do carrossel", "Flora · Capa · 1080 × 1350 px"],
      [275, "Ajustando a tipografia do slide 2", "Texto · Slide 2 · Entrelinha e alinhamento"],
      [357, "Finalizando o terceiro slide", "Tela de desenho · Slide 3 · Área segura"],
      [455, "Exportando os três slides", "Drive · Flora / Carrossel · 3 arquivos PNG"],
    ],
  },
  {
    id: "junin",
    name: "Junin",
    role: "Desenvolvimento",
    task: "Correção do checkout",
    app: "Editor de código",
    elapsed: 389,
    duration: 480,
    steps: [
      [0, "Reproduziu a falha no pagamento", "checkout.test.ts · Cupom aplicado duas vezes"],
      [84, "Localizou o cálculo duplicado", "checkout.ts · calculateTotal()"],
      [195, "Corrigiu o total do pedido", "checkout.ts · 3 linhas alteradas"],
      [321, "Rodando os testes de pagamento", "bun test checkout.test.ts"],
      [432, "Verificando o resultado no navegador", "checkout.local · Carrinho com cupom de 10%"],
    ],
  },
  {
    id: "mark",
    name: "Mark",
    role: "Tráfego pago",
    task: "Desempenho dos anúncios",
    app: "Painel de mídia",
    elapsed: 145,
    duration: 480,
    steps: [
      [0, "Carregou os dados da semana", "Relatório de mídia · 3 campanhas · 7 dias"],
      [72, "Conferiu o investimento total", "Planilha · Investimento · R$ 3.240,00"],
      [135, "Comparando o retorno de 3 campanhas", "Planilha · Receita atribuída / investimento"],
      [281, "Separando os anúncios mais rentáveis", "Painel de mídia · Retorno acima de 4×"],
      [375, "Preparando o resumo da semana", "Drive · Mídia / Resumo semanal.pdf"],
    ],
  },
  {
    id: "sony",
    name: "Sony",
    role: "Vídeo",
    task: "Teaser da Serra Azul",
    app: "Editor de vídeo",
    elapsed: 484,
    duration: 1200,
    steps: [
      [0, "Importou 12 cenas", "Drive · Serra Azul / Originais"],
      [180, "Montou a sequência de abertura", "Linha do tempo · 00:00 até 00:08"],
      [402, "Ajustando as cores da abertura", "Cena 04 · Exposição e balanço de branco"],
      [648, "Revisando a transição entre cenas", "Linha do tempo · Cenas 04 e 05"],
      [855, "Exportando o vídeo em 4K", "Serra Azul.mp4 · 3840 × 2160 · 24 fps"],
    ],
  },
  {
    id: "kiara",
    name: "Kiara",
    role: "Financeiro",
    task: "Envio da fatura da Aurora",
    app: "E-mail",
    elapsed: 318,
    duration: 150,
    steps: [
      [0, "Conferiu os dados da Aurora", "Financeiro · Contrato mensal"],
      [48, "Preparou a fatura e o e-mail", "Rascunhos · Fatura Aurora.pdf"],
      [120, "Aguardando sua aprovação para enviar", "E-mail retido · Nenhuma mensagem enviada"],
    ],
  },
  {
    id: "chess",
    name: "Chess",
    role: "Estratégia",
    task: "Plano editorial de janeiro",
    app: "Documentos",
    elapsed: 1560,
    duration: 720,
    steps: [
      [0, "Revisou o calendário da marca", "Agenda · Janeiro"],
      [180, "Selecionou as pautas", "Planejamento · 12 temas"],
      [520, "Salvou o plano editorial", "Drive · Estratégia / Janeiro.pdf"],
    ],
  },
];

export function snapshot(desk: Desk, seconds: number, approval: number | null) {
  const request = desk.id === "kiara";
  const waiting = request && approval === null;
  const elapsed = desk.elapsed + seconds;
  const approvedAt = request && approval !== null ? desk.elapsed + approval : null;
  const duration = approvedAt === null ? desk.duration : approvedAt + 30;
  const status: Status = waiting ? "waiting" : elapsed >= duration ? "free" : "running";
  const steps = desk.steps.filter(([start]) => start <= elapsed);
  if (approvedAt !== null)
    steps.push([approvedAt, "Simulando o envio da fatura", "Aprovação registrada apenas nesta demonstração"]);
  if (status === "free")
    steps.push([duration, "Tarefa concluída", request ? "Simulação encerrada sem enviar e-mail" : desk.task]);
  const current = steps.at(-1);
  if (!current) throw new Error(`Missing first step for ${desk.id}`);
  const since = waiting ? elapsed - current[0] : status === "free" ? elapsed - duration : elapsed;
  return { ...desk, steps, status, since, elapsed, duration, current };
}
export type Station = ReturnType<typeof snapshot>;
export function time(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return "menos de 1 min";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}
export function eta(station: Station) {
  if (station.status !== "running") return "";
  const remaining = station.duration - station.elapsed;
  return remaining < 60 ? "< 1 min" : `≈ ${Math.round(remaining / 60)} min`;
}
