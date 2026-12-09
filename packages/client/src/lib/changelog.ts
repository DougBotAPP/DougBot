/**
 * Novidades: what changed in DougBot, in the words of the people who use it (docs/adr/doug-0166-novidades.md). Shown
 * by the rail's "…" › Novidades on the web, never as a chat message: a deploy that posted its commits into a channel
 * spoke as the owner, in commit words. Each entry is written by hand when a change reaches people; a commit's subject,
 * a pull request's number or a hash never goes here (`packages/client/test/changelog.test.ts` holds it).
 */

/** What kind of change: something new, something that works better, something that was broken and now isn't. */
export type ChangeKind = "new" | "better" | "fixed";

/** The words of one entry in one language. */
export interface ChangeWords {
  /** What changed, as a person would say it ("Aprovações entendem o que você escreve"). */
  title: string;
  /** One or two sentences on what it means for the reader. */
  body: string;
  /** An example: what the person does or says, and what happens. */
  example?: { ask: string; result: string };
}

export interface ChangeEntry {
  /** Unique and stable: what "seen" remembers. */
  id: string;
  /** The day it reached production, `YYYY-MM-DD`. */
  date: string;
  kind: ChangeKind;
  /** The kit's icon name for the entry's tile. */
  icon: string;
  /** Where it lives, to try it (a path under the workspace, `/org/<org>` added by the app). */
  where?: string;
  pt: ChangeWords;
  en: ChangeWords;
}

