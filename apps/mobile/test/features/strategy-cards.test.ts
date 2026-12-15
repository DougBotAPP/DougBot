import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAction, Message, StrategyChange } from "@dougbot/client";
import { strategyCardsOf, swapLook, swapWords } from "@dougbot/client/lib/strategy";
import { translator } from "./fixtures";

/** A client's strategy as a card in the conversation (docs/adr/doug-0173-strategy-in-force.md), on the phone. */
const read = (file: string) => readFileSync(join(import.meta.dir, "../../src/features/chat", file), "utf8");

const change: StrategyChange = {
  about: "Padaria Sol",
  headline: "Público novo",
  why: "O custo subiu.",
  by: "Ana",
  previous: { headline: "Remarketing", since: `${new Date().getFullYear()}-03-02T12:00:00Z` },
  parts: [{ label: "Verba", before: "R$ 200", after: "R$ 300" }],
};
const action = {
  id: "a1",
  kind: "strategy.changed",
  agentId: "ag",
  requestedByUserId: "u1",
  target: { type: "memory", id: "s2", title: "Padaria Sol" },
  params: { change },
  createdAt: new Date().toISOString(),
  undoableUntil: new Date(Date.now() + 1000).toISOString(),
  undoneAt: null,
} as unknown as AgentAction;

test("the card shows in every mode, and the receipts don't say it twice", () => {
  expect(read("MessageRow.tsx")).toContain("{isAgent ? <StrategyCards message={m} /> : null}");
  expect(read("Receipts.tsx")).toContain('a.kind !== "strategy.changed"');
});

test("a swap reads in the person's words", async () => {
  const { swaps } = strategyCardsOf({
    author: { type: "agent", id: "ag" },
    meta: {},
    actions: [action],
  } as unknown as Message);
  expect(swaps).toHaveLength(1);
  const [swap] = swaps;
  if (!swap) throw new Error("no swap");
  expect(swapLook(swap.change)).toBe("swap");
  expect(
    swapWords(await translator("pt-BR"), "pt-BR", swap, { kind: "now" }, { viewerId: "u1", undoneBy: null }),
  ).toMatchObject({
    title: "Estratégia trocada",
    before: "Saiu, valia desde 2 de março",
    after: "Vale agora",
    why: "Motivo: O custo subiu.",
    foot: "Decidido por você",
  });
});
