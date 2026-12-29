import { useState } from "react";
import { useFormerAgents } from "../api/core-queries";
import type { Agent, TeamProposalCard } from "../api/types";
import { answerPicks, answerText, managesTeamAgents, teamUndoable } from "./team-plan";

export interface AnswerChipProps {
  choices: readonly string[];
  multiple: boolean;
  answer: string | null;
  onSend: (text: string) => void;
  step?: { step: number; of: number };
}

export function useAnswerChips({ choices, multiple, answer, onSend }: AnswerChipProps) {
  const [picked, setPicked] = useState(() => new Set<string>());
  const answered = answer !== null;
  const listed = answered ? answerPicks(choices, answer) : choices;
  const shown = new Set(answered ? listed : choices.filter((choice) => picked.has(choice)));
  const tap = (choice: string) => {
    if (answered) return;
    if (!multiple) return onSend(choice);
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(choice)) next.add(choice);
      return next;
    });
  };
  return {
    listed,
    answered,
    shown,
    tap,
    send: () => {
      if (!answered && multiple && shown.size) onSend(answerText(choices, shown));
    },
  };
}

/** Undo archives all agents, even those already archived. Mirror undoTeam for another person's receipt. */
export function useTeamUndoable(
  orgId: string,
  org: Parameters<typeof managesTeamAgents>[0],
  userId: string,
  card: TeamProposalCard,
  agents: readonly Agent[],
) {
  const other = card.state === "created" && card.decidedByUserId !== userId;
  const former = useFormerAgents(orgId, other).data;
  return (
    !!card.created &&
    teamUndoable(card, {
      userId,
      admin: other && managesTeamAgents(org, card.created.agentIds, agents, former),
    })
  );
}
