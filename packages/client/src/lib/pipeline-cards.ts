import type {
  BlockPipelineClientOption,
  BlockPipelineLinkedCard,
  BlockPipelinePlan,
} from "@dougbot/ui/blocks/contracts";
import { rowLookup } from "./row-lookup";
import { norm } from "./search-fold";

type Options = Pick<BlockPipelinePlan["options"], "clients" | "existingCards">;
const findClient = rowLookup<BlockPipelineClientOption>((c) => c.client, "first");
type Pool = { client: string; cards: BlockPipelineLinkedCard[]; text?: string[] };
// Query results are immutable. Retain only the last client's pool for each live snapshot.
const pools = new WeakMap<Options, Pool>();

export function pipelineCards(
  options: Options,
  client: string | null,
  inExisting: boolean,
  cardId: string | null | undefined,
  query: string,
) {
  const { clients, existingCards } = options;
  const clientNameOf = (slug: string) => (clients.length > 1 ? (findClient(clients, slug)?.name ?? slug) : null);
  let pool = inExisting && client ? pools.get(options) : undefined;
  if (inExisting && client && pool?.client !== client) {
    if (!findClient(clients, client)) pool = undefined;
    else {
      pool = { client, cards: existingCards.filter((c) => c.client === client) };
      pools.set(options, pool);
    }
  }
  // An empty refresh never changes the person's intent to update into a request to create.
  const existingPool = pool?.cards ?? [];
  const chosenExisting = existingPool.find((c) => c.id === cardId) ?? null;
  const needle = pool && norm(query.trim());
  let filteredCards = existingPool;
  if (pool && needle) {
    if (!pool.text) {
      const name = clientNameOf(pool.client) ?? "";
      pool.text = existingPool.map((c) => norm(`${c.title} ${name} ${c.listName ?? ""}`));
    }
    const text = pool.text;
    filteredCards = existingPool.filter((_, i) => text[i]?.includes(needle));
  }
  return { inExisting, existingPool, filteredCards, chosenExisting, clientNameOf };
}

export function cardOwner(plan: BlockPipelinePlan, persisted: BlockPipelinePlan["persisted"], id: string) {
  if (plan.linkedCard?.id === id) return plan.linkedCard.client;
  return (
    plan.options.existingCards.find((c) => c.id === id)?.client ?? (persisted?.cardId === id ? persisted.client : null)
  );
}

/** A second approval keeps the link unless the person switched clients. */
export function reusableCard(
  plan: BlockPipelinePlan,
  persisted: BlockPipelinePlan["persisted"],
  client: string | null,
  id: string | null | undefined,
) {
  if (!id) return null;
  const owner = cardOwner(plan, persisted, id);
  return owner && client && owner !== client ? null : id;
}
