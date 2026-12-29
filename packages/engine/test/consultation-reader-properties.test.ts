import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { enableCaches, listArtifacts } from "../src";
import { agentsDmReads, readerOfRun } from "../src/agents-dm-reads";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
});

async function room() {
  f = await setup();
  const { db, org, owner, agent } = f;
  const orgId = org.id;
  const channelId = crypto.randomUUID();
  await db.insert(schema.channels).values({
    id: channelId,
    orgId,
    name: "agents",
    kind: "dm",
    dmKey: `a:${agent.id}|a:${crypto.randomUUID()}`,
    visibility: "private",
  });
  const author = { orgId, channelId, authorType: "agent" as const, authorAgentId: agent.id, body: "test" };
  const create = async (meta: Record<string, unknown>, agentRunId?: string) => {
    const id = crypto.randomUUID();
    await db.insert(schema.messages).values({ ...author, id, meta, agentRunId });
    return id;
  };
  const run = async (triggerMessageId: string, background = false) => {
    const id = crypto.randomUUID();
    await db.insert(schema.agentRuns).values({
      orgId,
      channelId,
      id,
      triggerMessageId,
      threadRootId: triggerMessageId,
      agentId: agent.id,
      trigger: "mention",
      hop: 1,
      background,
    });
    return id;
  };
  const forPerson = (id: string) => create({ notice: { kind: "github_event", refs: { personId: id } } });
  const reads = async (who: Parameters<typeof agentsDmReads>[3]) => {
    const dm = await agentsDmReads(db, orgId, channelId, who);
    if (!dm) throw Error("missing reader");
    return dm;
  };
  return { db, owner, orgId, channelId, author, create, forPerson, run, reads };
}

// c44c1fa9d5, cca0789b65. A creator's consultations and their routines are different readers.
test("reader equivalence keeps personal IDs, routine creators and unattended work apart", async () => {
  const { db, owner, orgId, channelId, create, forPerson, run, reads } = await room();
  const sources = new Map<string, string[]>();
  for (const id of [owner.id, "another", `routine:${owner.id}`]) {
    const brief = await create({
      routineBrief: {
        creatorUserId: id,
        routineId: crypto.randomUUID(),
        routineRunId: crypto.randomUUID(),
        deliverTo: { channelId },
      },
    });
    const background = await run(brief, true);
    sources.set(`job/${id}`, [
      await create({}, background),
      await create({ notice: { kind: "routine_handoff", refs: { runId: background } } }),
    ]);
    sources.set(`person/${id}`, [await forPerson(id)]);
  }
  sources.set("alone", [await create({})]);
  const runs = await Promise.all(
    [...sources].map(async ([who, ids]) => {
      if (!ids[0]) throw Error("missing source");
      return { who, ids, id: await run(ids[0]) };
    }),
  );
  for (const cache of [false, true]) {
    enableCaches(cache);
    for (const { who, id, ids: mine } of runs) {
      const dm = await reads(() => readerOfRun(db, orgId, id));
      for (const { who: other, ids, id: otherRun } of runs) {
        expect({ who, other, ok: await dm.ofMessages(ids) }).toEqual({ who, other, ok: who === other });
        expect(await dm.ofRun(otherRun)).toBe(who === other);
        expect(await dm.ofMessages([...ids, ...mine])).toBe(who === other);
      }
    }
  }
}, 30000);

test("failed, absent or broken provenance never turns into unattended access", async () => {
  const { create, run, reads } = await room();
  const alone = await create({});
  const runId = await run(alone);
  const missing = crypto.randomUUID();
  const broken = await create({}, missing);
  const failed = await reads(async () => {
    throw Error("unavailable");
  });
  const nobody = await reads(async () => null);
  expect(await nobody.ofMessages([alone])).toBe(true);
  expect(await nobody.ofRun(runId)).toBe(true);
  expect(
    await Promise.all([
      failed.ofMessages([alone]),
      failed.ofRun(runId),
      nobody.ofMessages([broken]),
      nobody.ofRun(missing),
      nobody.ofMessages(["bad-id"]),
      nobody.ofRun(await run(broken)),
    ]),
  ).toEqual([false, false, false, false, false, false]);
});

