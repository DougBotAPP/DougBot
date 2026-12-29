import { hashKey, notifyManager, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { newerBlockState } from "../lib/block-state";
import { keys, perClient } from "./keys";
import type { Approval, BlockState, MessageCards } from "./types";

export function decisionIsNewer(previous: Approval, approval: Approval): boolean {
  // A decision cannot go back to pending. A scheduled approval can still be withdrawn or expire before it runs.
  if (previous.status !== "pending" && approval.status === "pending") return true;
  if (approval.status === "approved" && previous.status !== "pending") {
    if (previous.status !== "approved") return true;
    // A result can also explain why the action was skipped, without an execution timestamp.
    if ((previous.executedAt && !approval.executedAt) || (previous.result && !approval.result)) return true;
  }
  return false;
}

/** Seeds inline card details, poll/choice/block states, and approval cards from `include=cards` responses in one batch. */
export function seedCards(qc: QueryClient, orgId: string, cards: MessageCards, current: () => boolean = () => true) {
  // A synchronous listener can reset the source page between any two writes.
  const put = <T>(key: QueryKey, value: T | ((old: T | undefined) => T | undefined)) => {
    if (current()) qc.setQueryData<T>(key, value);
  };
  notifyManager.batch(() => {
    for (const a of cards.artifacts) {
      put(keys.artifact(orgId, a.id, a.shownVersion), a);
      if (a.shownVersion === a.version) put(keys.artifact(orgId, a.id), a);
    }
    for (const p of cards.polls) put(keys.poll(orgId, p.id), p);
    for (const c of cards.choices) put(keys.choices(orgId, c.id), c);
    for (const b of cards.blocks)
      put<BlockState>(keys.blockState(orgId, b.id, b.version), (old) => newerBlockState(old, b));
    for (const a of cards.approvals ?? [])
      put<Approval>(keys.approval(orgId, a.id), (old) => (old && decisionIsNewer(old, a) ? undefined : a));
  });
}

export type Page = { query: Query; served: boolean };
// Account changes reset queries in place. Retire that page and any pending read along with it.
export const pagesOf = perClient((qc) => {
  const pages = new WeakMap<Query, Page>();
  qc.getQueryCache().subscribe((event) => {
    if (
      event.type === "removed" ||
      (event.type === "updated" && event.action.type === "setState" && event.action.state === event.query.resetState)
    )
      pages.delete(event.query);
  });
  return pages;
});
export function pageOf(qc: QueryClient, query: Query | undefined) {
  if (!query) return;
  const pages = pagesOf(qc);
  let page = pages.get(query);
  if (!page) {
    page = { query, served: false };
    pages.set(query, page);
  }
  return page;
}

/** A reset keeps the query object, but starts a different page. */
export function cardsInto(qc: QueryClient, orgId: string, target?: QueryKey | Query) {
  const cache = qc.getQueryCache();
  function lookup(queryKey: QueryKey) {
    const standard = cache.get(hashKey(queryKey));
    if (standard?.queryKey === queryKey) return standard;
    // Query functions receive their own key object. Custom hashes can also alias unrelated keys.
    const matches = cache.findAll({ queryKey, predicate: (q) => q.queryKey.length === queryKey.length });
    return matches.find((q) => q.queryKey === queryKey) ?? matches[0];
  }
  const query = target && ("queryKey" in target ? target : lookup(target));
  const source = pageOf(qc, query);
  const current = () =>
    !target ||
    (!!source && cache.get(source.query.queryHash) === source.query && pagesOf(qc).get(source.query) === source);
  return Object.assign((cards: MessageCards) => seedCards(qc, orgId, cards, current), { current });
}
