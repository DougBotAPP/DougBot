import { afterEach, expect, test } from "bun:test";
import type { SearchDocument, SearchKind } from "@dougbot/adapters";
import { and, countQueries, eq, schema, sql } from "@dougbot/db";
import {
  addChannelMember,
  agentSearchChannels,
  archiveThread,
  createChannel,
  createContextToolSource,
  createOrganization,
  indexSource,
  openDm,
  registerDocumentBuilder,
  reindexOrg,
  searchForUser,
} from "../src";
import { builders } from "../src/search-sources";
import { setupEach } from "./fixtures";
import { agentRunRow, channelRoutine, fire } from "./routine-fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { messages, searchDocuments } = schema;
const ids = (rows: { sourceId: string }[]) => rows.map((r) => r.sourceId).sort();

test("reindex advances through equal timestamps, skipped pages and multiple channels exactly once", async () => {
  const { db, org, owner, general, context } = await setup();
  const orgId = org.id;
  const second = await createChannel(db, owner.id, orgId, { name: "other" });
  const data = Array.from({ length: 37 }, (_, i) => ({
    orgId,
    id: Bun.randomUUIDv7(),
    channelId: i % 3 ? general.id : second.id,
    body: `line ${i}`,
    authorType: "person" as const,
    authorUserId: owner.id,
    createdAt: sql`'2026-03-01 02:00:00+00'::timestamptz + ${Math.floor(i / 10)}::int * interval '1 microsecond'`,
    deletedAt: i === 29 ? new Date() : null,
    meta:
      i < 13
        ? {}
        : i < 20
          ? { localReport: true }
          : i < 24
            ? { routineBrief: true }
            : i < 27
              ? { notice: { kind: "proposal_result" } }
              : {},
  }));
  await db.insert(messages).values([...data].reverse());
  const expected = data
    .filter((_, i) => i < 13 || (i >= 27 && i !== 29))
    .map((r) => r.id)
    .sort();
  const backend = await context.search.forOrg(orgId);
  for (const pageSize of [3, 1, 2, 7, 9, 12, 36, 37, 200]) {
    const sent: string[] = [];
    const search = {
      forOrg: async () => ({
        ...backend,
        upsert: async (docs: SearchDocument[]) => {
          expect(docs.length).toBeLessThanOrEqual(pageSize);
          for (const doc of docs) {
            if (sent.includes(doc.sourceId)) throw new Error("Repeated source in a later page");
            sent.push(doc.sourceId);
          }
        },
      }),
    };
    const { result, queries } = await countQueries(() =>
      reindexOrg({ ...context, search }, orgId, { kinds: ["message"], pageSize }),
    );
    expect(sent.sort()).toEqual(expected);
    expect(result).toBe(expected.length);
    expect(queries).toBeLessThanOrEqual(Math.floor(36 / pageSize) + 1);
  }
});

test("one read and one write per full page, including the last page", async () => {
  const { db, org, owner, general, context } = await setup();
  const rows = Array.from({ length: 401 }, (_, i) => ({
    orgId: org.id,
    channelId: general.id,
    body: `doc ${i}`,
    authorType: "person" as const,
    authorUserId: owner.id,
    createdAt: new Date(1770000000000 + i),
  }));
  await db.insert(messages).values(rows);
  const { result, queries } = await countQueries(() => reindexOrg(context, org.id, { kinds: ["message"] }));
  expect(result).toBe(rows.length);
  expect(queries).toBe(6);
  expect(await db.select({ id: searchDocuments.sourceId }).from(searchDocuments)).toHaveLength(rows.length);
});

