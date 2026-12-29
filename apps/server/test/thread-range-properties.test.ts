import { afterEach, expect, test } from "bun:test";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { loadThreadRange } from "@dougbot/client/lib/threads";
import { eq, schema, sql } from "@dougbot/db";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let server: TestServer;
afterEach(async () => server?.close());

async function fixture() {
  server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(server);
  const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
  const { orgId, channelId } = await seedOrg(owner);
  const paths: string[] = [];
  const api = createHttpApi({
    fetch: async (path, init) => {
      paths.push(path);
      return owner(path, {
        method: init.method,
        body: init.body,
        headers: Object.fromEntries(new Headers(init.headers)),
      });
    },
  });
  const row = (n: number) => ({
    orgId,
    channelId,
    authorType: "person" as const,
    authorUserId: user.id,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    createdAt: new Date(1_770_000_000_000 + n),
    body: `line ${n}`,
  });
  const open = (first: number, last: number, skip: number[] = []) =>
    api.threads.create(orgId, {
      channelId,
      firstMessageId: row(first).id,
      lastMessageId: row(last).id,
      excludedMessageIds: skip.map((i) => row(i).id),
    });
  return { paths, api, row, open, orgId, db: server.db };
}

test("a referenced stretch opens in one read even past 1,000 newer messages or after its endpoints disappear", async () => {
  const { paths, api, row, open, orgId, db } = await fixture();
  await db.insert(schema.messages).values(Array.from({ length: 1100 }, (_, i) => row(i)));
  for (const [a, b] of [
    [1, 6],
    [193, 191],
    [900, 903],
    [1099, 1099],
  ] as const) {
    const from = Math.min(a, b),
      to = Math.max(a, b);
    const skip = from === to ? [] : [from + 1];
    const thread = await open(a, b, skip);
    const expected = Array.from({ length: to - from + 1 }, (_, i) => i + from).filter((i) => !skip.includes(i));
    for (const deleted of [false, true]) {
      if (deleted)
        await db
          .update(schema.messages)
          .set({ deletedAt: new Date() })
          .where(eq(schema.messages.id, row(from).id));
      paths.length = 0;
      const read = await loadThreadRange(api, orgId, thread);
      expect(read.map((m) => m.id)).toEqual(expected.filter((i) => !deleted || i !== from).map((i) => row(i).id));
      expect(paths).toEqual([`/api/app/organizations/${orgId}/threads/${thread.id}/context`]);
    }
  }
}, 30000);

test("426d7d5b2d: all 500 moved rows survive later replies, an extension beyond the marker and a return", async () => {
  const { api, row, open, orgId, db } = await fixture();
  await db.insert(schema.messages).values(Array.from({ length: 501 }, (_, i) => row(i)));
  await expect(open(0, 500)).rejects.toMatchObject({ code: "thread.range_too_long" });
  const thread = await open(0, 500, [100]);
  const moved = await api.threads.act(orgId, thread.id, "move");
  await db.insert(schema.messages).values(
    Array.from({ length: 225 }, (_, i) => ({
      ...row(700 + i),
      threadId: thread.id,
      createdAt: new Date(Date.now() + i),
    })),
  );
  const read = async (view: typeof thread) => (await loadThreadRange(api, orgId, view)).map((m) => m.id);
  const expected = Array.from({ length: 501 }, (_, i) => i)
    .filter((i) => i !== 100)
    .map((i) => row(i).id);
  expect(await read(moved)).toEqual(expected);
  const late = { ...row(1000), createdAt: new Date(Date.now() + 500) };
  await db.insert(schema.messages).values(late);
  const adjusted = await api.threads.update(orgId, thread.id, { firstMessageId: row(1).id, lastMessageId: late.id });
  expect(await read(adjusted)).toEqual([...expected.slice(1), late.id]);
  expect(await read(await api.threads.act(orgId, thread.id, "return"))).toEqual([...expected.slice(1), late.id]);
}, 30000);

test("database order resolves reversed edges and ties without taking neighbors from the same microsecond", async () => {
  const { api, row, open, orgId, db } = await fixture();
  const order = [8, 1, 3, 5, 6, 0, 2, 4, 7];
  const offsets = [0, 0, 0, 100, 100, 100, 999, 999, 999];
  await db.insert(schema.messages).values(
    order
      .map((i, j) => ({
        ...row(i),
        createdAt: sql`${row(0).createdAt.toISOString()}::timestamptz + ${offsets[j]}::int * interval '1 microsecond'`,
      }))
      .reverse(),
  );
  const sorted = [1, 3, 8, 0, 5, 6, 2, 4, 7];
  for (const [a, b] of [
    [0, 0],
    [1, 1],
    [1, 7],
    [2, 4],
    [5, 6],
    [6, 8],
  ] as const) {
    const expected = sorted.slice(a, b + 1);
    const thread = await open(expected.at(-1) as number, expected[0] as number);
    const moved = await api.threads.act(orgId, thread.id, "move");
    const back = await api.threads.act(orgId, thread.id, "return");
    for (const view of [thread, moved, back]) expect(view.context?.count).toBe(expected.length);
    expect((await loadThreadRange(api, orgId, back)).map((m) => m.id)).toEqual(expected.map((i) => row(i).id));
  }
}, 30000);
