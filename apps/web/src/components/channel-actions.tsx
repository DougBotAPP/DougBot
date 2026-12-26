import type { Agent, Message as MessageType } from "@dougbot/client";
import type { ConsultPairItem } from "@dougbot/client/lib/consult-group";
import { Menu, MenuItem } from "@dougbot/ui";
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";

/** What rows deeper in the timeline can do with the composer ("Chamar um agente", retry). */
export interface ChannelActions {
  insertMention: (handle: string) => void;
  retry: (local: MessageType) => void;
  /** A message the server refused for its text: it leaves the list and its text returns to the composer. */
  editUnsent: (local: MessageType) => void;
  resend: (body: string, source?: Pick<MessageType, "threadId" | "meta">) => void;
  /** "Responder" on an agent's question: type the answer in the composer. */
  focusComposer: () => void;
  /** A suggestion picked above the conversation (a first task): the composer gets its text, unsent. */
  fillComposer?: (text: string) => void;
  /**
   * Words a card proposes (a connected app's view): added after what the box holds, focused, unsent. Absent where
   * nothing can be written.
   */
  addToComposer?: (text: string) => void;
  /**
   * "Citar": passages selected in this conversation's messages go into its composer as quotes, where the caret is
   * (`insertQuotes`). Absent where nothing can be written.
   */
  quotePassages?: (passages: string[]) => void;
  /** A streaming reply grew: stay at the bottom if the person is there. */
  followBottom?: () => void;
  /** A message opened in place ("Ver mais"): the list stops following its end, so the reader stays on the words. */
  letGo?: () => void;
  channelAgents: Agent[];
  /** Quote in this DM or thread, or open a group's reply panel. */
  reply?: (message: MessageType) => void;
  /** A DM's explicit alternative to replying in place. */
  replyInThread?: (message: MessageType) => void;
  /**
   * A thread's line or link: the panel beside the channel (absent in a thread view: links go to its page). With
   * `focusMessageId`, it opens at that message (a pin).
   */
  openThread?: (threadId: string, focusMessageId?: string) => void;
  /**
   * A question an agent asked another from here ("Theo ⇄ Iris" in the reply's block): what the two said for it, in
   * the panel beside the channel, read only (absent in a thread view: the block opens it in place). `group`: the
   * questions of the row that opened it, when it stands for several agents: the dialog reaches each one's exchange.
   */
  openConsultation?: (consultationId: string, group?: readonly ConsultPairItem[]) => void;
  /** A request card here that waits on the viewer (`PendingAsk.id`): scroll to it and light it up. */
  seeRequest?: (askId: string) => void;
  /** "Pedir correção" after my 👎: my reply in the same conversation, quoting that message and mentioning its agent. */
  requestCorrection?: (message: MessageType, text: string) => void;
  /** A quote was clicked: scroll to the original and highlight it (paging back if needed). */
  jumpTo?: (messageId: string) => void;
  /** "Mudar algo" on a mission's plan: the next message goes to its executor ("Respondendo: Plano"). */
  replyToMission?: (missionId: string, label: string) => void;
  /** Open the 1-click "Save as Skill" dialog for an agent run. */
  saveSkill?: (runId: string) => void;
  /** Pin or unpin a message via a single channel-level mutation. */
  pinMessage?: (
    input: { channelId: string; messageId: string; pinned: boolean },
    callbacks?: { onSuccess?: () => void },
  ) => void;
  /** Create or open a task from a message via a single channel-level mutation. */
  taskFromMessage?: (
    messageId: string,
    callbacks?: {
      onSuccess?: (task: { number: number; created: boolean }) => void;
      onError?: (error: unknown) => void;
    },
  ) => void;
}
export const ChannelActionsContext = createContext<ChannelActions | null>(null);
export const useChannelActions = () => useContext(ChannelActionsContext);

const inlineButton = {
  background: "none",
  border: 0,
  padding: 0,
  font: "inherit",
  cursor: "pointer",
  color: "inherit",
};

/** "Chamar um agente": inserts `@handle` into the composer. */
export function CallAgentMenu() {
  const { t } = useTranslation();
  const actions = useChannelActions();
  if (!actions || actions.channelAgents.length === 0) return null;
  return (
    <Menu
      label={t("channel.callAgentMenu")}
      trigger={
        <button type="button" className="ac-link ac-link--muted" style={inlineButton}>
          {t("channel.callAgent")}
        </button>
      }
    >
      {actions.channelAgents.map((a) => (
        <MenuItem
          key={a.id}
          leading={<AgentAvatar agentId={a.id} size="sm" name={a.name} />}
          description={`@${a.handle}`}
          onSelect={() => actions.insertMention(a.handle)}
        >
          {a.name}
        </MenuItem>
      ))}
    </Menu>
  );
}
