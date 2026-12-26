import type { Message } from "@dougbot/client";
import { strategyCardsOf } from "@dougbot/client/lib/strategy";
import { lazy, Suspense } from "react";

const LazyStrategyCardsBody = lazy(() => import("./StrategyCardsBody").then((m) => ({ default: m.StrategyCardsBody })));

/**
 * A client's strategy in the conversation (docs/adr/doug-0173-strategy-in-force.md), in every mode: the swap an agent
 * made because a person decided it, and what holds now when someone asks. The card body and stylesheet load on demand
 * only when a message actually carries strategy cards.
 */
export function StrategyCards({ message }: { message: Message }) {
  const { swaps, views } = strategyCardsOf(message);
  if (swaps.length + views.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <LazyStrategyCardsBody message={message} swaps={swaps} views={views} />
    </Suspense>
  );
}