test("a full rebuild and a kind selection agree with single-document indexing on live sources and scopes", async () => {
  const { db, org, owner, agent, general, context } = await setup();
  const orgId = org.id;
  const base = {
    orgId,
    createdByType: "person",
    createdById: owner.id,
    updatedByType: "person",
    updatedById: owner.id,
  };
  const files = await db
    .insert(schema.artifacts)
    .values(
      ["conversation", "people", "everyone", "hidden", "deleted"].map((kind, i) => ({
        ...base,
        title: kind,
        kind: "document" as const,
        excerpt: `file ${i}`,
        channelId: i === 0 ? general.id : null,
        share: i === 2 ? ("everyone" as const) : i === 1 ? ("people" as const) : ("conversation" as const),
        inDrive: i !== 3,
        deletedAt: i === 4 ? new Date() : null,
      })),
    )
    .returning();
  const tasks = await db
    .insert(schema.issues)
    .values(
      [0, 1, 2].map((n) => ({
        ...base,
        number: n + 1,
        title: `task ${n}`,
        restricted: n === 1,
        channelId: n === 2 ? general.id : null,
      })),
    )
    .returning();
  const actions = await db
    .insert(schema.teamActions)
    .values(
      [general.id, null].map((channelId) => ({
        orgId,
        channelId,
        agentId: agent.id,
        source: "tool" as const,
        tool: "send",
        targets: ["email:contact@example.com"],
      })),
    )
    .returning();
  const wiki = await db
    .insert(schema.wikiPages)
    .values(
      [null, new Date()].map((deletedAt, i) => ({
        ...base,
        slug: `guide-${i}`,
        title: "Guide",
        body: "Words",
        tags: ["docs"],
        deletedAt,
      })),
    )
    .returning();
  const memories = await db
    .insert(schema.contextItems)
    .values(
      ["active", "archived", "replaced"].map((state, i) => ({
        orgId,
        kind: "fact" as const,
        scopeType: "org",
        content: "Context",
        subjectKey: "ship release",
        status: i === 1 ? ("archived" as const) : ("active" as const),
        supersededBy: state === "replaced" ? Bun.randomUUIDv7() : null,
      })),
    )
    .returning();
  const groups: [SearchKind, { id: string }[]][] = [
    ["issue", tasks],
    ["file", files.slice(0, 3)],
    ["action", actions.slice(0, 1)],
    ["wiki", wiki.slice(0, 1)],
    ["context_item", memories.slice(0, 1)],
  ];
  const read = () =>
    db
      .select({
        sourceId: searchDocuments.sourceId,
        kind: searchDocuments.kind,
        title: searchDocuments.title,
        body: searchDocuments.body,
        channelIds: searchDocuments.channelIds,
        createdAt: searchDocuments.sourceCreatedAt,
      })
      .from(searchDocuments)
      .orderBy(searchDocuments.sourceId);
  for (const [kind, rows] of groups)
    for (const { id } of rows) await indexSource(context, { orgId, kind, sourceId: id });
  const expected = await read();
  expect(ids(expected)).toEqual(groups.flatMap(([, rows]) => rows.map((r) => r.id)).sort());
  for (const kinds of [["issue", "file"], ["action", "context_item", "wiki"], []] as SearchKind[][]) {
    await db.delete(searchDocuments);
    const wanted = expected.filter((r) => !kinds.length || kinds.includes(r.kind as SearchKind));
    expect(await reindexOrg(context, orgId, { kinds, pageSize: 2 })).toBe(wanted.length);
    expect(await read()).toEqual(wanted);
  }
});

test("1619e5e269: rebuilding an archived thread keeps its root searchable and its replies out for every scope", async () => {
  const { db, org, owner, general, context } = await setup();
  const base = { orgId: org.id, channelId: general.id, authorType: "person" as const, authorUserId: owner.id };
  const root = { ...base, id: Bun.randomUUIDv7(), body: "archiveprobe root" };
  await db.insert(messages).values([
    root,
    ...Array.from({ length: 6 }, (_, i) => ({
      ...base,
      id: Bun.randomUUIDv7(),
      threadId: root.id,
      body: `archiveprobe reply ${i}`,
    })),
  ]);
  await archiveThread({ db }, owner.id, org.id, root.id);
  await reindexOrg(context, org.id, { kinds: ["message"] });
  for (const channelIds of [undefined, [general.id]]) {
    const hits = await searchForUser(context, owner.id, org.id, { text: "archiveprobe", channelIds });
    expect(hits.map((h) => h.snippet)).toEqual([root.body]);
  }
});

test("9e55b9263b: the last eligible copy wins across mixed batches, UUID case and absent channels", async () => {
  const { db, org, general, search } = await setup();
  const backend = await search.forOrg(org.id);
  const sourceId = Bun.randomUUIDv7();
  const base = { orgId: org.id, sourceId, channelIds: [general.id], createdAt: new Date() };
  const vector = Array.from({ length: 1024 }, (_, i) => (i === 1 ? 1 : 0));
  const docs: SearchDocument[] = [
    { ...base, kind: "message", body: "first" },
    { ...base, kind: "wiki", body: "wiki" },
    {
      ...base,
      sourceId: sourceId.toUpperCase(),
      kind: "message",
      body: "last",
      embedding: vector,
      embeddingModel: "fake",
    },
    { ...base, kind: "message", body: "missing", channelIds: [Bun.randomUUIDv7()] },
    { ...base, kind: "message", body: "empty", channelIds: [] },
  ];
  const { queries } = await countQueries(() => backend.upsert(docs));
  expect(queries).toBe(1);
  const rows = await db
    .select()
    .from(searchDocuments)
    .where(eq(searchDocuments.orgId, org.id))
    .orderBy(searchDocuments.kind);
  expect(rows.map((d) => [d.kind, d.body, d.embeddingModel])).toEqual([
    ["message", "last", "fake"],
    ["wiki", "wiki", null],
  ]);
  expect(rows[0]?.embedding).toEqual(vector);
  await expect(
    backend.upsert([...docs, { ...base, kind: "message", body: "other", orgId: Bun.randomUUIDv7() }]),
  ).rejects.toThrow("another organization");
});

