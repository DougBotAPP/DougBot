import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import { refreshProposals } from "../src/api/queries";
import { createHttpApi } from "../src/index";

test("the open proposals are asked for as such; the whole list and a card's rows go as before", async () => {
  const urls: string[] = [];
  const api = createHttpApi({
    fetch: async (url: string) => {
      urls.push(url);
      return Response.json({ proposals: [] });
    },
  });
  await api.proposals.list("o1", { status: "pending" });
  await api.proposals.list("o1");
  await api.proposals.list("o1", { ids: ["p1", "p2"] });
  const base = "/api/app/organizations/o1/proposals";
  expect(urls).toEqual([`${base}?status=pending`, base, `${base}?ids=p1%2Cp2`]);
});

test("a decision or a `proposal.*` event refreshes the open ones with the whole list, in that workspace alone", async () => {
  const qc = new QueryClient();
  for (const key of [keys.proposals("o1"), keys.openProposals("o1"), keys.openProposals("o2")])
    qc.setQueryData(key, []);
  await refreshProposals(qc, "o1");
  expect(qc.getQueryState(keys.proposals("o1"))?.isInvalidated).toBe(true);
  expect(qc.getQueryState(keys.openProposals("o1"))?.isInvalidated).toBe(true);
  expect(qc.getQueryState(keys.openProposals("o2"))?.isInvalidated).toBe(false);
  qc.clear();
});
