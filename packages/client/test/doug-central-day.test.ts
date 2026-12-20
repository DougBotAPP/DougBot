import { expect, test } from "bun:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { completeDougCentralTaskMutation, createHttpApi, dougCentralDayQuery, keys } from "../src/index";

test("days are keyed by person and both instants, completion invalidates days and only the origin's issues", async () => {
  const qc = new QueryClient();
  const from = "2026-03-08T05:00:00.000Z";
  const to = "2026-03-09T04:00:00.000Z";
  const task = { orgId: "a", id: "task" };
  const calls: { method: string | undefined; url: string; json?: unknown }[] = [];
  const empty = { tasks: [], events: [], unavailable: [] };
  const api = createHttpApi({
    baseUrl: "https://doug.example/",
    fetch: async (url, init) => {
      const json = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init.method, url, json });
      return Response.json(json ?? empty);
    },
  });
  const query = dougCentralDayQuery(api, "ana", from, to);
  expect(await qc.fetchQuery(query)).toEqual(empty);
  expect(qc.getQueryData(dougCentralDayQuery(api, "bia", from, to).queryKey)).toBeUndefined();
  expect(qc.getQueryData(dougCentralDayQuery(api, "ana", "2026-03-08T04:00:00Z", to).queryKey)).toBeUndefined();
  const other = dougCentralDayQuery(api, "ana", from, "2026-03-09T05:00:00Z").queryKey;
  expect(qc.getQueryData(other)).toBeUndefined();
  qc.setQueryData(other, empty);
  for (const orgId of ["a", "b"]) qc.setQueryData(keys.issue(orgId, 1), { number: 1 });
  const mutation = new MutationObserver(qc, completeDougCentralTaskMutation(api, qc));
  expect(mutation.options.meta?.silent).toBe(true);
  expect(await mutation.mutate(task)).toEqual(task);
  expect(calls).toEqual([
    {
      method: "GET",
      url: `https://doug.example/api/app/doug-central/day?${new URLSearchParams({ from, to })}`,
      json: undefined,
    },
    { method: "POST", url: "https://doug.example/api/app/doug-central/tasks/complete", json: task },
  ]);
  expect(qc.getQueryState(query.queryKey)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(other)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(keys.issue("a", 1))?.isInvalidated).toBe(true);
  expect(qc.getQueryState(keys.issue("b", 1))?.isInvalidated).toBe(false);
  qc.clear();
});