/** Newest first. A new entry goes on top. */
export const CHANGELOG: readonly ChangeEntry[] = [
  {
    id: "2026-12-09-approvals-in-words",
    date: "2026-12-09",
    kind: "better",
    icon: "approve",
    pt: {
      title: "Aprovações entendem o que você escreve",
      body: "Um sim ou não dito na conversa decide os cartões que estão esperando. E se você pedir para não ser perguntado um por um, isso vale para os próximos.",
      example: {
        ask: "Pode aprovar todos, não precisa me perguntar um por um.",
        result: "Os cartões abertos são aprovados e os próximos do mesmo tipo seguem sem perguntar.",
      },
    },
    en: {
      title: "Approvals understand what you write",
      body: "A yes or no said in the conversation decides the cards that are waiting. Ask not to be asked one by one and it holds for the next ones too.",
      example: {
        ask: "Go ahead and approve them all, no need to ask me one by one.",
        result: "The open cards are approved and the next ones of the same kind go ahead without asking.",
      },
    },
  },
  {
    id: "2026-12-09-whatsapp-direction",
    date: "2026-12-09",
    kind: "new",
    icon: "phone",
    where: "/whatsapp",
    pt: {
      title: "Oriente o WhatsApp conversando",
      body: "O que você diz no chat sobre como o número deve atender vira regra do número. Não precisa abrir configuração.",
      example: {
        ask: "No WhatsApp, responda clientes só em horário comercial e sempre com o nome deles.",
        result: "O agente do número passa a seguir isso nas próximas conversas.",
      },
    },
    en: {
      title: "Steer WhatsApp by talking",
      body: "What you say in the chat about how the number should answer becomes the number's rule. No settings to open.",
      example: {
        ask: "On WhatsApp, answer customers only during business hours and always by their name.",
        result: "The number's agent follows it from the next conversation on.",
      },
    },
  },
  {
    id: "2026-12-09-design-as-instagram",
    date: "2026-12-09",
    kind: "new",
    icon: "image",
    where: "/review",
    pt: {
      title: "Peças de design aparecem como o post vai ficar",
      body: "Quando um agente manda uma arte para revisão, ela aparece no chat do jeito que vai sair no Instagram, com legenda e corte.",
      example: {
        ask: "Faz o carrossel de lançamento e me manda para revisar.",
        result: "O carrossel chega no chat como um post do Instagram, pronto para aprovar ou pedir ajuste.",
      },
    },
    en: {
      title: "Design pieces show as the post will look",
      body: "When an agent sends artwork for review, the chat shows it the way it will look on Instagram, caption and crop included.",
      example: {
        ask: "Make the launch carousel and send it for review.",
        result: "The carousel arrives in the chat as an Instagram post, ready to approve or send back.",
      },
    },
  },
  {
    id: "2026-12-09-team-sectors",
    date: "2026-12-09",
    kind: "new",
    icon: "layers",
    pt: {
      title: "Setores da equipe na lista de conversas",
      body: "As conversas ficam agrupadas pelos setores da equipe. Cada setor recolhe, ou vira uma aba no topo da lista.",
    },
    en: {
      title: "Team sectors in the conversation list",
      body: "Conversations are grouped by the team's sectors. Each one folds away, or becomes a tab at the top of the list.",
    },
  },
  {
    id: "2026-12-09-agent-settings-one-panel",
    date: "2026-12-09",
    kind: "better",
    icon: "settings",
    where: "/team",
    pt: {
      title: "Configurações do agente num painel só",
      body: "Instruções, IA, acessos e rotinas de um agente ficam no mesmo lugar, sem pular de tela em tela.",
    },
    en: {
      title: "An agent's settings in one panel",
      body: "An agent's instructions, AI, access and routines are in one place, with no jumping between screens.",
    },
  },
  {
    id: "2026-12-09-routine-findings-home",
    date: "2026-12-09",
    kind: "better",
    icon: "routines",
    where: "/home",
    pt: {
      title: "O que uma rotina encontra vai para o Início",
      body: "Os achados das rotinas aparecem no Início em vez de encher a conversa. A conversa fica para o que você pediu.",
      example: {
        ask: "Rotina: toda manhã, veja se algum concorrente postou algo novo.",
        result: "O resumo da manhã aparece no Início, e a conversa com o agente continua limpa.",
      },
    },
    en: {
      title: "What a routine finds goes to Home",
      body: "Routine findings show on Home instead of filling the conversation. The conversation stays for what you asked.",
      example: {
        ask: "Routine: every morning, check whether a competitor posted something new.",
        result: "The morning summary shows on Home, and the conversation with the agent stays clean.",
      },
    },
  },
  {
    id: "2026-12-09-long-pages",
    date: "2026-12-09",
    kind: "better",
    icon: "globe",
    pt: {
      title: "Agentes leem páginas longas inteiras",
      body: "Uma página grande é lida por partes: o começo, um mapa das seções e o trecho que importa. Nada fica cortado no meio.",
      example: {
        ask: "Resume os termos de uso desse site e me diz o que fala sobre reembolso.",
        result: "O agente acha a seção de reembolso mesmo no fim de uma página enorme.",
      },
    },
    en: {
      title: "Agents read long pages whole",
      body: "A big page is read in parts: the start, a map of its sections and the passage that matters. Nothing gets cut halfway.",
      example: {
        ask: "Summarize this site's terms of use and tell me what it says about refunds.",
        result: "The agent finds the refund section even at the end of a huge page.",
      },
    },
  },
  {
    id: "2026-12-09-pinned-drag",
    date: "2026-12-09",
    kind: "new",
    icon: "pin",
    pt: {
      title: "Arraste os fixados para trocar de lugar",
      body: "Os rostos fixados no topo da lista mudam de ordem arrastando. Arraste uma conversa até lá para fixar, ou para fora para tirar.",
    },
    en: {
      title: "Drag pinned faces to reorder them",
      body: "The faces pinned at the top of the list change order by dragging. Drag a conversation there to pin it, or out to unpin it.",
    },
  },
  {
    id: "2026-12-09-agent-wallpaper",
    date: "2026-12-09",
    kind: "new",
    icon: "computer",
    pt: {
      title: "Cada computador de agente tem o papel de parede dele",
      body: "Ao assistir a tela de um agente, você vê o rosto e o nome dele no fundo, na cor dele. Fica claro de quem é aquele computador.",
    },
    en: {
      title: "Each agent's computer has its own wallpaper",
      body: "Watching an agent's screen, you see its face and name in the background, in its colour. It's clear whose computer it is.",
    },
  },
  {
    id: "2026-12-09-desktop-new-version",
    date: "2026-12-09",
    kind: "new",
    icon: "update",
    pt: {
      title: "O app do computador avisa quando há versão nova",
      body: "No Mac e no Windows, o Doug aparece na janela quando uma versão nova está pronta, e o download diz onde o arquivo foi parar.",
    },
    en: {
      title: "The desktop app tells you about a new version",
      body: "On the Mac and Windows, the Doug shows up in the window when a new version is ready, and a download says where the file went.",
    },
  },
  {
    id: "2026-12-08-task-attachments",
    date: "2026-12-08",
    kind: "better",
    icon: "attach",
    where: "/issues",
    pt: {
      title: "Tire um arquivo dos anexos de uma tarefa",
      body: "Um anexo que entrou por engano sai da tarefa sem apagar o arquivo do Drive.",
    },
    en: {
      title: "Remove a file from a task's attachments",
      body: "An attachment added by mistake leaves the task without deleting the file from the Drive.",
    },
  },
];

/** The words of an entry in the reader's language: Portuguese for `pt-*`, English for any other. */
export const changeWords = (entry: ChangeEntry, language?: string): ChangeWords =>
  language?.toLowerCase().startsWith("pt") ? entry.pt : entry.en;

/** How many entries are newer than the last one the person saw (all of them when they never opened Novidades). */
export function unseenChanges(entries: readonly ChangeEntry[], lastSeen: string | null): number {
  if (!lastSeen) return entries.length;
  const at = entries.findIndex((e) => e.id === lastSeen);
  return at === -1 ? entries.length : at;
}

/** The entries grouped by day, newest day first, in their order. */
export function changesByDay(entries: readonly ChangeEntry[]): { date: string; entries: ChangeEntry[] }[] {
  const days: { date: string; entries: ChangeEntry[] }[] = [];
  for (const entry of entries) {
    const last = days.at(-1);
    if (last?.date === entry.date) last.entries.push(entry);
    else days.push({ date: entry.date, entries: [entry] });
  }
  return days;
}