test("an identical rebuild preserves stored rows while content, scope, model and vector changes still replace them", async () => {
  const { org, search, db, general } = await setup();
  const index = await search.forOrg(org.id);
  const first: SearchDocument = {
    orgId: org.id,
    kind: "wiki",
    sourceId: Bun.randomUUIDv7(),
    channelIds: [],
    title: "guide",
    body: "plan",
    createdAt: new Date(),
  };
  const second = { ...first, sourceId: Bun.randomUUIDv7() };
  const read = () => db.select().from(searchDocuments).where(eq(searchDocuments.sourceId, first.sourceId));
  const vector = Array(1024).fill(0);
  let next = first;
  for (const change of [
    {},
    { title: "Another" },
    { body: "new" },
    { channelIds: [general.id] },
    { embedding: vector, embeddingModel: "a" },
    { embeddingModel: "b" },
    { embedding: [1, ...vector.slice(1)] },
    { createdAt: new Date(1770000000000) },
    { embedding: null, embeddingModel: null },
  ]) {
    next = { ...next, ...change };
    await index.upsert([next, second]);
    const [before] = await read();
    if (!before) throw new Error("Missing indexed document");
    const { createdAt, ...fields } = next;
    expect(before).toMatchObject({ ...fields, sourceCreatedAt: createdAt });
    await index.upsert([second, next]);
    expect(await read()).toEqual([before]);
  }
});

test("a failed page leaves every word searchable and retries with the original error", async () => {
  const { db, org, owner, general, context } = await setup();
  const docs = Array.from({ length: 17 }, (_, i) => ({
    orgId: org.id,
    channelId: general.id,
    body: `word ${i}`,
    authorType: "person" as const,
    authorUserId: owner.id,
  }));
  await db.insert(messages).values(docs);
  const failure = new Error("unavailable");
  const broken = {
    ...context,
    gateway: {
      embed: async () => {
        throw failure;
      },
    },
  };
  await expect(reindexOrg(broken, org.id, { kinds: ["message"] })).rejects.toBe(failure);
  const hits = await searchForUser(context, owner.id, org.id, { text: "word", limit: 20 });
  expect(hits.map((h) => h.snippet).sort()).toEqual(docs.map((m) => m.body).sort());
});

for (const mode of ["dm", "channel"] as const)
  test(`525f1b16e3, 379bcec793, f182f72f40: routine reports in a ${mode} reach its messages without inheriting the creator's files`, async () => {
    const f = await setup();
    const { db, owner, org, agent } = f;
    const channel =
      mode === "dm"
        ? await openDm(db, owner.id, org.id, { agentId: agent.id })
        : await createChannel(db, owner.id, org.id, { name: "report", visibility: "private" });
    const channelId = channel.id;
    if (mode === "channel") await addChannelMember(db, owner.id, org.id, channelId, { agentId: agent.id });
    const routine = await channelRoutine(f, {
      target: mode === "dm" ? { type: "dm" } : { type: "channel", channelId },
    });
    const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
    const ctx = { ...run, db, runId: run.id };
    const tool = (await createContextToolSource(f.context).tools(ctx)).find((t) => t.name === "search_context");
    if (!tool) throw new Error("Missing search_context");
    await db
      .insert(messages)
      .values({ orgId: org.id, channelId, body: "reportprobe message", authorType: "person", authorUserId: owner.id });
    await db.insert(schema.artifacts).values({
      orgId: org.id,
      channelId,
      title: "reportprobe file",
      excerpt: "fileprobe",
      kind: "document",
      createdByType: "person",
      createdById: owner.id,
      updatedByType: "person",
      updatedById: owner.id,
    });
    await reindexOrg(f.context, org.id, { kinds: ["file", "message"] });
    for (const member of [true, false]) {
      if (!member)
        await db
          .delete(schema.channelMembers)
          .where(and(eq(schema.channelMembers.channelId, channelId), eq(schema.channelMembers.userId, owner.id)));
      for (const files of [true, false]) {
        const visible = await agentSearchChannels(db, org.id, agent.id, run.channelId, { files });
        expect(visible.includes(channelId)).toBe(member && !files);
      }
      for (const kinds of [["file"], ["message"], ["file", "message"]]) {
        const result = await tool.execute({ query: "reportprobe", kinds }, ctx);
        expect(result.content.includes("reportprobe message")).toBe(member && kinds.includes("message"));
        expect(result.content).not.toContain("fileprobe");
        expect(result.content).not.toContain("reportprobe file");
      }
    }
  });

