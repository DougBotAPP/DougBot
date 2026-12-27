import type { BotSeed, LocalizedText } from "./catalog";
import type { OperationSeed } from "./operation-types";

const text = (pt: string, en: string): LocalizedText => ({ pt, en });

interface Sector {
  slug: string;
  name: LocalizedText;
  summary: LocalizedText;
  flow: LocalizedText;
  category: OperationSeed["category"];
  tags: OperationSeed["tags"];
  connectors: string[];
  checklist: LocalizedText[];
  examples: LocalizedText[];
  /** The first specialist coordinates the handoffs. */
  team: {
    key: string;
    title: LocalizedText;
    skills: [string, string];
    routine: LocalizedText;
    cron: string;
    task: LocalizedText;
    indicator: LocalizedText;
  }[];
}

function buildSectors(): Sector[] {
  return [
    {
      slug: "agencia-marketing",
      name: text("Agência de marketing", "Marketing agency"),
      summary: text(
        "Do briefing ao custo por lead, com revisão antes de publicar.",
        "From brief to cost per lead, with a review before publishing.",
      ),
      flow: text(
        "Tráfego define o público e a meta. Copy prepara a mensagem, Designer e Editor montam a peça. Tráfego reúne as versões para aprovação.",
        "Paid media defines the audience and goal. Copy prepares the message, Design and Editing assemble the ad. Paid media brings the versions together for approval.",
      ),
      category: "marketing",
      tags: { pt: ["campanhas", "criativos", "mídia paga"], en: ["campaigns", "creatives", "paid media"] },
      connectors: ["drive", "frameio", "meta-ads"],
      checklist: [
        text(
          "Separe no Drive o briefing, a marca e as peças aprovadas de cada cliente.",
          "Separate each client's brief, brand kit and approved assets in Drive.",
        ),
        text(
          "Confira a versão e os comentários do corte no Frame.io.",
          "Check the cut version and review comments in Frame.io.",
        ),
        text(
          "Confira a conta, a moeda e o evento de conversão no Meta Ads sem liberar alterações.",
          "Check the Meta Ads account, currency and conversion event without granting edits.",
        ),
      ],
      examples: [
        text(
          "Monte duas versões de um anúncio de café por assinatura para quem trabalha em casa.",
          "Draft two coffee subscription ads for people who work from home.",
        ),
        text(
          "Com R$ 480 de gasto e 24 leads válidos, calcule o custo por lead e proponha um teste.",
          "With $480 spent and 24 valid leads, calculate cost per lead and suggest a test.",
        ),
      ],
      team: [
        {
          key: "trafego",
          title: text("Tráfego", "Paid media"),
          skills: ["relatorio-de-kpis", "controle-de-gastos"],
          routine: text("Desempenho das campanhas", "Campaign performance"),
          cron: "0 9 * * 1-5",
          task: text(
            "Compare os anúncios de ontem com os sete dias anteriores por público. Sugira um teste sem alterar a verba.",
            "Compare yesterday's ads against the previous seven days by audience. Suggest a test without changing spend.",
          ),
          indicator: text(
            "Custo por lead = gasto dividido pelos leads válidos.",
            "Cost per lead = spend divided by valid leads.",
          ),
        },
        {
          key: "designer",
          title: text("Designer", "Designer"),
          skills: ["critica-de-design", "checklist-qa"],
          routine: text("Revisão das peças", "Creative review"),
          cron: "0 10 * * 1-5",
          task: text(
            "Revise as artes que vencem hoje por formato. Marque cortes, contraste e desvios da marca e sugira a composição corrigida.",
            "Check artwork due today by format. Flag cropping, contrast and brand issues and suggest a corrected layout.",
          ),
          indicator: text(
            "Peças pendentes = artes com prazo hoje sem aprovação.",
            "Pending assets = artwork due today without approval.",
          ),
        },
        {
          key: "editor",
          title: text("Editor", "Video editor"),
          skills: ["roteiro-video-curto", "checklist-qa"],
          routine: text("Cortes para revisão", "Cuts for review"),
          cron: "0 14 * * 1-5",
          task: text(
            "Leia os comentários da última versão de cada vídeo. Ordene os ajustes por segundo e destaque falhas de legenda ou áudio.",
            "Read comments on each video's latest cut. Order fixes by timecode and flag caption or audio issues.",
          ),
          indicator: text(
            "Ajustes em aberto = comentários sem resolução na versão atual.",
            "Open fixes = unresolved comments on the current cut.",
          ),
        },
        {
          key: "copy",
          title: text("Copy", "Copywriter"),
          skills: ["copywriting-conversao", "calendario-editorial"],
          routine: text("Textos para teste", "Copy for testing"),
          cron: "30 9 * * 1-5",
          task: text(
            "Para cada briefing novo, escreva dois títulos com uma única diferença e uma chamada para ação. Sinalize promessas sem prova.",
            "For each new brief, draft two headlines varying one element and a call to action. Flag unsupported claims.",
          ),
          indicator: text(
            "Cobertura de testes = briefings com duas versões divididos pelos novos briefings.",
            "Test coverage = briefs with two variants divided by new briefs.",
          ),
        },
      ],
    },
    {
      slug: "ecommerce",
      name: text("E-commerce", "E-commerce"),
      summary: text(
        "Encontre pedidos atrasados, produtos em falta e trocas sem resposta.",
        "Find late orders, stockouts and unanswered returns.",
      ),
      flow: text(
        "Pedidos cruza pagamentos e expedição com Estoque. Atendimento prepara as respostas e Pós-venda acompanha trocas até a resolução.",
        "Orders checks payments and shipping with Inventory. Support drafts replies and After-sales tracks returns through resolution.",
      ),
      category: "operations",
      tags: { pt: ["loja virtual", "pedidos", "pós-venda"], en: ["online store", "orders", "returns"] },
      connectors: ["google-sheets", "mercadopago", "zendesk"],
      checklist: [
        text(
          "Mapeie código do pedido, produto, saldo e prazo na planilha da loja.",
          "Map order ID, product, stock and deadline in the store spreadsheet.",
        ),
        text(
          "Compare uma venda de teste no Mercado Pago com o pedido, sem permissão de estorno.",
          "Match a test payment in Mercado Pago to its order without refund access.",
        ),
        text(
          "Confira as filas de entrega e troca do Zendesk e a política de devolução.",
          "Check shipping and return queues in Zendesk and the return policy.",
        ),
      ],
      examples: [
        text(
          "O pedido teste 42 foi pago ontem e ainda não tem rastreio. Prepare uma resposta sem prometer uma data.",
          "Test order 42 was paid yesterday and has no tracking. Draft a reply without promising a date.",
        ),
        text(
          "Restam 12 unidades e vendemos 4 por dia. A reposição chega em cinco dias. Qual é o risco?",
          "We have 12 units and sell four a day. Restocking takes five days. What is the risk?",
        ),
      ],
      team: [
        {
          key: "pedidos",
          title: text("Pedidos", "Orders"),
          skills: ["conciliacao-financeira", "relatorio-de-kpis"],
          routine: text("Fila de expedição", "Shipping queue"),
          cron: "0 8 * * *",
          task: text(
            "Cruze pedidos pagos com o rastreio pelo código. Liste os que ultrapassaram o prazo de expedição, do mais antigo primeiro.",
            "Match paid orders to tracking by ID. List orders past their shipping deadline, oldest first.",
          ),
          indicator: text(
            "Atrasos = pedidos pagos sem envio após o prazo, excluídos os cancelados.",
            "Late orders = paid orders not shipped by the deadline, excluding cancellations.",
          ),
        },
        {
          key: "atendimento",
          title: text("Atendimento", "Support"),
          skills: ["atendimento-empatia", "resumo-executivo"],
          routine: text("Fila de atendimento", "Support queue"),
          cron: "0 10 * * *",
          task: text(
            "Agrupe os chamados abertos por motivo e tempo de espera. Redija respostas com o último status verificado, sem expor dados pessoais.",
            "Group open tickets by reason and waiting time. Draft replies with the last verified status and no personal data.",
          ),
          indicator: text(
            "Espera inicial = mediana dos minutos até a primeira resposta ontem.",
            "Initial wait = median minutes to first reply yesterday.",
          ),
        },
        {
          key: "estoque",
          title: text("Estoque", "Inventory"),
          skills: ["relatorio-de-kpis", "documentacao-sop"],
          routine: text("Risco de ruptura", "Stockout risk"),
          cron: "30 8 * * *",
          task: text(
            "Compare a cobertura por produto com o prazo de reposição. Priorize os itens que acabam antes da próxima entrega e não faça compras.",
            "Compare each product's stock coverage with lead time. Rank products likely to run out before delivery without placing orders.",
          ),
          indicator: text(
            "Dias de cobertura = saldo disponível dividido pela venda média diária dos últimos sete dias.",
            "Days of cover = available stock divided by daily sales averaged over seven days.",
          ),
        },
        {
          key: "posvenda",
          title: text("Pós-venda", "After-sales"),
          skills: ["atendimento-empatia", "documentacao-sop"],
          routine: text("Trocas em aberto", "Open returns"),
          cron: "0 16 * * 1-5",
          task: text(
            "Revise as trocas abertas à luz da política vigente. Indique a próxima etapa e prepare um retorno sem autorizar estornos.",
            "Review open returns against the current policy. Identify the next step and draft a reply without approving refunds.",
          ),
          indicator: text(
            "Trocas paradas = solicitações abertas sem atualização há mais de dois dias úteis.",
            "Stalled returns = open requests with no update for over two business days.",
          ),
        },
      ],
    },
    {
      slug: "imobiliaria",
      name: text("Imobiliária", "Real estate agency"),
      summary: text(
        "Organize imóveis e interessados até a visita, sem reservar horários.",
        "Match listings and prospects and suggest viewing times without booking.",
      ),
      flow: text(
        "Captação confere o imóvel. Qualificação compara as preferências declaradas com as ofertas e encaminha opções ao Agendamento.",
        "Acquisition checks listings. Qualification matches stated preferences to offers and passes options to Scheduling.",
      ),
      category: "sales",
      tags: { pt: ["imóveis", "captação", "visitas"], en: ["listings", "acquisition", "viewings"] },
      connectors: ["airtable", "hubspot", "google-calendar"],
      checklist: [
        text(
          "Confira no Airtable preço, disponibilidade e autorização de anúncio de cada imóvel.",
          "Verify price, availability and listing consent for each property in Airtable.",
        ),
        text(
          "Mapeie no HubSpot as preferências declaradas e a autorização de contato.",
          "Map stated preferences and contact consent in HubSpot.",
        ),
        text(
          "Confira fuso e disponibilidade dos corretores no Google Agenda em modo de consulta.",
          "Check time zones and agent availability in Google Calendar with read access.",
        ),
      ],
      examples: [
        text(
          "Liste os dados que faltam para anunciar um apartamento de dois quartos sem preço confirmado.",
          "List missing details for a two-bedroom listing without a confirmed price.",
        ),
        text(
          "Cruze a preferência por sábado de manhã com os horários livres e sugira duas visitas.",
          "Match a Saturday morning preference with available slots and suggest two viewings.",
        ),
      ],
      team: [
        {
          key: "qualificacao",
          title: text("Qualificação", "Qualification"),
          skills: ["resumo-executivo", "atendimento-empatia"],
          routine: text("Interessados e imóveis compatíveis", "Prospect matches"),
          cron: "0 10 * * 1-5",
          task: text(
            "Compare bairro, orçamento e prazo declarados pelos novos interessados com imóveis disponíveis. Liste lacunas sem inferir características pessoais.",
            "Match new prospects' stated area, budget and timing to available listings. Flag gaps without inferring personal traits.",
          ),
          indicator: text(
            "Compatibilidade = interessados com ao menos uma opção divididos pelo total avaliado.",
            "Match rate = prospects with at least one option divided by all prospects assessed.",
          ),
        },
        {
          key: "captacao",
          title: text("Captação", "Acquisition"),
          skills: ["checklist-qa", "documentacao-sop"],
          routine: text("Cadastro dos imóveis", "Listing quality"),
          cron: "0 9 * * 1-5",
          task: text(
            "Revise os imóveis recebidos ontem. Separe duplicados e cadastros sem preço, fotos, disponibilidade ou autorização de anúncio.",
            "Review listings received yesterday. Separate duplicates and records missing a price, photos, availability or listing consent.",
          ),
          indicator: text(
            "Imóveis prontos = cadastros únicos com dados completos e autorização válida.",
            "Ready listings = unique, complete records with valid consent.",
          ),
        },
        {
          key: "agendamento",
          title: text("Agendamento", "Scheduling"),
          skills: ["atendimento-empatia", "documentacao-sop"],
          routine: text("Janelas para visitas", "Viewing slots"),
          cron: "0 14 * * 1-5",
          task: text(
            "Cruze pedidos de visita, disponibilidade do imóvel e agenda do corretor. Sugira dois horários com margem para deslocamento, sem agendar.",
            "Match viewing requests with listing and agent availability. Suggest two times allowing for travel without booking.",
          ),
          indicator: text(
            "Visitas pendentes = pedidos de visita sem horário confirmado.",
            "Pending viewings = requests without a confirmed time.",
          ),
        },
      ],
    },
    {
      slug: "clinica",
      name: text("Clínica", "Clinic"),
      summary: text(
        "Organize a recepção, identifique conflitos e prepare confirmações de consulta.",
        "Organize reception, flag conflicts and draft appointment confirmations.",
      ),
      flow: text(
        "Atendimento separa dúvidas administrativas. Agenda confere horários e Confirmação prepara lembretes. Use apenas códigos e horários, sem prontuários ou diagnósticos. Encaminhe questões de saúde à equipe clínica.",
        "Reception sorts administrative questions. Scheduling checks slots and Confirmation drafts reminders. Use only codes and times, no medical records or diagnoses. Refer health questions to clinical staff.",
      ),
      category: "support",
      tags: { pt: ["consultas", "recepção", "confirmação"], en: ["appointments", "reception", "confirmation"] },
      connectors: ["google-calendar", "google-sheets"],
      checklist: [
        text(
          "Use uma agenda de teste com horários livres e ocupados, sem nomes de pacientes.",
          "Use a test calendar with free and busy slots and no patient names.",
        ),
        text(
          "Separe uma planilha de códigos, horários e confirmações sem dados clínicos.",
          "Prepare a spreadsheet of codes, times and confirmations without clinical data.",
        ),
        text(
          "Valide o consentimento e o texto do lembrete com a recepção antes de qualquer envio.",
          "Verify consent and the reminder wording with reception before any send.",
        ),
      ],
      examples: [
        text(
          "Há consultas de 40 minutos às 9h e às 9h30 na mesma sala. Aponte o conflito.",
          "The same room has 40-minute appointments at 9 and 9:30. Flag the overlap.",
        ),
        text(
          "Rascunhe um lembrete neutro para amanhã às 14h sem mencionar nome ou especialidade.",
          "Draft a neutral reminder for tomorrow at 2 pm without a name or specialty.",
        ),
      ],
      team: [
        {
          key: "agenda",
          title: text("Agenda", "Scheduling"),
          skills: ["checklist-qa", "relatorio-de-kpis"],
          routine: text("Conflitos na agenda", "Calendar conflicts"),
          cron: "0 8 * * 1-5",
          task: text(
            "Confira os horários de hoje por sala e profissional. Aponte sobreposições e alternativas livres sem alterar a agenda.",
            "Check today's slots by room and practitioner. Flag overlaps and open alternatives without editing the calendar.",
          ),
          indicator: text(
            "Conflitos = pares de consultas que se sobrepõem na mesma sala ou com o mesmo profissional.",
            "Conflicts = overlapping appointment pairs sharing a room or practitioner.",
          ),
        },
        {
          key: "atendimento",
          title: text("Atendimento", "Reception"),
          skills: ["atendimento-empatia", "documentacao-sop"],
          routine: text("Pendências da recepção", "Reception backlog"),
          cron: "0 9 * * 1-5",
          task: text(
            "Classifique os pedidos administrativos por código e prazo. Rascunhe orientações de horário ou localização com base nas informações da clínica.",
            "Sort administrative requests by code and deadline. Draft hours or location guidance from clinic information.",
          ),
          indicator: text(
            "Fila da recepção = pedidos administrativos sem retorno até a abertura.",
            "Reception queue = administrative requests unanswered at opening time.",
          ),
        },
        {
          key: "confirmacao",
          title: text("Confirmação", "Confirmation"),
          skills: ["atendimento-empatia", "checklist-qa"],
          routine: text("Confirmações de amanhã", "Tomorrow's confirmations"),
          cron: "0 15 * * *",
          task: text(
            "Separe os horários de amanhã por confirmação. Para os pendentes com consentimento, prepare um modelo neutro sem dados de saúde e sem enviar.",
            "Group tomorrow's slots by confirmation. For pending slots with consent, draft a neutral template without health data and do not send it.",
          ),
          indicator: text(
            "Taxa de confirmação = consultas confirmadas divididas pelas previstas para amanhã, sem cancelamentos.",
            "Confirmation rate = confirmed appointments divided by tomorrow's bookings, excluding cancellations.",
          ),
        },
      ],
    },
    {
      slug: "infoprodutor",
      name: text("Infoprodutor", "Course creator"),
      summary: text(
        "Acompanhe o lançamento da primeira aula até a venda e o acesso do aluno.",
        "Track a launch from the first lesson through purchase and student access.",
      ),
      flow: text(
        "Lançamentos organiza as datas. Conteúdo prepara as aulas, Vendas verifica o funil e Suporte identifica alunos com dificuldade de acesso.",
        "Launches organizes dates. Content drafts lessons, Sales checks the funnel and Support identifies students with access issues.",
      ),
      category: "marketing",
      tags: { pt: ["curso", "vendas", "lançamentos"], en: ["courses", "sales", "launches"] },
      connectors: ["drive", "stripe", "intercom"],
      checklist: [
        text(
          "Selecione no Drive as aulas aprovadas e o calendário de inscrições.",
          "Select approved lessons and the enrollment calendar in Drive.",
        ),
        text(
          "Confira no Stripe o produto, o período e os pagamentos de teste em modo de consulta.",
          "Check the product, period and test payments in Stripe with read access.",
        ),
        text(
          "Mapeie no Intercom os chamados de acesso e a base de dúvidas frequentes.",
          "Map access tickets and the FAQ collection in Intercom.",
        ),
      ],
      examples: [
        text(
          "Transforme uma aula sobre orçamento em três posts com uma pergunta para cada um.",
          "Turn a lesson on budgeting into three posts with one question each.",
        ),
        text(
          "Compare 200 inscritos e 16 compras confirmadas. O que verificar antes de reabrir as inscrições?",
          "Compare 200 signups and 16 confirmed purchases. What should we check before reopening enrollment?",
        ),
      ],
      team: [
        {
          key: "lancamentos",
          title: text("Lançamentos", "Launches"),
          skills: ["documentacao-sop", "resumo-executivo"],
          routine: text("Próximos marcos da turma", "Cohort milestones"),
          cron: "0 8 * * 1-5",
          task: text(
            "Revise as entregas dos próximos três dias, da aula aberta ao fechamento das inscrições. Aponte dependências, responsáveis e decisões pendentes.",
            "Review deliverables for the next three days from the open lesson to enrollment close. Identify dependencies, owners and pending decisions.",
          ),
          indicator: text(
            "Marcos em risco = entregas nos próximos três dias com pendências bloqueantes.",
            "Milestones at risk = deliverables due within three days with blockers.",
          ),
        },
        {
          key: "conteudo",
          title: text("Conteúdo", "Content"),
          skills: ["calendario-editorial", "roteiro-video-curto"],
          routine: text("Pautas da semana", "Weekly topics"),
          cron: "0 9 * * 1",
          task: text(
            "Converta a aula aprovada mais recente em três pautas com objetivo, gancho e exercício. Marque as lacunas no calendário desta semana.",
            "Turn the latest approved lesson into three topics with a goal, hook and exercise. Flag gaps in this week's calendar.",
          ),
          indicator: text(
            "Cobertura editorial = pautas aprovadas divididas pelos espaços previstos na semana.",
            "Editorial coverage = approved topics divided by planned slots this week.",
          ),
        },
        {
          key: "vendas",
          title: text("Vendas", "Sales"),
          skills: ["copywriting-conversao", "relatorio-de-kpis"],
          routine: text("Conversão da turma", "Cohort conversion"),
          cron: "0 17 * * *",
          task: text(
            "Compare inscritos e compradores únicos da turma por origem. Desconte reembolsos, identifique quedas e proponha uma mudança de texto sem publicar.",
            "Compare unique signups and buyers by source for this cohort. Exclude refunds, flag drop-offs and propose a copy change without publishing.",
          ),
          indicator: text(
            "Conversão = compradores únicos da turma sem reembolso divididos pelos inscritos únicos.",
            "Conversion = unique non-refunded cohort buyers divided by unique signups.",
          ),
        },
        {
          key: "suporte",
          title: text("Suporte", "Support"),
          skills: ["atendimento-empatia", "documentacao-sop"],
          routine: text("Alunos sem acesso", "Students without access"),
          cron: "0 11 * * *",
          task: text(
            "Cruze chamados de acesso com pagamentos por código de compra. Sugira a etapa de suporte para cada caso sem alterar matrículas ou senhas.",
            "Match access tickets to payments by order ID. Suggest a support step for each case without changing enrollments or passwords.",
          ),
          indicator: text(
            "Falhas de acesso = compras pagas distintas com chamado de acesso aberto.",
            "Access failures = distinct paid orders with an open access ticket.",
          ),
        },
      ],
    },
  ];
}

