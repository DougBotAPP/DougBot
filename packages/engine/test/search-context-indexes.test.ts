import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createPostgresSearchResolver } from "@dougbot/adapters";
import { rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { createFakeEmbeddings } from "@dougbot/providers/testing";
import { insertContextItem, reindexOrg, retrieveForRun, type SearchDeps } from "../src";
import { type Fixture, setup } from "./fixtures";

setDefaultTimeout(30_000);

let closeFn: (() => Promise<void>) | undefined;
afterEach(async () => {
  const fn = closeFn;
  closeFn = undefined;
  await fn?.();
});

describe("context_items partial ASC indexes for retrieveForRun", () => {
  test("all 5 retrieveForRun queries use their partial indexes with 0 Seq Scans on custom and cached prepared plans", async () => {
    const { db, pglite, close } = await createTestDatabase();
    closeFn = close;
    if (!pglite) throw new Error("needs PGlite");

    const [org1] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    const [org2] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
    if (!org1 || !org2) throw new Error("no orgs");
    const [general] = await db.insert(schema.channels).values({ orgId: org1.id, name: "general" }).returning();
    const [agent1] = await db
      .insert(schema.agents)
      .values({ orgId: org1.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    const [agent2] = await db
      .insert(schema.agents)
      .values({ orgId: org1.id, name: "Ops", handle: "ops", model: "claude-sonnet-5-5" })
      .returning();
    const [agentOther] = await db
      .insert(schema.agents)
      .values({ orgId: org2.id, name: "Other", handle: "other", model: "claude-sonnet-5-5" })
      .returning();
    if (!general || !agent1 || !agent2 || !agentOther) throw new Error("no fixtures");
    await db.insert(schema.channelMembers).values({ orgId: org1.id, channelId: general.id, agentId: agent1.id });

    // Seed 6,000 realistic rows across 2 orgs + 2 agents.
    await db.execute(sql`
      insert into context_items (
        id, org_id, kind, scope_type, scope_id, agent_id, subject_key, title, content,
        channel_ids, trust, verified, relevance, use_count, pinned, disputed, status, superseded_by,
        created_by_kind, updated_at, created_at
      )
      select
        gen_random_uuid(),
        case when g <= 3600 then ${org1.id}::uuid else ${org2.id}::uuid end,
        (array['fact','lesson','note','decision','preference','thread_summary','rule'])[1 + (g % 7)]::context_kind,
        case when g % 10 = 0 then 'org' else 'agent' end,
        null,
        case
          when g > 3600 then ${agentOther.id}::uuid
          when g % 20 = 0 then null
          when g % 2 = 0 then ${agent1.id}::uuid
          else ${agent2.id}::uuid
        end,
        case
          when g % 1000 = 0 then 'whoholds stripe billing'
          when g % 37 = 0 then 'howto deploy'
          else 'topic ' || g::text
        end,
        'Title ' || g::text,
        'Content body for memory item ' || g::text,
        array[${general.id}::uuid],
        case when g % 15 = 0 then 'low'::context_trust else 'high'::context_trust end,
        true,
        (g % 100) / 100.0,
        (g % 500),
        (g % 400 = 0),
        (g % 50 = 0),
        case when g % 5 = 0 then 'archived'::context_status else 'active'::context_status end,
        case when g % 11 = 0 then gen_random_uuid() else null end,
        case when g % 25 = 0 then 'person' else 'agent' end,
        now() - (g || ' minutes')::interval,
        now() - (g || ' minutes')::interval
      from generate_series(1, 6000) g
    `);

    // Add one explicit marker of each category so end-to-end retrieveForRun returns them.
    const pinnedItem = await insertContextItem(db, {
      orgId: org1.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: agent1.id,
      agentId: agent1.id,
      channelIds: [general.id],
      title: "Pinned CI check",
      content: "Always run boundaries check before merging",
      pinned: true,
      createdByKind: "person",
    });
    const holderItem = await insertContextItem(db, {
      orgId: org1.id,
      kind: "fact",
      scopeType: "org",
      scopeId: org1.id,
      agentId: null,
      channelIds: [general.id],
      subject: "whoholds aws prod",
      title: "AWS prod access",
      content: "Ana holds AWS production credentials",
      createdByKind: "agent",
    });
    const saidItem = await insertContextItem(db, {
      orgId: org1.id,
      kind: "preference",
      scopeType: "agent",
      scopeId: agent1.id,
      agentId: agent1.id,
      channelIds: [general.id],
      title: "Concise replies",
      content: "Keep status updates short and direct",
      createdByKind: "person",
      trust: "high",
    });
    await db.execute(sql`ANALYZE context_items`);

    const tabPrefix = `${general.id}:tab:`;
    const ownTab = `${tabPrefix}first`;
    const baseCond = `
      org_id = $1 and status = $2 and superseded_by is null
      and channel_ids <@ $3 and (agent_id is null or agent_id = $4)
      and kind <> 'rule' and strategy is null
      and not ((agent_id is null and created_by_kind = 'person' and kind in ('rule', 'preference', 'fact', 'decision')) and kind in ('rule', 'preference') and channel_ids = '{}')
      and scope_type <> 'person'
      and (scope_id is null or not starts_with(scope_id, $5) or scope_id = $6)
    `;

    const checks: { name: string; expectedIndex: string; query: string; params: unknown[]; execArgs: string }[] = [
      {
        name: "pinned",
        expectedIndex: "context_items_org_pinned_updated_idx",
        query: `select * from context_items where (${baseCond}) and pinned = $7 order by updated_at desc limit $8`,
        params: [org1.id, "active", [general.id], agent1.id, tabPrefix, ownTab, true, 20],
        execArgs: `'${org1.id}', 'active', ARRAY['${general.id}']::uuid[], '${agent1.id}', '${tabPrefix}', '${ownTab}', true, 20`,
      },
      {
        name: "holders",
        expectedIndex: "context_items_org_holders_updated_idx",
        query: `select * from context_items where (${baseCond}) and (kind = 'fact' and agent_id is null and $7 = any(string_to_array(subject_key, ' '))) order by updated_at desc limit $8`,
        params: [org1.id, "active", [general.id], agent1.id, tabPrefix, ownTab, "whoholds", 16],
        execArgs: `'${org1.id}', 'active', ARRAY['${general.id}']::uuid[], '${agent1.id}', '${tabPrefix}', '${ownTab}', 'whoholds', 16`,
      },
      {
        name: "said",
        expectedIndex: "context_items_org_agent_said_updated_idx",
        query: `select * from context_items where (${baseCond}) and agent_id = $7 and kind = $8 and created_by_kind = $9 and trust = $10 order by updated_at desc limit $11`,
        params: [
          org1.id,
          "active",
          [general.id],
          agent1.id,
          tabPrefix,
          ownTab,
          agent1.id,
          "preference",
          "person",
          "high",
          12,
        ],
        execArgs: `'${org1.id}', 'active', ARRAY['${general.id}']::uuid[], '${agent1.id}', '${tabPrefix}', '${ownTab}', '${agent1.id}', 'preference', 'person', 'high', 12`,
      },
      {
        name: "often",
        expectedIndex: "context_items_org_agent_often_idx",
        query: `select * from context_items where (${baseCond}) and agent_id = $7 and not (kind = 'note' and $8 = any(string_to_array(subject_key, ' '))) order by use_count desc, 0.7 * relevance + 0.3 * exp(-extract(epoch from now() - updated_at) / 2592000.0) desc limit $9`,
        params: [org1.id, "active", [general.id], agent1.id, tabPrefix, ownTab, agent1.id, "howto", 36],
        execArgs: `'${org1.id}', 'active', ARRAY['${general.id}']::uuid[], '${agent1.id}', '${tabPrefix}', '${ownTab}', '${agent1.id}', 'howto', 36`,
      },
      {
        name: "recent",
        expectedIndex: "context_items_org_recent_updated_idx",
        query: `select * from context_items where ((${baseCond}) and kind <> 'thread_summary') and disputed = $7 and trust = $8 and not (kind = 'fact' and agent_id is null and $9 = any(string_to_array(subject_key, ' '))) order by updated_at desc limit $10`,
        params: [org1.id, "active", [general.id], agent1.id, tabPrefix, ownTab, false, "high", "whoholds", 96],
        execArgs: `'${org1.id}', 'active', ARRAY['${general.id}']::uuid[], '${agent1.id}', '${tabPrefix}', '${ownTab}', false, 'high', 'whoholds', 96`,
      },
    ];

    // Verify both default rpc=4 (external Postgres) and rpc=1.1 (PGlite), plus prepared-statement caching after 8 runs.
    for (const rpc of ["4", "1.1"]) {
      await pglite.query(`SET random_page_cost = ${rpc}`);
      for (const c of checks) {
        const res = await pglite.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS) ${c.query}`, c.params);
        const plan = res.rows.map((r) => r["QUERY PLAN"]).join("\n");
        expect(plan).toContain(c.expectedIndex);
        expect(plan).not.toContain("Seq Scan on context_items");
        if (c.name === "often") expect(plan).toContain("Incremental Sort");
      }
    }

    // Prepared statements stay on their partial indexes past PG's 5-call generic-plan threshold.
    for (const c of checks) {
      const stmt = `check_${c.name}`;
      await pglite.query(`PREPARE ${stmt} AS ${c.query}`);
      for (let i = 0; i < 8; i++) await pglite.query(`EXECUTE ${stmt}(${c.execArgs})`);
      const res = await pglite.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmt}(${c.execArgs})`,
      );
      const plan = res.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(plan).toContain(c.expectedIndex);
      expect(plan).not.toContain("Seq Scan on context_items");
    }

    // End-to-end retrieveForRun returns the pinned, holder, and said items cleanly.
    const retrieved = await retrieveForRun(
      {
        db,
        search: createPostgresSearchResolver(db),
        gateway: { embed: async () => null } as unknown as Fixture["context"]["gateway"],
        summaryModel: "claude-haiku-4-5",
      },
      {
        orgId: org1.id,
        agentId: agent1.id,
        channelId: general.id,
        text: "boundaries check aws prod",
      },
    );
    expect(retrieved.itemIds).toContain(pinnedItem.id);
    expect(retrieved.itemIds).toContain(holderItem.id);
    expect(retrieved.itemIds).toContain(saidItem.id);
  });
});

describe("reindexOrg batches extra-kind documents", () => {
  test("embeds and upserts wiki pages in pageSize batches instead of one call per document", async () => {
    const f: Fixture = await setup();
    closeFn = () => f.close();
    const { db, org, owner } = f;

    // Seed 7 wiki pages (extra kind registered in wiki.ts).
    const pageIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      const [page] = await db
        .insert(schema.wikiPages)
        .values({
          orgId: org.id,
          slug: `handbook-page-${i}`,
          title: `Handbook ${i}`,
          body: `Operational playbook section ${i} for deployments.`,
          createdByType: "person",
          createdById: owner.id,
          updatedByType: "person",
          updatedById: owner.id,
        })
        .returning();
      if (!page) throw new Error("no wiki page");
      pageIds.push(page.id);
    }

    const fake = createFakeEmbeddings();
    const embedBatchSizes: number[] = [];
    const deps: SearchDeps = {
      db,
      search: f.search,
      gateway: {
        async embed(call) {
          embedBatchSizes.push(call.texts.length);
          return fake.embed(call.texts, { apiKey: "", inputType: call.inputType });
        },
      },
    };

    // With pageSize=3, 7 wiki docs should trigger 3 batched embed calls ([3, 3, 1]), never 7 single-doc calls.
    const indexed = await reindexOrg(deps, org.id, { kinds: ["wiki"], pageSize: 3 });
    expect(indexed).toBe(7);
    expect(embedBatchSizes).toEqual([3, 3, 1]);

    // With default pageSize (200), all 7 wiki docs embed in 1 batch call.
    embedBatchSizes.length = 0;
    expect(await reindexOrg(deps, org.id, { kinds: ["wiki"] })).toBe(7);
    expect(embedBatchSizes).toEqual([7]);

    const stored = rowsOf<{ n: number }>(
      await db.execute(
        sql`select count(*)::int as n from search_documents where org_id = ${org.id}::uuid and kind = 'wiki'`,
      ),
    )[0]?.n;
    expect(stored).toBe(7);
  });
});