test("deletion follows exact (kind, source id) pairs even across UUID aliases and overlapping workspaces", async () => {
  const { org, db, search } = await setup();
  const index = await search.forOrg(org.id);
  const kinds: SearchKind[] = ["wiki", "issue", "file", "context_item", "action"];
  const keys = Array.from({ length: 5 }, () => Bun.randomUUIDv7());
  const docs = kinds.flatMap((kind) =>
    keys.map((sourceId) => ({ orgId: org.id, kind, sourceId, channelIds: [], body: kind, createdAt: new Date() })),
  );
  for (const width of [0, 1, 2, 3, 4, 5]) {
    await index.upsert(docs);
    const refs = kinds.slice(0, width).map((kind, i) => ({ kind, sourceId: String(keys[i]).toUpperCase() }));
    const other = await search.forOrg(Bun.randomUUIDv7());
    await other.delete(refs);
    const { queries } = await countQueries(() => index.delete(refs));
    expect(queries).toBe(width ? 1 : 0);
    const key = (d: { kind: string; sourceId: string }) => d.kind + d.sourceId.toLowerCase();
    const removed = new Set(refs.map(key));
    const rows = await db.select().from(searchDocuments);
    expect(rows.map(key).sort()).toEqual(
      docs
        .map(key)
        .filter((k) => !removed.has(k))
        .sort(),
    );
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "9e55b9263b: a blocked batch rechecks channel deletion after the writer commits",
  async () => {
    const { org, owner, db, general, search } = await setup();
    const index = await search.forOrg(org.id);
    for (const reverse of [false, true]) {
      const gone = await createChannel(db, owner.id, org.id, { name: reverse ? "gone-reversed" : "gone" });
      const docs = [general, gone].map((c) => ({
        orgId: org.id,
        kind: "message" as const,
        sourceId: Bun.randomUUIDv7(),
        channelIds: [c.id],
        body: c.name,
        createdAt: new Date(),
      }));
      let pending: Promise<void> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .update(schema.channels)
          .set({ deletedAt: new Date(), archivedAt: new Date() })
          .where(eq(schema.channels.id, gone.id));
        pending = index.upsert(reverse ? [...docs].reverse() : docs);
        await waitForWriter(tx);
      });
      await pending;
      expect(ids(await db.select().from(searchDocuments))).toEqual(ids(docs.slice(0, 1)));
      await index.delete(docs);
    }
  },
);

test("a conflicting source can never change the workspace of an existing document", async () => {
  const { org, owner, db, search } = await setup();
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other", context: "Other workspace" });
  const sourceId = Bun.randomUUIDv7();
  const doc = {
    orgId: org.id,
    sourceId,
    kind: "wiki" as const,
    body: "original",
    channelIds: [],
    createdAt: new Date(),
  };
  await (await search.forOrg(org.id)).upsert([doc]);
  const index = await search.forOrg(other.id);
  const collision = { ...doc, orgId: other.id, body: "collision" };
  for (const batch of [[collision], [collision, { ...collision, sourceId: Bun.randomUUIDv7() }]]) {
    await index.upsert(batch);
    const rows = await db.select().from(searchDocuments).where(eq(searchDocuments.sourceId, sourceId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orgId: org.id, body: "original" });
  }
});

test("a replacement builder controls both single jobs and every page of the original source", async () => {
  const { db, org, owner, general, context } = await setup();
  const original = builders.get("message");
  if (!original) throw new Error("Missing message builder");
  const rows = await db
    .insert(messages)
    .values(
      Array.from({ length: 7 }, (_, i) => ({
        orgId: org.id,
        channelId: general.id,
        authorType: "person" as const,
        authorUserId: owner.id,
        body: String(i),
      })),
    )
    .returning({ id: messages.id });
  const expected = rows
    .slice(2)
    .map((row) => row.id)
    .sort();
  try {
    registerDocumentBuilder("message", async (db, orgId, id) => {
      const doc = await original(db, orgId, id);
      return doc && expected.includes(id) ? { ...doc, body: "custom" } : null;
    });
    for (const size of [1, 3, 200]) {
      await reindexOrg(context, org.id, { kinds: ["message"], pageSize: size });
      const docs = await db.select().from(searchDocuments);
      expect(ids(docs)).toEqual(expected);
      expect(docs.every((d) => d.body === "custom")).toBe(true);
      await db.delete(searchDocuments);
    }
    for (const { id } of rows) await indexSource(context, { orgId: org.id, kind: "message", sourceId: id });
    expect(ids(await db.select().from(searchDocuments))).toEqual(expected);
  } finally {
    registerDocumentBuilder("message", original);
  }
});