let cachedSectors: Sector[] | null = null;
function getSectors(): Sector[] {
  if (!cachedSectors) cachedSectors = buildSectors();
  return cachedSectors;
}

const faces = [
  { color: "green", eyes: "round", accessory: "tie", shape: "squircle" },
  { color: "teal", eyes: "dots", accessory: "cap", shape: "quadrado" },
  { color: "amber", eyes: "wide", accessory: "beanie", shape: "hexagono" },
  { color: "rose", eyes: "happy", accessory: "headphones", shape: "petala" },
] as const satisfies readonly BotSeed["appearance"][];

const guidance = text(
  "Use apenas fontes autorizadas. Informe período, fonte e cálculo. Se faltarem dados ou o divisor for zero, indique o que falta sem inventar números. Entregue só uma análise ou um rascunho na conversa interna. Não envie, publique, compre, agende nem altere registros externos.",
  "Use only authorized sources. Show the period, source and calculation. For missing data or a zero denominator, state what is missing without guessing. Deliver only an analysis or draft in the internal conversation. Never send, publish, buy, book or edit external records.",
);

const inBoth = (write: (lang: keyof LocalizedText) => string) => text(write("pt"), write("en"));

function lazyArray<T>(load: () => T[]): T[] {
  return new Proxy([] as T[], {
    get(_target, prop) {
      const arr = load();
      const v = Reflect.get(arr, prop, arr);
      return typeof v === "function" ? v.bind(arr) : v;
    },
    has(_target, prop) {
      return Reflect.has(load(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(load());
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(load(), prop);
    },
    getPrototypeOf() {
      return Array.prototype;
    },
  });
}

let cachedSectorOperations: OperationSeed[] | null = null;
let cachedSectorBots: BotSeed[] | null = null;

/** Lazily builds and memoizes the sector operations (materialized only on first marketplace access). */
export function getSectorOperations(): OperationSeed[] {
  if (!cachedSectorOperations) {
    cachedSectorOperations = getSectors().map((s) => ({
      slug: s.slug,
      name: s.name,
      summary: s.summary,
      description: s.flow,
      category: s.category,
      tags: s.tags,
      connectors: s.connectors,
      guide: { indicators: s.team.map((m) => m.indicator), examples: s.examples, checklist: s.checklist },
      members: s.team.map((m, i) => ({
        bot: `${s.slug}-${m.key}`,
        key: m.key,
        title: m.title,
        lead: i === 0,
        routines: [
          {
            name: m.routine,
            cron: m.cron,
            prompt: inBoth((lang) => `{project}\n${m.task[lang]}\n${m.indicator[lang]}\n${guidance[lang]}`),
          },
        ],
      })),
      playbook: inBoth((lang) =>
        [
          `{project} · ${s.name[lang]}`,
          "{roster}",
          s.flow[lang],
          guidance[lang],
          lang === "pt" ? "Indicadores" : "Indicators",
          ...s.team.map((m) => m.indicator[lang]),
          lang === "pt" ? "Integrações a conferir" : "Integration checklist",
          ...s.checklist.map((line) => line[lang]),
          lang === "pt"
            ? "Exemplos fictícios, nunca use como dados reais"
            : "Fictional examples, never use as real data",
          ...s.examples.map((line) => line[lang]),
        ].join("\n"),
      ),
    }));
  }
  return cachedSectorOperations;
}

/** Lazily builds and memoizes the sector bots (materialized only on first marketplace access). */
export function getSectorBots(): BotSeed[] {
  if (!cachedSectorBots) {
    cachedSectorBots = getSectors().flatMap((s) =>
      s.team.map(
        (m, i): BotSeed => ({
          slug: `${s.slug}-${m.key}`,
          handle: `${s.slug}-${m.key}`,
          name: inBoth((lang) => `${s.name[lang]} · ${m.title[lang]}`),
          role: inBoth((lang) => `${m.title[lang]} · ${s.name[lang]}`),
          summary: m.task,
          description: s.flow,
          category: s.category,
          tags: s.tags,
          appearance: faces[i] ?? faces[0],
          instructions: inBoth((lang) =>
            [m.title[lang], s.flow[lang], m.task[lang], m.indicator[lang], guidance[lang]].join("\n"),
          ),
          knowledge: [
            { kind: "fact", title: m.routine, content: m.indicator },
            { kind: "note", title: text("Fluxo do time", "Team workflow"), content: s.flow },
            { kind: "lesson", title: text("Revisão humana", "Human review"), content: guidance },
          ],
          skillSlugs: m.skills,
        }),
      ),
    );
  }
  return cachedSectorBots;
}

/** The card, the team's pinned playbook and the scheduled reports share the very same measures. */
export const sectorOperations: OperationSeed[] = lazyArray(getSectorOperations);

export const sectorBots: BotSeed[] = lazyArray(getSectorBots);
