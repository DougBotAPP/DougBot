import { notifyManager, type QueryClient } from "@tanstack/react-query";
import { newerBlockState } from "../lib/block-state";
import { keys } from "./keys";
import type { BlockState, MessageCards } from "./types";

/** Seeds inline card details, poll/choice/block states, and approval cards from `include=cards` responses in one batch. */
export function seedCards(qc: QueryClient, orgId: string, cards: MessageCards) {
  notifyManager.batch(() => {
    for (const a of cards.artifacts) {
      qc.setQueryData(keys.artifact(orgId, a.id, a.shownVersion), a);
      if (a.shownVersion === a.version) qc.setQueryData(keys.artifact(orgId, a.id), a);
    }
    for (const p of cards.polls) qc.setQueryData(keys.poll(orgId, p.id), p);
    for (const c of cards.choices) qc.setQueryData(keys.choices(orgId, c.id), c);
    for (const b of cards.blocks)
      qc.setQueryData<BlockState>(keys.blockState(orgId, b.id, b.version), (old) => newerBlockState(old, b));
    for (const a of cards.approvals ?? []) qc.setQueryData(keys.approval(orgId, a.id), a);
  });
}

/** Callback adapter writing `include=cards` payloads into `qc` for `orgId`. */
export const cardsInto = (qc: QueryClient, orgId: string) => (cards: MessageCards) => seedCards(qc, orgId, cards);
