import { expect, test } from "bun:test";
import { exhaust } from "@dougbot/ui/testing/property";
import { createHttpApi } from "../src/api/http-client";

const key = (n: number) => `ac000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ids = (path: string) => new URL(path, "https://example.test").searchParams.get("ids")?.split(",");
const reply = (path: string, tag: string) => {
  const rows = ids(path);
  const member = (id: string) => [{ type: "person", id: tag + id }];
  return Response.json(
    rows
      ? { lists: rows.reverse().map((channelId) => ({ channelId, members: member(channelId) })) }
      : { members: member(path.split("/").at(-2)?.toLowerCase() ?? "") },
  );
};

test("concurrent picker reads coalesce distinct IDs per client and workspace even when the response is reversed", async () => {
  const calls: string[] = [];
  const clients = ["left", "right"].map((tag) =>
    createHttpApi({
      fetch: async (path) => {
        calls.push(path);
        return reply(path, tag + path.split("/")[4]);
      },
    }),
  );
  for (const n of [1, 2, 7, 99, 100, 101, 201]) {
    calls.length = 0;
    const results = await Promise.all(
      clients.flatMap(({ chat }, c) =>
        ["first", "second"].flatMap((org) =>
          Array.from({ length: n }, (_, i) => i).flatMap((i) =>
            [key(i), key(i).toUpperCase()].map(async (id) => ({
              actual: await chat.members(org, id, true),
              expected: (c ? "right" : "left") + org + key(i),
            })),
          ),
        ),
      ),
    );
    exhaust(results, ({ actual, expected }) => expect(actual).toEqual([{ type: "person", id: expected }]));
    expect(calls).toHaveLength(4 * Math.ceil(n / 100));
    expect(calls.every((path) => (ids(path)?.length ?? 1) <= 100)).toBe(true);
  }
});

test("refreshes do not join a read already in flight and malformed IDs remain local", async () => {
  const calls: string[] = [];
  const held = Promise.withResolvers<void>();
  const { chat } = createHttpApi({
    fetch: async (path) => {
      calls.push(path);
      if (!ids(path)) return new Response(null, { status: 400 });
      const first = calls.length === 1;
      if (first) await held.promise;
      return reply(path, first ? "old" : "new");
    },
  });
  const read = () => Promise.all([1, 2].map((n) => chat.members("a", key(n), true)));
  const first = read();
  await Promise.resolve();
  const next = read();
  const invalid = chat.members("a", "bad,id", true).catch((e) => e.status);
  held.resolve();
  expect((await first)[0]?.[0]?.id).toBe(`old${key(1)}`);
  expect((await next)[0]?.[0]?.id).toBe(`new${key(1)}`);
  expect(await invalid).toBe(400);
  expect(calls).toHaveLength(3);
  expect(calls.filter((p) => ids(p)).every((p) => !p.includes("bad"))).toBe(true);
});

test("a missing channel keeps its own refusal, an empty channel stays empty, old servers fall back per ID", async () => {
  for (const status of [200, 404, 403, 503]) {
    const calls: string[] = [];
    const { chat } = createHttpApi({
      fetch: async (path) => {
        calls.push(path);
        if (ids(path))
          return status === 200
            ? Response.json({ lists: [{ channelId: key(1), members: [] }] })
            : new Response(null, { status });
        if (path.includes(key(2))) return new Response(null, { status: 403 });
        return reply(path, "single");
      },
    });
    const actual = await Promise.all([1, 2, 1, 2].map((n) => chat.members("a", key(n), true).catch((e) => e.status)));
    const one = status === 200 ? [] : status === 404 ? [{ type: "person", id: `single${key(1)}` }] : status;
    const two = status === 503 ? 503 : 403;
    expect(actual).toEqual([one, two, one, two]);
    expect(calls).toHaveLength(status === 404 ? 3 : status === 200 ? 2 : 1);
  }
});
