import { useTranslation } from "react-i18next";

/**
 * A WhatsApp group's autopilot on the phone (docs/adr/doug-0161-whatsapp-group-autopilot.md), in Portuguese and
 * English like the feature's other words (`words.ts`).
 */
const en = {
  open: "Autopilot",
  title: "What the agent does in this group",
  state: {
    default: "Default",
    off: "Off",
    suggest: "Suggests",
    reply_only: "Replies",
    autopilot: "Autopilot",
  },
  modeNote: "Autopilot works with the agent's tools; approvals are asked in the app, never in the group.",
  modes: {
    off: "Nothing: stays out of this group",
    suggest: "Suggests a reply for a person to send",
    reply_only: "Replies by itself, without tools",
    autopilot: "Autopilot: works with its tools",
  },
  trigger: "When it answers",
  triggers: {
    mention: "Only when called (@ or its name)",
    session: "When called, then for 30 quiet minutes",
    always: "Every message (it may stay quiet)",
  },
  readOnly: "Only someone who manages connectors changes this.",
  saved: "Autopilot saved",
  failed: "Couldn't save the autopilot",
};

export type GroupWords = typeof en;

const ptBR: GroupWords = {
  open: "Piloto automático",
  title: "O que o agente faz neste grupo",
  state: {
    default: "Padrão",
    off: "Desligado",
    suggest: "Sugere",
    reply_only: "Responde",
    autopilot: "Piloto automático",
  },
  modeNote: "O piloto automático trabalha com as ferramentas do agente; aprovações são pedidas no app, nunca no grupo.",
  modes: {
    off: "Nada: fica fora deste grupo",
    suggest: "Sugere uma resposta para alguém enviar",
    reply_only: "Responde sozinho, sem ferramentas",
    autopilot: "Piloto automático: trabalha com as ferramentas",
  },
  trigger: "Quando responde",
  triggers: {
    mention: "Só quando chamado (@ ou o nome)",
    session: "Quando chamado, e por 30 minutos de conversa",
    always: "Toda mensagem (pode ficar quieto)",
  },
  readOnly: "Só quem gerencia conectores muda isto.",
  saved: "Piloto automático salvo",
  failed: "Não foi possível salvar o piloto automático",
};

/** The words in the person's language: Portuguese for `pt-*`, English for every other. */
export function useGroupWords(): GroupWords {
  const { i18n } = useTranslation();
  return i18n.language?.toLowerCase().startsWith("pt") ? ptBR : en;
}