test("sources are current, scoped to the named conversations and rechecked even after a warm read", async () => {
  const { db, owner, author, channelId, forPerson, reads } = await room();
  const mine = await forPerson(owner.id);
  const elsewhere = crypto.randomUUID();
  await db.insert(schema.messages).values({
    ...author,
    id: elsewhere,
    channelId: f.general.id,
    meta: { notice: { kind: "github_event", refs: { personId: owner.id } } },
  });
  enableCaches();
  const dm = await reads(async () => owner.id);
  expect(await dm.ofMessages([mine, mine.toUpperCase()])).toBe(true);
  expect(await dm.ofMessages([elsewhere])).toBe(false);
  expect(await dm.item({ kind: "fact", channelIds: [channelId, f.general.id], sourceIds: [mine, elsewhere] })).toBe(
    true,
  );
  expect(await dm.item({ kind: "fact", channelIds: [channelId], sourceIds: [mine, elsewhere] })).toBe(false);
  expect(await dm.ofMessages([mine])).toBe(true);
  await db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, mine));
  expect(await dm.ofMessages([mine])).toBe(false);
});

// 598cf5eead. The cap applies before deduplication. No period summary establishes complete provenance.
test("every source must match and truncated summaries stay private", async () => {
  const { owner, channelId, forPerson, reads } = await room();
  const mine = await forPerson(owner.id);
  const other = await forPerson("other");
  const dm = await reads(async () => owner.id);
  for (const kind of ["period_summary", "thread_summary", "fact"]) {
    for (const length of [0, 1, 2, 199, 200, 201]) {
      const sourceIds = Array<string>(length).fill(mine);
      const item = { kind, channelIds: [channelId], sourceIds };
      const ok = length > 0 && kind !== "period_summary" && (kind !== "thread_summary" || length < 200);
      expect(await dm.item(item)).toBe(ok);
      for (const id of [other, crypto.randomUUID()])
        expect(await dm.item({ ...item, sourceIds: [...sourceIds, id] })).toBe(false);
    }
  }
});

test("parallel history and summary reads have bounded query counts for any page width", async () => {
  const { db, author, owner, reads, channelId } = await room();
  const ids = Array.from({ length: 256 }, () => crypto.randomUUID());
  await db.insert(schema.messages).values(
    ids.map((id, i) => ({
      ...author,
      id,
      meta: { notice: { kind: "github_event", refs: { personId: i % 3 === 0 ? "other" : owner.id } } },
    })),
  );
  for (const cache of [false, true]) {
    enableCaches(cache);
    for (const n of [1, 32, 256]) {
      const dm = await reads(async () => owner.id);
      const { queries, result } = await countQueries(() =>
        Promise.all(
          ids
            .slice(0, n)
            .map((id, i) =>
              i % 2 === 0
                ? dm.ofMessages([id])
                : dm.item({ kind: "fact", channelIds: [channelId], sourceIds: [id, id] }),
            ),
        ),
      );
      expect(result).toEqual(ids.slice(0, n).map((_, i) => i % 3 !== 0));
      expect(queries).toBeLessThanOrEqual(2);
    }
  }
});

test("every version must belong to this reader and workspace, regardless of list size", async () => {
  const { db, owner, orgId, channelId, forPerson, run } = await room();
  const agentId = f.agent.id;
  const runId = await run(await forPerson(owner.id));
  const other = await run(await forPerson("other"));
  const actor = { type: "agent" as const, agentId, channelId, runId };
  await db.insert(schema.channelMembers).values({ orgId, channelId, agentId });
  const files = Array.from({ length: 72 }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId,
    channelId,
    title: String(i),
    kind: "document" as const,
    createdByType: "agent",
    createdById: agentId,
    updatedByType: "agent",
    updatedById: agentId,
  }));
  await db.insert(schema.artifacts).values(files);
  await db.insert(schema.artifactVersions).values(
    files.flatMap(({ id: artifactId }, i) => {
      const row = {
        orgId,
        artifactId,
        version: 1,
        blobKey: "b",
        contentType: "text/plain",
        size: 1,
        sha256: "s",
        authorType: "agent",
        authorId: agentId,
        runId,
      };
      const mode = i % 6;
      if (mode === 1) return [];
      return [
        row,
        {
          ...row,
          version: 2,
          orgId: mode === 2 ? crypto.randomUUID() : orgId,
          runId: mode === 3 ? null : mode === 4 ? other : mode === 5 ? crypto.randomUUID() : runId,
        },
      ];
    }),
  );
  for (const limit of [6, 36, 72]) {
    const { queries, result } = await countQueries(() =>
      listArtifacts(db, actor, orgId, { channelId, limit, sort: "name" }),
    );
    expect(result.map((r) => r.title)).toEqual(
      files
        .map((r) => r.title)
        .sort()
        .slice(0, limit)
        .filter((t) => Number(t) % 6 === 0),
    );
    expect(queries).toBeLessThan(25);
  }
});
