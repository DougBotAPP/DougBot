import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { approvalWaits } from "../src/approval-grants";
import { agentBrowserProfiles } from "../src/browser/profiles";
import { caches, clearCaches, enableCaches, markOrgResource } from "../src/cache";
import { sessionTabMap } from "../src/conversation-sessions";
import { deviceRoster } from "../src/device-resolve";
import { agentRepositoryList } from "../src/git/repos";
import { insertMessage } from "../src/messages";
import { hasRows, resourceNames } from "../src/org-rows";
import { assignHandle, getMembership, updateMyProfile } from "../src/organizations";
import { runReadOutside } from "../src/outside";
import { peopleHere } from "../src/people-here";
import { releaseProfileTurns } from "../src/runs";
import { approvalsLevelOf } from "../src/tools/run-policy";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));

test("membership and the workspace directory occupy different keys for every user ID and read order", async () => {
  const { db, org } = await setup();
  const ids = ["people-here", "PEOPLE-HERE", "", ":", "people:here"];
  await db
    .insert(schema.users)
    .values(ids.map((id, i) => ({ id, name: `Person ${i}`, email: `person${i}@example.org` })));
  await db
    .insert(schema.organizationMembers)
    .values(ids.map((userId) => ({ orgId: org.id, userId, role: "member" as const })));
  const directory = await peopleHere(db, org.id);
  enableCaches();
  for (const id of ids)
    for (const first of [true, false]) {
      clearCaches();
      const person = () => getMembership(db, id, org.id.toUpperCase());
      if (first) expect((await person())?.role).toBe("member");
      expect(await peopleHere(db, org.id)).toEqual(directory);
      expect((await person())?.role).toBe("member");
    }
});

test("07a9e29177 cached people observe committed handle changes and ignore rolled-back changes", async () => {
  const { db, org, owner } = await setup();
  enableCaches();
  for (const warm of [false, true]) {
    clearCaches();
    const name = warm ? "warm" : "cold";
    const read = async (conn: typeof db) => (await peopleHere(conn, org.id)).find((p) => p.userId === owner.id)?.handle;
    if (warm) await read(db);
    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(schema.organizationMembers)
          .set({ handle: "transient" })
          .where(eq(schema.organizationMembers.userId, owner.id));
        expect(await read(tx)).toBe("transient");
        throw new Error("cancel handle");
      }),
    ).rejects.toThrow("cancel handle");
    expect(await read(db)).not.toBe("transient");
    await updateMyProfile(db, owner.id, org.id, { handle: name });
    expect(await read(db)).toBe(name);
  }
});

test("5273cf3b0f a first pending approval becomes eligible for a spoken answer even after an empty read", async () => {
  const { db, org, agent, general } = await setup();
  enableCaches();
  for (const status of ["approved", "refused", "canceled", "expired"] as const) {
    clearCaches();
    const waiting = () => approvalWaits(db, org.id, general.id);
    expect(await waiting()).toBe(false);
    const id = crypto.randomUUID();
    await db.insert(schema.approvals).values({
      id,
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: id,
      tool: "test",
      scope: "test",
      params: {},
      actionHash: id,
      title: "Card",
      expiresAt: new Date(Date.now() + 60000),
    });
    expect(await waiting()).toBe(true);
    expect(await approvalWaits(db, org.id, crypto.randomUUID())).toBe(false);
    await db.update(schema.approvals).set({ status }).where(eq(schema.approvals.id, id));
    expect(await waiting()).toBe(false);
  }
});

test("an empty repository list cannot hide restrictions made in the current transaction", async () => {
  const { db, org, agent } = await setup();
  enableCaches();
  for (const n of [1, 2, 9]) {
    clearCaches();
    const read = (conn: typeof db) => agentRepositoryList(conn, org.id, agent.id);
    expect(await read(db)).toEqual([]);
    await expect(
      db.transaction(async (tx) => {
        const repos = Array.from({ length: n }, (_, i) => `team/repo${i}`);
        await tx
          .insert(schema.agentRepositories)
          .values(repos.map((repo, position) => ({ orgId: org.id, agentId: agent.id, repo, position })).reverse());
        expect(await read(tx)).toEqual(repos);
        throw new Error("cancel restriction");
      }),
    ).rejects.toThrow("cancel restriction");
    expect(await read(db)).toEqual([]);
  }
});

