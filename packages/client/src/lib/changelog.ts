/**
 * Novidades: what changed in DougBot, in the words of the people who use it (docs/adr/doug-0166-novidades.md). Shown
 * by the rail's "…" › Novidades on the web, never as a chat message: a deploy that posted its commits into a channel
 * spoke as the owner, in commit words. Each entry is written by hand when a change reaches people; a commit's subject,
 * a pull request's number or a hash never goes here (`packages/client/test/changelog.test.ts` holds it).
 */
export { CHANGELOG_IDS, type ChangelogId, unseenChangeIds } from "./changelog-ids";

/** What kind of change: something new, something that works better, something that was broken and now isn't. */
export type ChangeKind = "new" | "better" | "fixed";

/** The words of one entry in one language. */
export interface ChangeWords {
  /** What changed, as a person would say it ("Aprovações entendem o que você escreve"). */
  title: string;
  /**
   * One short sentence on what it means for the reader (at most `CHANGE_BODY_MAX` characters). It says so when the change
   * works only in one app or needs an administrator to turn it on ("No app do celular, …").
   */
  body: string;
  /** What the person would say to use it, in their words ("Pode aprovar todos"). */
  example?: string;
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

/** The longest a body may be: one short sentence. */
export const CHANGE_BODY_MAX = 90;

/** Newest first. A new entry goes on top. */
export const CHANGELOG: readonly ChangeEntry[] = [
  {
    id: "2026-12-24-agents-keep-their-word",
    date: "2026-12-24",
    kind: "better",
    icon: "clock",
    pt: {
      title: "O agente cumpre o que promete",
      body: "Se disser que avisa às 18h ou quando alguém responder, ele volta sozinho para contar.",
      example: "Me avisa quando a Ana responder.",
    },
    en: {
      title: "Agents keep their word",
      body: "If one says it will report at 6 pm or once someone replies, it comes back on its own.",
      example: "Tell me when Ana replies.",
    },
  },
  {
    id: "2026-12-24-password-card-waits",
    date: "2026-12-24",
    kind: "better",
    icon: "key",
    pt: {
      title: "O cartão de senha espera você",
      body: "Quando um agente pede uma senha, o cartão fica aberto por até um dia, não 15 minutos.",
    },
    en: {
      title: "The password card waits for you",
      body: "When an agent asks for a password, its card stays open for up to a day, not 15 minutes.",
    },
  },
  {
    id: "2026-12-20-new-sounds",
    date: "2026-12-20",
    kind: "new",
    icon: "sound",
    pt: {
      title: "Cinco sons novos",
      body: "Escolha entre Gota, Harpa, Kalimba, Cristal e Brisa nas preferências da sua conta.",
    },
    en: {
      title: "Five new sounds",
      body: "Choose Drop, Harp, Kalimba, Crystal or Breeze in your account preferences.",
    },
  },
  {
    id: "2026-12-18-whatsapp-keep-draft",
    date: "2026-12-18",
    kind: "fixed",
    icon: "phone",
    pt: {
      title: "Continue escrevendo no WhatsApp",
      body: "O envio de uma mensagem já não apaga o que você digitou para a próxima.",
    },
    en: {
      title: "Keep typing in WhatsApp",
      body: "Sending one message no longer clears the text you started typing for the next one.",
    },
  },
  {
    id: "2026-12-17-other-disks",
    date: "2026-12-17",
    kind: "fixed",
    icon: "drive",
    pt: {
      title: "O Doug enxerga seus outros discos",
      body: "HD externo e partições: ele acha o disco e pede a sua permissão para usar.",
      example: "Organiza os vídeos que estão no meu HD externo.",
    },
    en: {
      title: "Doug sees your other disks",
      body: "External drives and partitions: it finds the disk and asks you before using it.",
      example: "Sort the videos on my external drive.",
    },
  },
  {
    id: "2026-12-13-routines-attention",
    date: "2026-12-13",
    kind: "better",
    icon: "routines",
    pt: {
      title: "Encontre rotinas que precisam de atenção",
      body: "Veja a agenda por agente e confira o resultado das últimas execuções.",
    },
    en: {
      title: "Find routines that need attention",
      body: "Check each agent's schedule and review the results of recent runs.",
    },
  },
  {
    id: "2026-12-10-conversation-tabs",
    date: "2026-12-10",
    kind: "new",
    icon: "layers",
    pt: {
      title: "Separe os assuntos em abas",
      body: "Mantenha dois trabalhos com o mesmo agente e volte a cada um pela aba correspondente.",
    },
    en: {
      title: "Keep topics in separate tabs",
      body: "Work on two tasks with the same agent and switch between them using tabs.",
    },
  },
  {
    id: "2026-12-09-approvals-in-words",
    date: "2026-12-09",
    kind: "better",
    icon: "approve",
    pt: {
      title: "Aprovações entendem o que você escreve",
      body: "Um sim ou não na conversa decide os cartões, e vale para os próximos.",
      example: "Pode aprovar todos, não precisa perguntar um por um.",
    },
    en: {
      title: "Approvals understand what you write",
      body: "A yes or no in the conversation decides the cards, and holds for the next ones.",
      example: "Approve them all, no need to ask one by one.",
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
      body: "O que você diz no chat sobre o número vira regra dele.",
      example: "No WhatsApp, responda clientes só em horário comercial.",
    },
    en: {
      title: "Steer WhatsApp by talking",
      body: "What you say in the chat about the number becomes its rule.",
      example: "On WhatsApp, answer customers only during business hours.",
    },
  },
  {
    id: "2026-12-09-design-as-instagram",
    date: "2026-12-09",
    kind: "new",
    icon: "image",
    where: "/review",
    pt: {
      title: "Artes aparecem como o post vai ficar",
      body: "Na revisão, a peça chega no chat do jeito que sai no Instagram.",
    },
    en: {
      title: "Artwork shows as the post will look",
      body: "In review, the piece reaches the chat the way it will look on Instagram.",
    },
  },
  {
    id: "2026-12-09-team-sectors",
    date: "2026-12-09",
    kind: "new",
    icon: "layers",
    pt: {
      title: "Setores da equipe na lista de conversas",
      body: "As conversas se agrupam por setor, que recolhe ou vira aba.",
    },
    en: {
      title: "Team sectors in the conversation list",
      body: "Conversations group by sector, which folds away or becomes a tab.",
    },
  },
  {
    id: "2026-12-09-agent-settings-one-panel",
    date: "2026-12-09",
    kind: "better",
    icon: "settings",
    where: "/team",
    pt: {
      title: "Ajustes do agente num painel só",
      body: "Instruções, IA, acessos e rotinas no mesmo lugar.",
    },
    en: {
      title: "An agent's settings in one panel",
      body: "Instructions, AI, access and routines in one place.",
    },
  },
  {
    id: "2026-12-09-routine-findings-home",
    date: "2026-12-09",
    kind: "better",
    icon: "routines",
    where: "/home",
    pt: {
      title: "Achados das rotinas vão para o Início",
      body: "A conversa fica só para o que você pediu.",
    },
    en: {
      title: "Routine findings go to Home",
      body: "The conversation stays for what you asked.",
    },
  },
  {
    id: "2026-12-09-long-pages",
    date: "2026-12-09",
    kind: "better",
    icon: "globe",
    pt: {
      title: "Agentes leem páginas longas inteiras",
      body: "Uma página grande é lida por partes, sem cortar no meio.",
      example: "Resume os termos desse site e me diz o que fala de reembolso.",
    },
    en: {
      title: "Agents read long pages whole",
      body: "A big page is read in parts, never cut halfway.",
      example: "Summarize this site's terms and tell me what it says about refunds.",
    },
  },
  {
    id: "2026-12-09-pinned-drag",
    date: "2026-12-09",
    kind: "new",
    icon: "pin",
    pt: {
      title: "Arraste os fixados",
      body: "Mude a ordem, fixe ou tire uma conversa do topo arrastando.",
    },
    en: {
      title: "Drag your pinned faces",
      body: "Reorder, pin or unpin a conversation by dragging.",
    },
  },
  {
    id: "2026-12-09-agent-wallpaper",
    date: "2026-12-09",
    kind: "new",
    icon: "computer",
    pt: {
      title: "Cada agente com seu papel de parede",
      body: "A tela do agente mostra o rosto e o nome dele, na cor dele.",
    },
    en: {
      title: "Each agent has its own wallpaper",
      body: "An agent's screen shows its face and name, in its colour.",
    },
  },
  {
    id: "2026-12-09-desktop-new-version",
    date: "2026-12-09",
    kind: "new",
    icon: "update",
    pt: {
      title: "O app do computador avisa versão nova",
      body: "No Mac e no Windows, o Doug avisa quando há atualização.",
    },
    en: {
      title: "The desktop app tells you about updates",
      body: "On the Mac and Windows, the Doug lets you know when one is ready.",
    },
  },
  {
    id: "2026-12-08-task-attachments",
    date: "2026-12-08",
    kind: "better",
    icon: "attach",
    where: "/issues",
    pt: {
      title: "Tire um anexo de uma tarefa",
      body: "O arquivo sai da tarefa e continua no Drive.",
    },
    en: {
      title: "Remove an attachment from a task",
      body: "The file leaves the task and stays in the Drive.",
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

const MONTHS = {
  pt: ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"],
  en: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
};

/** A day's short mark over its changes: the day in two figures, a dot, the month's short name ("09.dez"). */
export function dayMark(date: string, language?: string): string {
  const [, month, day] = date.split("-");
  const months = language?.toLowerCase().startsWith("pt") ? MONTHS.pt : MONTHS.en;
  return `${day}.${months[Number(month) - 1] ?? month}`;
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
