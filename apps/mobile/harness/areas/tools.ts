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
  assignees: [{ type: "person", id: ME_ID }],
  createdAt: ago(60 * 24 * (i + 1)),
  updatedAt: ago(60 * (i + 1)),
}));

const ROUTINES = [
  ["Relatório toda sexta", "a-doug"],
  ["Posts da semana", "a-rosa"],
  ["Cobranças do mês", "a-kiara"],
  ["Backup dos vídeos", "a-sony"],
  ["Ronda da manhã", "a-doug"],
  ["Métricas do Ipê", "a-junin"],
].map(([name, agentId], i) => ({
  id: `00000000-0000-4000-8000-0000000008${String(i + 10).padStart(2, "0")}`,
  name,
  agentId,
  active: true,
  state: "active",
  nextRunAt: ago(-60 * (i + 2)),
  createdAt: ago(60 * 24 * 20),
  pausedReason: null,
  failuresInRow: 0,
  waitingFor: null,
}));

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
