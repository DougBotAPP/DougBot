import { afterEach, expect, test } from "bun:test";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { and, countQueries, eq, inArray, schema } from "@dougbot/db";
import { channelHasAgent, channelIncludesAgent, enableCaches } from "@dougbot/engine";
import { exhaust } from "@dougbot/ui/testing/property";
import { type Browser, browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let s: TestServer;
afterEach(async () => {
  enableCaches(false);
  await s?.close();
});

async function world() {
  s = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(s);
  const { user } = (await (await signUp(owner, "reader@example.com")).json()) as { user: { id: string } };
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const path = `/api/app/organizations/${orgId}`;
  return { owner, user, orgId, channelId, agentId, path, db: s.db };
}

function client(who: Browser) {
  const calls: string[] = [];
  const { chat } = createHttpApi({
    fetch: async (url) => {
      calls.push(url);
      return who(url);
    },
  });
  return { calls, chat };
}

test("channel pickers share a bounded read, preserving order, empty channels and archived agents", async () => {
  const { orgId, agentId, user, owner, db } = await world();
  const { calls, chat } = client(owner);
  const rows = Array.from({ length: 201 }, (_, i) => ({ id: crypto.randomUUID(), orgId, name: `channel-${i}` }));
  await db.insert(schema.channels).values(rows);
  await db
    .insert(schema.channelMembers)
    .values(
      rows.flatMap(({ id: channelId }, i) => [
        ...(i & 1 ? [{ orgId, channelId, agentId, createdAt: new Date(2) }] : []),
        ...(i & 2 ? [{ orgId, channelId, userId: user.id, createdAt: new Date(1) }] : []),
      ]),
    );
  const available = [
    { type: "person" as const, id: user.id },
    { type: "agent" as const, id: agentId, machine: null },
  ];
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const n of [1, 2, 99, 100, 101, 201]) {
      const ids = rows
        .slice(0, n)
        .map((c) => c.id)
        .reverse();
      calls.length = 0;
      const { result, queries } = await countQueries(() => Promise.all(ids.map((id) => chat.members(orgId, id, true))));
      expect(calls).toHaveLength(Math.ceil(n / 100));
      expect(queries).toBeLessThanOrEqual(7 * Math.ceil(n / 100));
      exhaust(
        result.map((list, i) => ({ list, mask: n - i - 1 })),
        ({ list, mask }) => {
          expect(list).toEqual(available.filter((_, k) => mask & (2 - k)));
        },
      );
    }
  }
  enableCaches(false);
  const only = rows[1]?.id ?? "",
    both = rows[3]?.id ?? "";
  for (const archivedAt of [null, new Date(), null]) {
    await db.update(schema.agents).set({ archivedAt }).where(eq(schema.agents.id, agentId));
    const result = await Promise.all([only, both].map((id) => chat.members(orgId, id, true)));
    expect(result).toEqual(archivedAt ? [[], available.slice(0, 1)] : [available.slice(1), available]);
    for (const id of [only, both]) {
      expect(await channelHasAgent(db, orgId, id)).toBe(!archivedAt);
      expect(await channelIncludesAgent(db, orgId, id, agentId)).toBe(!archivedAt);
      expect(await channelIncludesAgent(db, orgId, id, crypto.randomUUID())).toBe(false);
    }
  }
}, 30000);

test("only readable ordinary channels appear, with independent failures and fresh membership", async () => {
  const { orgId, agentId, owner, path, channelId, db } = await world();
  const person = await joinByInvitation(s, owner, orgId, "person@example.com");
  const userId = ((await (await person("/api/app/me")).json()) as { user: { id: string } }).user.id;
  const other = await seedOrg(owner);
  const rows = Array.from({ length: 8 }, (_, mask) => ({
    id: crypto.randomUUID(),
    orgId,
    name: `room-${mask}`,
    visibility: (mask & 1 ? "public" : "private") as "private" | "public",
    archivedAt: mask & 2 ? new Date() : null,
    kind: mask & 4 ? ("dm" as const) : ("channel" as const),
  }));
  await db.insert(schema.channels).values(rows);
  await db.insert(schema.channelMembers).values(rows.map(({ id }) => ({ orgId, channelId: id, agentId })));
  const ids = [...rows.map((r) => r.id), channelId, other.channelId, crypto.randomUUID()];
  const read = async (who: Browser, keys: string[]) => {
    const res = await who(`${path}/channel-members?ids=${keys.join(",")}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { lists: { channelId: string; members: unknown[] }[] }).lists;
  };
  for (const joined of [false, true, false]) {
    if (joined) await db.insert(schema.channelMembers).values(rows.map((r) => ({ orgId, channelId: r.id, userId })));
    else
      await db.delete(schema.channelMembers).where(
        and(
          eq(schema.channelMembers.userId, userId),
          inArray(
            schema.channelMembers.channelId,
            rows.map((r) => r.id),
          ),
        ),
      );
    for (const who of [owner, person]) {
      const lists = await read(who, [...ids, channelId.toUpperCase()].reverse());
      const expected = [channelId, ...rows.slice(0, who === owner || joined ? 2 : 0).map((c) => c.id)];
      expect(lists.map((c) => c.channelId).sort()).toEqual(expected.sort());
      const { chat } = client(who);
      for (const c of lists) expect(c.members).toEqual(await chat.members(orgId, c.channelId));
      const observed = await Promise.allSettled(ids.map((id) => chat.members(orgId, id, true)));
      const individual = await Promise.allSettled(ids.map((id) => chat.members(orgId, id)));
      const value = (r: PromiseSettledResult<unknown>) => (r.status === "fulfilled" ? r.value : r.reason.status);
      expect(observed.map(value)).toEqual(individual.map(value));
    }
  }
  for (const ids of ["", ",", `${channelId},invalid`, Array(101).fill(channelId).join(",")])
    expect((await owner(`${path}/channel-members?ids=${ids}`)).status).toBe(400);
}, 30000);
