/**
 * The screen harness's fixtures for the Marketplace (harness/README.md, docs/adr/doug-0114-marketplace-bots-skills.md):
 * one team for a project, two bots, two skills, and the Doug team's highlight with MARK and his traffic crew missing
 * from the sample studio (ROSA is already on it).
 */
import { type Fixture, get } from "../kit";

const look = (color: string, eyes = "round", accessory = "none") => ({ color, eyes, accessory });

const member = (handle: string, name: string, role: string, line: string, reportsTo: string | null = null) => ({
  handle,
  name,
  role,
  line,
  qg: reportsTo ?? handle,
  channel: null,
  reportsTo,
  needsComputer: false,
  rightHand: false,
});

const DOUG = {
  id: "doug",
  name: "Time Doug",
  members: [
    member(
      "mark",
      "MARK",
      "Líder do QG de Tráfego",
      "Cuida dos anúncios pagos de ponta a ponta com o time de tráfego e fala de quanto gastou, quanto entrou e o que vem.",
    ),
    member(
      "estrategista-midia",
      "Estrategista de Mídia",
      "Estrategista de Mídia do QG de Tráfego",
      "Monta a estrutura das campanhas e escolhe os testes da semana.",
      "mark",
    ),
    member(
      "analista-resultado",
      "Analista de Resultado",
      "Analista de Resultado do QG de Tráfego",
      "Lê a conta de anúncios e as vendas reais e diz o que cortar e o que escalar.",
      "mark",
    ),
    member(
      "operador",
      "Operador",
      "Operador do QG de Tráfego",
      "Executa na conta de anúncios as ordens aprovadas do MARK.",
      "mark",
    ),
    member(
      "chess",
      "CHESS",
      "Estrategista de marketing",
      "Lê a marca e o momento, pesquisa o que funciona no nicho e entrega a estratégia e a copy de cada peça.",
    ),
    member("rosa", "ROSA", "Diretora de arte", "Faz capas, carrosséis, posts e stories na identidade da marca."),
  ],
  needsComputer: [],
  present: ["rosa"],
};

const base = {
  description: "",
  tags: [],
  source: "builtin",
  visibility: "curated",
  version: 1,
  installed: false,
  installedVersion: null,
  updateAvailable: false,
  canPublishVersion: false,
  installCount: 0,
  canDelete: false,
  createdAt: null,
};

const CATALOG = {
  categories: ["marketing", "sales", "support", "design"],
  operations: [
    {
      id: "op-loja",
      slug: "loja-online",
      name: "Loja online",
      summary: "Um time que cuida da vitrine, do atendimento e das campanhas de uma loja.",
      description: "",
      category: "sales",
      tags: [],
      authorName: "DougBot",
      connectors: [],
      members: [
        {
          key: "gerente",
          title: "Gerente",
          lead: true,
          role: "Lidera a loja",
          summary: "",
          appearance: look("lime"),
          skills: [],
          routines: [{ name: "Resumo do dia", cron: "0 18 * * *", rule: null }],
        },
        {
          key: "atende",
          title: "Atendimento",
          lead: false,
          role: "Responde clientes",
          summary: "",
          appearance: look("sky"),
          skills: [],
          routines: [],
        },
        {
          key: "vitrine",
          title: "Vitrine",
          lead: false,
          role: "Fotos e descrições",
          summary: "",
          appearance: look("pink", "happy"),
          skills: [],
          routines: [{ name: "Produtos novos", cron: "0 9 * * 1", rule: null }],
        },
      ],
    },
  ],
  bots: [
    {
      ...base,
      id: "bot-sdr",
      slug: "sdr",
      name: "Bia",
      handle: "bia",
      role: "SDR",
      summary: "Qualifica quem chega e marca a conversa com o time de vendas.",
      category: "sales",
      appearance: look("amber"),
      instructions: "",
      knowledge: [{ kind: "rule", text: "", pinned: false }],
      skills: [{ slug: "cold-email", name: "Primeiro contato", description: "" }],
      authorName: "DougBot",
      installedAgentId: null,
    },
    {
      ...base,
      id: "feed-suporte",
      slug: "suporte",
      name: "Téo",
      handle: "teo",
      role: "Suporte",
      summary: "Responde dúvidas de clientes com o que está na base de ajuda.",
      category: "support",
      appearance: look("sky", "happy"),
      instructions: "",
      knowledge: [],
      skills: [],
      authorName: "Comunidade",
      source: "feed",
      visibility: "public",
      installed: true,
      installedAgentId: "a-rosa",
    },
  ],
  skills: [
    {
      ...base,
      id: "skill-cold",
      slug: "cold-email",
      name: "Primeiro contato",
      summary: "Escreve o primeiro e-mail para um lead, curto e com uma pergunta.",
      body: "",
      category: "sales",
      authorName: "DougBot",
      installedSkillId: null,
      assignedAgentIds: [],
      usedByBots: [],
    },
    {
      ...base,
      id: "skill-pauta",
      slug: "pauta-semana",
      name: "Pauta da semana",
      summary: "Monta a pauta de posts da semana a partir das datas e do que vendeu.",
      body: "",
      category: "marketing",
      authorName: "DougBot",
      installed: true,
      installedSkillId: "s-pauta",
      assignedAgentIds: ["a-rosa"],
      usedByBots: [],
    },
  ],
  editableAgents: [
    {
      id: "a-rosa",
      name: "Rosa",
      handle: "rosa",
      role: "Diretora de arte",
      appearance: look("pink"),
      photo: null,
      isRightHand: false,
      enabledSkillIds: [],
      enabledSkillSlugs: [],
    },
    {
      id: "a-kiara",
      name: "Kiara",
      handle: "kiara",
      role: "Financeiro",
      appearance: look("lime"),
      photo: null,
      isRightHand: false,
      enabledSkillIds: [],
      enabledSkillSlugs: [],
    },
  ],
  permissions: { canImportBots: true, canInstallTeamSkills: true, canPublish: true, canSendToFeed: true },
};

export const MARKETPLACE_FIXTURES: Fixture[] = [
  get("/marketplace", CATALOG),
  get("/team-templates", { templates: [], doug: DOUG }),
];
