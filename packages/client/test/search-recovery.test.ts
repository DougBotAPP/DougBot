import { describe, expect, test } from "bun:test";
import type { ApiClient } from "../src/api/client";
import type { SearchHit } from "../src/api/types";
import { parseSearch, type SearchDirectory } from "../src/lib/search-filters";
import { findSearchAlternative } from "../src/lib/search-recovery";

const directory: SearchDirectory = {
  actors: [
    { type: "agent", id: "a1", name: "Rosa" },
    { type: "person", id: "u1", name: "Lia" },
  ],
  places: [
    { id: "c1", name: "geral" },
    { id: "d1", name: "Lia", dm: true },
  ],
};
const hit: SearchHit = {
  kind: "message",
  sourceId: "m1",
  title: "",
  snippet: "proposta",
  score: 1,
  channelIds: ["c1"],
  createdAt: "",
};
type Request = Parameters<ApiClient["search"]["query"]>[1];
const probe = async (input: string, respond: (request: Request) => SearchHit[] = () => []) => {
  const { text, chips } = parseSearch(input, directory);
  const queries: Request[] = [];
  const result = await findSearchAlternative(
    {
      query: async (org, request) => {
        expect(org).toBe("org");
        queries.push(request);
        return respond(request);
      },
    },
    "org",
    text,
    chips,
    "oldest",
    new AbortController().signal,
  );
  return { queries, result };
};

describe("one filter less on an empty search", () => {
  test("dates first, same words, scope, author and order, only the first useful alternative", async () => {
    const { queries, result } = await probe("in:geral from:Rosa during:2026-12 proposta", () => [hit, hit]);
    expect(queries).toEqual([
      {
        q: "proposta",
        kinds: ["message"],
        limit: 100,
        filters: { in: ["c1"], fromAgents: ["a1"], sort: "oldest" },
      },
    ]);
    expect(result).toEqual({ index: 2, count: 2 });
  });

  test("falls through an empty answer without dropping a second filter", async () => {
    const { queries, result } = await probe("from:Lia pinned:true", (r) => (r.filters?.fromUsers ? [hit] : []));
    expect(queries.map((q) => q.filters)).toEqual([
      { pinned: true, sort: "oldest" },
      { fromUsers: ["u1"], sort: "oldest" },
    ]);
    expect(result).toEqual({ index: 1, count: 1 });
  });

  test("no unbounded list, no narrower ORs, no suggestions without matches and at most three reads", async () => {
    for (const input of ["proposta", "during:2026", "from:Rosa from:Lia mentions:Lia mentions:Rosa proposta"]) {
      expect(await probe(input)).toEqual({ queries: [], result: null });
    }
    const { queries, result } = await probe("during:2026 from:Rosa in:geral has:image has:file pinned:true proposta");
    expect(queries).toHaveLength(3);
    expect(result).toBeNull();
  });

  test("never looks beyond a DM and skips dates superseded by another chip", async () => {
    expect((await probe("in:Lia proposta")).queries).toEqual([]);
    const { queries } = await probe("in:Lia after:2024 during:2026 proposta");
    expect(queries.map((q) => q.filters)).toEqual([
      {
        in: ["d1"],
        after: new Date(2025, 0, 1).toISOString(),
        sort: "oldest",
      },
    ]);
  });

  test("a late response cannot suggest anything or trigger another request after cancellation", async () => {
    const controller = new AbortController();
    const { text, chips } = parseSearch("from:Rosa has:file proposta", directory);
    let calls = 0;
    const result = await findSearchAlternative(
      {
        query: async (_org, _request, signal) => {
          expect(signal).toBe(controller.signal);
          calls++;
          controller.abort();
          return [hit];
        },
      },
      "org",
      text,
      chips,
      "relevance",
      controller.signal,
    );
    expect(calls).toBe(1);
    expect(result).toBeNull();
  });
});