test("d89ed3b9ee the mark in the conversation follows transaction visibility in both directions", async () => {
  const { db, org, owner, general } = await setup();
  const post = (body: string) =>
    insertMessage(db, { orgId: org.id, channelId: general.id, author: { type: "person", userId: owner.id }, body });
  const earlier = await post("Earlier");
  const trigger = await post("Latest");
  enableCaches();
  for (const warm of [false, true]) {
    clearCaches();
    const run = { id: crypto.randomUUID(), orgId: org.id, background: false, triggerMessageId: trigger.id };
    const read = (conn: typeof db) =>
      runReadOutside(conn, run, { kind: "person", personId: owner.id }, {}, { skipStepRead: true });
    if (warm) expect(await read(db)).toBe(false);
    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(schema.messages)
          .set({ meta: { readOutside: true } })
          .where(eq(schema.messages.id, earlier.id));
        expect(await read(tx)).toBe(true);
        throw new Error("cancel mark");
      }),
    ).rejects.toThrow("cancel mark");
    expect(await read(db)).toBe(false);
  }
});

test("a profile filtered from the active list may still hold a turn to release", async () => {
  const { db, org, agent } = await setup();
  const [computer] = await db.insert(schema.machines).values({ orgId: org.id, name: "box" }).returning();
  if (!computer) throw new Error("missing fixture machine");
  enableCaches();
  for (const warm of [true, false]) {
    clearCaches();
    const runId = crypto.randomUUID();
    const [profile] = await db
      .insert(schema.browserProfiles)
      .values({ orgId: org.id, name: "gone", machineId: computer.id, deletedAt: new Date(), heldByRunId: runId })
      .returning();
    if (!profile) throw new Error("missing fixture profile");
    if (warm) expect(await agentBrowserProfiles(db, org.id, agent.id)).toEqual([]);
    await releaseProfileTurns(db, runId, org.id);
    const [row] = await db.select().from(schema.browserProfiles).where(eq(schema.browserProfiles.id, profile.id));
    expect(row?.heldByRunId).toBeNull();
  }
});

test("transaction boundaries are visible to their writer and disappear on rollback, cold and warm", async () => {
  const { db, org, general } = await setup();
  enableCaches();
  for (const warm of [false, true]) {
    clearCaches();
    const id = crypto.randomUUID();
    const read = (conn: typeof db) => sessionTabMap(conn, org.id, general.id);
    if (warm) expect((await read(db)).size).toBe(1);
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(schema.conversationSessions).values({ id, orgId: org.id, channelId: general.id });
        expect((await read(tx)).has(id)).toBe(true);
        throw new Error("cancel boundary");
      }),
    ).rejects.toThrow("cancel boundary");
    expect((await read(db)).has(id)).toBe(false);
  }
});

test("assigning a missing handle invalidates a previously read directory", async () => {
  const { db, org, owner } = await setup();
  enableCaches();
  for (const handle of ["", null]) {
    clearCaches();
    await db.update(schema.organizationMembers).set({ handle }).where(eq(schema.organizationMembers.userId, owner.id));
    const read = async () => (await peopleHere(db, org.id)).find((p) => p.userId === owner.id)?.handle;
    expect(await read()).toBe(handle);
    const filled = await assignHandle(db, org.id, owner.id);
    expect(filled).toBeTruthy();
    expect(await read()).toBe(filled);
  }
});

test("a4b2a57cb9 one cold roster statement never hides deleted phones, approval settings follow every change", async () => {
  const { db, org, agent } = await setup();
  await db
    .insert(schema.machinePhones)
    .values({ orgId: org.id, name: "Deleted", platform: "ios", serial: "123", deletedAt: new Date() });
  enableCaches();
  for (const level of ["never", "always", "risky", "never"] as const) {
    caches.deviceRoster.clear();
    const { queries, result } = await countQueries(() => deviceRoster(db, org.id));
    expect(queries).toBe(1);
    expect(result.phones).toEqual([]);
    expect(await hasRows(db, org.id, "machinePhones")).toBe(true);
    await db
      .update(schema.agents)
      .set({ approvalsLevel: level, cliSession: false })
      .where(eq(schema.agents.id, agent.id));
    expect(await approvalsLevelOf(db, org.id, agent.id)).toBe(level);
  }
});

