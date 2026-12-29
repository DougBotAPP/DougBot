import { expect, test } from "bun:test";
import type { BlockPipelineLinkedCard } from "@dougbot/ui/blocks/contracts";
import { pipelineCards } from "../src/lib/pipeline-cards";

const clients = Array.from({ length: 60 }, (_, i) => ({
  client: `brand-${i}`,
  name: `Café ${i}`,
  handle: null,
  color: null,
}));
const card = (i: number, client = "brand-0"): BlockPipelineLinkedCard => ({
  id: String(i),
  client,
  title: i % 2 ? "Roteiro" : "PÃO 🥖",
  type: "image",
  state: "todo",
  listId: null,
  listName: i % 3 ? null : "Amanhã",
  produceOn: null,
  date: null,
  taskId: null,
  taskNumber: null,
  memberIds: [],
  filesCount: 0,
  itemId: null,
});

test("c318413e0a: switching to an empty client never borrows another client's cards, even across a refresh", () => {
  for (const n of [0, 1, 5, 6, 40, 60]) {
    const existingCards = Array.from({ length: n }, (_, i) => card(i, `brand-${i % 2}`));
    for (const options of [
      { clients, existingCards },
      { clients: clients.slice(0, 1), existingCards },
    ]) {
      for (const client of ["brand-0", "brand-1", "brand-59", "brand-0"]) {
        const owner = options.clients.find((c) => c.client === client);
        const pool = existingCards.filter((c) => c.client === owner?.client);
        for (const query of ["", "  ", " pão ", "AMÁNhÃ", "🥖", "cafe", "roTeiro", "missing"]) {
          const fold = (s: string) =>
            s
              .toLowerCase()
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "");
          const name = options.clients.length > 1 ? owner?.name : "";
          const matches = pool.filter((c) =>
            fold(`${c.title} ${name} ${c.listName ?? ""}`).includes(fold(query.trim())),
          );
          for (const id of ["0", "1", null]) {
            const result = pipelineCards(options, client, true, id, query);
            expect(result.inExisting).toBe(true);
            expect(result.filteredCards).toEqual(matches);
            expect(result.chosenExisting).toBe(pool.find((c) => c.id === id) ?? null);
          }
        }
      }
    }
  }
});

test("a snapshot folds titles once per client and a replacement invalidates names, text and selection", () => {
  let reads = 0;
  const existingCards = Array.from({ length: 40 }, (_, i) => ({
    ...card(i),
    get title() {
      reads++;
      return "Edição";
    },
  }));
  const options = { clients, existingCards };
  expect(pipelineCards(options, "brand-0", false, "0", "edit").chosenExisting).toBeNull();
  expect(reads).toBe(0);
  for (const q of ["e", "ed", "edi", "edicao", "cafe"]) {
    expect(pipelineCards(options, "brand-0", true, "0", q).filteredCards).toHaveLength(40);
  }
  expect(reads).toBe(40);
  const renamed = { clients: clients.map((c) => ({ ...c, name: "Sol" })), existingCards };
  expect(pipelineCards(renamed, "brand-0", true, "0", "cafe").filteredCards).toHaveLength(0);
  const empty = pipelineCards({ clients, existingCards: [] }, "brand-0", true, "0", "");
  expect(empty.inExisting).toBe(true);
  expect(empty.chosenExisting).toBeNull();
});