test("batched, repeated and reordered probes match independent reads, one statement per cold workspace", async () => {
  const { db, org, owner, general, agent } = await setup();
  const other = crypto.randomUUID();
  await db.insert(schema.machines).values({ orgId: org.id, name: "Laptop" });
  await db.insert(schema.agentRepositories).values({ orgId: org.id, agentId: agent.id, repo: "test/one", position: 0 });
  await insertMessage(db, {
    orgId: org.id,
    channelId: general.id,
    author: { type: "person", userId: owner.id },
    body: "card=abc",
    meta: { readOutside: true, steeredRunIds: [], notice: { kind: "follow_up", refs: { state: "pending" } } },
  });
  const truth = new Map(
    await Promise.all(resourceNames.map(async (key) => [key, await hasRows(db, org.id, key)] as const)),
  );
  for (const positive of [
    "machines",
    "agentRepositories",
    "readOutsideMessages",
    "steeredMessages",
    "followUps",
    "portalCardLinks",
  ] as const)
    expect(truth.get(positive)).toBe(true);
  enableCaches();
  for (const keys of [
    resourceNames,
    [...resourceNames].reverse(),
    resourceNames.filter((_, i) => i % 3 === 0),
    ["machines", "machines"] as const,
  ]) {
    clearCaches();
    for (const cold of [true, false]) {
      const { queries, result } = await countQueries(() =>
        Promise.all(
          keys.flatMap((k) => [hasRows(db, org.id, k), hasRows(db, other, k), hasRows(db, org.id.toUpperCase(), k)]),
        ),
      );
      expect(result).toEqual(keys.flatMap((k) => [truth.get(k) === true, false, truth.get(k) === true]));
      expect(queries).toBe(cold ? 2 : 0);
    }
    markOrgResource(org.id.toUpperCase(), "machines");
    expect((await countQueries(() => hasRows(db, org.id, "machines"))).queries).toBe(1);
  }
});

test("invalidation after dispatch prevents an old batch from satisfying or replacing a new read", async () => {
  const { db, org } = await setup();
  enableCaches();
  const pending = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let paused = true;
  const gated = new Proxy(db, {
    get(target, key) {
      if (key !== "execute") return Reflect.get(target, key);
      return async (query: Parameters<typeof db.execute>[0]) => {
        const row = await db.execute(query);
        if (paused) {
          paused = false;
          pending.resolve();
          await resume.promise;
        }
        return row;
      };
    },
  });
  const first = Promise.all([hasRows(gated, org.id, "machines"), hasRows(gated, org.id, "agentWorks")]);
  try {
    await pending.promise;
    await db.insert(schema.machines).values({ orgId: org.id, name: "New" });
    markOrgResource(org.id, "machines");
    expect(await hasRows(gated, org.id, "machines")).toBe(true);
  } finally {
    resume.resolve();
  }
  expect(await first).toEqual([false, false]);
  expect(await countQueries(() => hasRows(gated, org.id, "machines"))).toEqual({ queries: 0, result: true });
});

test("a committed progress message invalidates resource misses even before the final reply", async () => {
  const { db, org, owner, general, agent, tools } = await setup({ sayNow: true });
  if (!tools) throw new Error("Missing tool gateway");
  enableCaches();
  const orgId = org.id,
    channelId = general.id,
    agentId = agent.id;
  const flags = () => Promise.all([hasRows(db, orgId, "readOutsideMessages"), hasRows(db, orgId, "portalCardLinks")]);
  expect(await flags()).toEqual([false, false]);
  for (const outside of [false, true]) {
    const trigger = await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "person", userId: owner.id },
      body: "Please check the request",
    });
    const context = { orgId, agentId, channelId, threadRootId: trigger.id, triggerMessageId: trigger.id };
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        ...context,
        trigger: "mention",
        hop: 1,
        status: "running",
        startedAt: new Date(),
        transcript: { harnessTried: outside ? ["WebFetch"] : [] },
      })
      .returning();
    if (!run) throw new Error("Missing test run");
    const reply = await tools.invoke(
      { ...context, db, runId: run.id },
      {
        toolUseId: crypto.randomUUID(),
        name: "say_now",
        input: { text: outside ? "I am checking card=xyz now." : "I am looking at this now." },
      },
    );
    if (reply.type !== "result") throw new Error(reply.type);
    expect(reply.output.isError).not.toBe(true);
    expect(await flags()).toEqual([outside, outside]);
  }
});
