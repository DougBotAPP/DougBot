import { afterEach, describe, expect, test } from "bun:test";
import {
  AGENT_MAIL_HEADERS,
  createFakeEmailSender,
  createFakeWhatsAppGateway,
  createMemoryBlobStore,
  createPostgresSearchResolver,
  signAgentMail,
} from "@dougbot/adapters";
import { createDatabase, eq, rowsOf, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createAgent,
  createAgentMailAdapter,
  createAgentMailbox,
  createWhatsAppAccount,
  createWhatsAppToolSource,
  deleteAgent,
  handleWhatsAppEvent,
  listAgentMail,
  NEW_AGENT_DEFAULTS,
  openAgentDm,
  openDm,
  openMailProvider,
  receiveAgentMail,
  searchVisible,
  type ToolContext,
  type WhatsAppDeps,
} from "../src";
import { openRoutineRoom } from "../src/routine-room";
import { addMember, type Fixture, setup } from "./fixtures";
import { type MailFixture, mailSetup } from "./mail-fixtures";

let f: Fixture | undefined;
let mf: MailFixture | undefined;

afterEach(async () => {
  const cur = f;
  f = undefined;
  await cur?.close();
  const curMail = mf;
  mf = undefined;
  await curMail?.f.close();
});

const openFixture = async () => {
  const fx = await setup();
  f = fx;
  return fx;
};

const openMailFixture = async () => {
  const m = await mailSetup();
  mf = m;
  return m;
};

const explain = async (fx: Fixture, query: ReturnType<typeof sql>) =>
  rowsOf<{ "QUERY PLAN": string }>(await fx.db.execute(query))
    .map((r) => r["QUERY PLAN"])
    .join("\n");

const unitVec = (dim: number) => Array.from({ length: 1024 }, (_, i) => (i === dim ? 1 : 0));

describe("PG18/PGlite additive indexes and outbox fillfactor", () => {
  test("all additive indexes and outbox fillfactor = 70 are installed", async () => {
    const fx = await openFixture();
    const expected = [
      "agent_mail_messages_search_tsv_idx",
      "agent_pictures_agent_mood_running_idx",
      "live_assets_org_platform_created_cover_idx",
      "media_generations_agent_reserved_idx",
      "media_generations_org_agent_spent_idx",
      "whatsapp_messages_body_tsv_idx",
    ];
    const indexes = rowsOf<{ indexname: string }>(
      await fx.db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname = any(${`{${expected.join(",")}}`}::text[])
        order by indexname`),
    );
    expect(indexes.map((r) => r.indexname)).toEqual(expected);

    const [outboxMeta] = rowsOf<{ reloptions: string[] | null }>(
      await fx.db.execute(sql`select reloptions from pg_class where relname = 'outbox'`),
    );
    expect(outboxMeta?.reloptions).toContain("fillfactor=70");
  });

  test.skipIf(Boolean(process.env.TEST_DATABASE_URL))(
    "EXPLAIN (ANALYZE, BUFFERS) uses partial, Index-Only, and GIN plans on PGlite",
    async () => {
      const fx = await openFixture();
      const orgId = fx.org.id;
      const agentId = fx.agent.id;

      // Seed media_generations: 580 historical rows from prior months + 20 current-month succeeded + 2 reserved.
      await fx.db.execute(sql`
        insert into media_generations (id, org_id, kind, model, prompt, credits, status, agent_id, created_at)
        select gen_random_uuid(), ${orgId}::uuid, 'image', 'flux', repeat('prompt ', 40), 5,
          case when g <= 2 then 'reserved' else 'succeeded' end,
          ${agentId}::uuid,
          case when g <= 22 then now() - (g || ' minutes')::interval else now() - interval '60 days' end
        from generate_series(1, 602) g`);

      // Seed agent_pictures: 400 succeeded + 1 running mood row.
      await fx.db.execute(sql`
        insert into agent_pictures (id, org_id, agent_id, kind, mood, prompt, model, credits, status, source_photo)
        select gen_random_uuid(), ${orgId}::uuid, ${agentId}::uuid, 'mood',
          case when g = 1 then 'working' else 'idle' end,
          'animate', 'kling', 10,
          case when g = 1 then 'running' else 'succeeded' end,
          'photo-v1.webp'
        from generate_series(1, 401) g`);

      // Seed artifact + 600 live_assets (595 older than 24h, 5 in last 24h).
      const [artifact] = await fx.db
        .insert(schema.artifacts)
        .values({
          orgId,
          kind: "document",
          title: "Deck",
          createdByType: "person",
          createdById: fx.owner.id,
          updatedByType: "person",
          updatedById: fx.owner.id,
        })
        .returning();
      if (!artifact) throw new Error("missing artifact");
      await fx.db.execute(sql`
        insert into live_assets (id, org_id, artifact_id, storage_config_id, blob_key, content_type, size, sha256, source, created_at)
        select gen_random_uuid(), ${orgId}::uuid, ${artifact.id}::uuid, null,
          'blob/' || g, 'image/png', 1024, md5(g::text), 'upload',
          case when g <= 5 then now() - interval '1 hour' else now() - interval '10 days' end
        from generate_series(1, 600) g`);

      // Seed agent_mail_messages: 500 routine + 2 invoice emails.
      const [mailAccount] = await fx.db
        .insert(schema.mailAccounts)
        .values({ orgId, provider: "agentmail", via: "agentmail", address: "dev@agents.test", status: "active" })
        .returning();
      if (!mailAccount) throw new Error("missing mail account");
      await fx.db.execute(sql`
        insert into agent_mail_messages (id, org_id, account_id, delivery_id, folder, from_address, from_name, subject, sent_at, text, snippet)
        select gen_random_uuid(), ${orgId}::uuid, ${mailAccount.id}::uuid, 'del-' || g, 'inbox',
          'sender' || g || '@example.com', 'Sender ' || g,
          case when g <= 2 then 'Monthly invoice #' || g else 'Routine update ' || g end,
          now(),
          case when g <= 2 then 'Attached invoice for approval' else repeat('regular status body ', 12) end,
          'snippet'
        from generate_series(1, 502) g`);

      // Seed whatsapp_messages: 600 routine + 2 matching messages.
      const [waAcc] = await fx.db
        .insert(schema.whatsappAccounts)
        .values({
          orgId,
          label: "Sales",
          instanceId: "inst-explain",
          hookHash: "hash-explain",
          tokenCiphertext: "c",
          wrappedDataKey: "k",
          kekId: "v1",
          status: "connected",
        })
        .returning();
      if (!waAcc) throw new Error("missing wa account");
      const [waChat] = await fx.db
        .insert(schema.whatsappChats)
        .values({ orgId, accountId: waAcc.id, jid: "5511999990001@s.whatsapp.net", lastAt: new Date() })
        .returning();
      if (!waChat) throw new Error("missing wa chat");
      await fx.db.execute(sql`
        insert into whatsapp_messages (id, org_id, account_id, chat_id, wa_id, from_me, sender_jid, body, status, at)
        select gen_random_uuid(), ${orgId}::uuid, ${waAcc.id}::uuid, ${waChat.id}::uuid, 'wa-' || g, false,
          '5511999990001@s.whatsapp.net',
          case when g <= 2 then 'Segue contrato e proposta final' else 'Mensagem comum numero ' || g end,
          'received', now()
        from generate_series(1, 602) g`);

      for (const tbl of [
        "media_generations",
        "agent_pictures",
        "live_assets",
        "agent_mail_messages",
        "whatsapp_messages",
      ]) {
        await fx.db.execute(sql.raw(`vacuum analyze ${tbl}`));
      }

      const reservedPlan = await explain(
        fx,
        sql`explain (analyze, buffers)
          select id from media_generations
          where agent_id = ${agentId}::uuid and status = 'reserved' and created_at < now()`,
      );
      expect(reservedPlan).toContain("media_generations_agent_reserved_idx");

      const spentPlan = await explain(
        fx,
        sql`explain (analyze, buffers)
          select coalesce(sum(credits), 0)::int from media_generations
          where org_id = ${orgId}::uuid and agent_id = ${agentId}::uuid
            and status <> 'failed'
            and (status <> 'reserved' or created_at >= now() - interval '10 minutes')
            and created_at >= date_trunc('month', now())`,
      );
      expect(spentPlan).toContain("Index Only Scan");
      expect(spentPlan).toContain("media_generations_org_agent_spent_idx");

      const moodPlan = await explain(
        fx,
        sql`explain (analyze, buffers)
          select mood from agent_pictures
          where agent_id = ${agentId}::uuid and kind = 'mood' and status = 'running'
            and source_photo = 'photo-v1.webp' and mood = any('{working,idle}'::text[])`,
      );
      expect(moodPlan).toContain("agent_pictures_agent_mood_running_idx");

      const liveAssetsPlan = await explain(
        fx,
        sql`explain (analyze, buffers)
          select coalesce(sum(size), 0) from live_assets
          where org_id = ${orgId}::uuid and storage_config_id is null and created_at > now() - interval '24 hours'`,
      );
      expect(liveAssetsPlan).toContain("Index Only Scan");
      expect(liveAssetsPlan).toContain("live_assets_org_platform_created_cover_idx");

      const mailPlan = await explain(
        fx,
        sql`explain (analyze, buffers)
          select id from agent_mail_messages
          where account_id = ${mailAccount.id}::uuid and folder = 'inbox'
            and to_tsvector('simple', coalesce("subject", '') || ' ' || coalesce("text", '') || ' ' || translate(coalesce("from_address", ''), '@.', '  ') || ' ' || coalesce("from_name", ''))
                @@ to_tsquery('simple', 'invoice:*')`,
      );
      expect(mailPlan).toContain("agent_mail_messages_search_tsv_idx");

      const waPlan = await explain(
        fx,
        sql`explain (analyze, buffers)
          select id from whatsapp_messages
          where account_id = ${waAcc.id}::uuid
            and to_tsvector('simple', coalesce("body", '')) @@ to_tsquery('simple', 'contrato:* & proposta:*')`,
      );
      expect(waPlan).toContain("whatsapp_messages_body_tsv_idx");
    },
  );
});

describe("hybrid search PK-scoped rerank, single read transaction, and single title tsvector", () => {
  test("minTextRank runs FTS once, reranks candidate IDs by PK without org-wide HNSW scan, and improves recall beyond top-50 global vectors", async () => {
    const fx = await openFixture();
    const index = await createPostgresSearchResolver(fx.db).forOrg(fx.org.id);
    const createdAt = new Date("2026-12-01T12:00:00Z");

    // 60 unrelated org documents with identical vector to the query so an org-wide HNSW `LIMIT 50` scan would push
    // our 2 FTS candidates completely out of the top 50 global vector hits.
    const decoys = Array.from({ length: 60 }, (_, i) => ({
      orgId: fx.org.id,
      kind: "wiki" as const,
      sourceId: crypto.randomUUID(),
      channelIds: [fx.general.id],
      title: `Distrator ${i}`,
      body: `Documento irrelevante numero ${i} sobre outro assunto`,
      embedding: unitVec(0),
      embeddingModel: "test-model",
      createdAt,
    }));
    const farHitId = crypto.randomUUID();
    const nearHitId = crypto.randomUUID();
    await index.upsert([
      ...decoys,
      {
        orgId: fx.org.id,
        kind: "wiki",
        sourceId: farHitId,
        channelIds: [fx.general.id],
        title: "Guia/Orçamento",
        body: "Orçamento orçamento orçamento orçamento anual aprovado",
        embedding: unitVec(1), // orthogonal (distance = 1.0 >= 0.75)
        embeddingModel: "test-model",
        createdAt,
      },
      {
        orgId: fx.org.id,
        kind: "wiki",
        sourceId: nearHitId,
        channelIds: [fx.general.id],
        title: "Orçamento",
        body: "Orçamento anual aprovado pela diretoria",
        embedding: unitVec(0), // exact match (distance = 0.0)
        embeddingModel: "test-model",
        createdAt,
      },
    ]);

    let embedCalls = 0;
    const gateway = {
      embed: async () => {
        embedCalls++;
        return { model: "test-model", vectors: [unitVec(0)], tokens: 1 };
      },
    };
    const deps = { db: fx.db, search: fx.search, gateway };

    let hits: Awaited<ReturnType<typeof searchVisible>> = [];
    const statements = await statementsDuring(async () => {
      hits = await searchVisible(deps, {
        orgId: fx.org.id,
        text: "orçamento aprovado",
        visibleChannelIds: [fx.general.id],
        kinds: ["wiki"],
        match: "any",
        minTextRank: 0.01,
        limit: 10,
      });
    });

    expect(embedCalls).toBe(1);
    // `nearHitId` gets boosted to #1 by PK-scoped vector rerank even though 60 decoys had distance 0 globally.
    expect(hits.map((h) => h.sourceId)).toEqual([nearHitId, farHitId]);

    // FTS ran ONCE (no duplicate FTS pass #2).
    const ftsQueries = statements.filter((s) => s.includes("ts_rank_cd") && s.includes("search_documents"));
    expect(ftsQueries).toHaveLength(1);
    // Vector rerank was PK-scoped (`id = any(...)`) and did NOT run an org-wide HNSW iterative scan.
    const pkRerankQueries = statements.filter(
      (s) => s.includes("search_documents") && s.includes("<=>") && s.includes('"id" = any('),
    );
    expect(pkRerankQueries).toHaveLength(1);
    expect(statements.some((s) => s.includes("hnsw.iterative_scan"))).toBe(false);
    // Every search transaction runs read-only.
    expect(statements.some((s) => s.includes("transaction_read_only"))).toBe(true);

    // When embedding fails/returns null on >= 2 hits, no duplicate FTS query runs.
    const failingDeps = {
      db: fx.db,
      search: fx.search,
      gateway: { embed: async () => null },
    };
    let fallbackHits: Awaited<ReturnType<typeof searchVisible>> = [];
    const fallbackStmts = await statementsDuring(async () => {
      fallbackHits = await searchVisible(failingDeps, {
        orgId: fx.org.id,
        text: "orçamento aprovado",
        visibleChannelIds: [fx.general.id],
        kinds: ["wiki"],
        match: "any",
        minTextRank: 0.01,
        limit: 1,
      });
    });
    expect(fallbackHits).toHaveLength(1);
    expect(fallbackStmts.filter((s) => s.includes("ts_rank_cd"))).toHaveLength(1);
  });

  test("normal hybrid search uses a single read-only transaction (one set_config, not two)", async () => {
    const fx = await openFixture();
    const index = await createPostgresSearchResolver(fx.db).forOrg(fx.org.id);
    await index.upsert([
      {
        orgId: fx.org.id,
        kind: "wiki",
        sourceId: crypto.randomUUID(),
        channelIds: [fx.general.id],
        title: "Deploy runbook",
        body: "Always run migrations before restarting workers",
        embedding: unitVec(2),
        embeddingModel: "test-model",
        createdAt: new Date(),
      },
    ]);

    const statements = await statementsDuring(async () => {
      const hits = await index.query({
        text: "migrations workers",
        embedding: unitVec(2),
        embeddingModel: "test-model",
        visibleChannelIds: [fx.general.id],
      });
      expect(hits).toHaveLength(1);
    });

    const configCalls = statements.filter((s) => s.includes("set_config('statement_timeout'"));
    expect(configCalls).toHaveLength(1);
    expect(configCalls[0]).toContain("transaction_read_only");
  });

  test.skipIf(Boolean(process.env.TEST_DATABASE_URL))(
    "match: any computes title to_tsvector and ts_rank_cd only once per matched row",
    async () => {
      const fx = await openFixture();
      const index = await createPostgresSearchResolver(fx.db).forOrg(fx.org.id);
      await index.upsert([
        {
          orgId: fx.org.id,
          kind: "wiki",
          sourceId: crypto.randomUUID(),
          channelIds: [fx.general.id],
          title: "Pasta/Orçamento",
          body: "Orçamento anual aprovado pela diretoria",
          createdAt: new Date(),
        },
      ]);

      const plan = await explain(
        fx,
        sql`explain (verbose)
          select "search_documents"."id", "search_documents"."kind", "search_documents"."source_id",
            "search_documents"."channel_ids", "search_documents"."title", "search_documents"."body",
            "search_documents"."source_created_at"
          from "search_documents"
          cross join lateral (
            select ts_rank_cd("search_documents"."tsv", to_tsquery('simple', 'orçamento | aprovado'), 2|32) as _density,
              ("search_documents"."title" <> '' and to_tsvector('simple', replace("search_documents"."title", '/', ' ')) @@ to_tsquery('simple', 'orçamento | aprovado')) as _in_title
            offset 0
          ) _r
          where "search_documents"."org_id" = ${fx.org.id}::uuid
            and "search_documents"."tsv" @@ to_tsquery('simple', 'orçamento | aprovado')
            and (_r._density >= 0.01 and (_r._in_title or (("search_documents"."tsv" @@ to_tsquery('simple', 'orçamento'))::int + ("search_documents"."tsv" @@ to_tsquery('simple', 'aprovado'))::int) >= 2))
          order by (_r._density * (1 + _r._in_title::int)) desc, "search_documents"."source_created_at" desc
          limit 50`,
      );
      expect((plan.match(/to_tsvector/g) ?? []).length).toBe(1);
      expect((plan.match(/ts_rank_cd/g) ?? []).length).toBe(1);
    },
  );
});

describe("postgres.js pool timeouts and session safeguards", () => {
  test("createDatabase configures idle_timeout, connect_timeout, idle_in_transaction_session_timeout, and listenClient hygiene", async () => {
    const plain = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x", poolMax: 8 });
    const override = createDatabase({
      url: "postgres://u:p@127.0.0.1:1/x?jit=on&idle_in_transaction_session_timeout=0",
      poolMax: 2,
    });
    const listener = plain.listenClient?.();
    try {
      expect(plain.client?.options.idle_timeout).toBe(20);
      expect(plain.client?.options.connect_timeout).toBe(10);
      expect(plain.client?.options.connection).toMatchObject({
        jit: "off",
        idle_in_transaction_session_timeout: 30_000,
      });
      expect(override.client?.options.connection).toMatchObject({
        jit: "on",
        idle_in_transaction_session_timeout: "0",
      });
      expect(listener?.options.connect_timeout).toBe(10);
      expect(listener?.options.keep_alive).toBe(30);
      expect(listener?.options.fetch_types).toBe(false);
      expect(listener?.options.max_lifetime).toBeNull();
    } finally {
      await listener?.end({ timeout: 1 });
      await plain.close();
      await override.close();
    }
  });
});

describe("FTS with exact substring fallback on agent_mail_messages and whatsapp_messages", () => {
  test("agent-mailbox search and listAgentMail handle FTS words, domain tokens, and short/punctuation fallbacks", async () => {
    const m = await openMailFixture();
    const secret = "s".repeat(40);
    const domain = "agents.example.com";
    m.mail.agentMail = createAgentMailAdapter({
      db: m.f.db,
      blobs: createMemoryBlobStore(),
      email: createFakeEmailSender(),
      domain,
      secret,
    });
    const deps = { ...m.deps, routines: { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail } };
    const view = await createAgentMailbox(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, { local: "ops" });
    const address = view.mailbox?.address ?? "";
    const accountId = view.mailbox?.accountId ?? "";

    const deliverMail = async (from: string, subject: string, bodyText: string) => {
      const id = crypto.randomUUID();
      const raw = new TextEncoder().encode(
        [
          `From: ${from}`,
          `To: ${address}`,
          `Subject: ${subject}`,
          `Message-ID: <${id}@acme.com>`,
          "Date: Thu, 03 Dec 2026 10:00:00 +0000",
          "",
          bodyText,
        ].join("\r\n"),
      );
      const ts = String(Math.floor(Date.now() / 1000));
      const headers = new Headers({
        [AGENT_MAIL_HEADERS.timestamp]: ts,
        [AGENT_MAIL_HEADERS.delivery]: id,
        [AGENT_MAIL_HEADERS.to]: address,
        [AGENT_MAIL_HEADERS.from]: from,
        [AGENT_MAIL_HEADERS.signature]: signAgentMail(secret, ts, id, address, raw),
      });
      await receiveAgentMail({ db: m.f.db, mail: m.mail }, headers, raw);
    };

    await deliverMail('"Ana Silva" <ana@northwind.com>', "Monthly invoice", "Please review NF-8491 before Friday.");
    await deliverMail('"Bruno" <bruno@globex.com>', "Quote, again", "Ok! Tudo certo por ai?");

    const box = await openMailProvider(m.deps, m.f.org.id, accountId);

    // FTS word path (subject/text only, must NOT falsely match sender name "Ana" when searching text).
    expect((await box.search({ text: "invoice" })).map((item) => item.subject)).toEqual(["Monthly invoice"]);
    expect(await box.search({ text: "ana" })).toEqual([]);
    // Exact substring fallback for hyphenated / punctuated / short tokens (including mid-word `"oi"` in `"invoice"`).
    expect((await box.search({ text: "NF-8491" })).map((item) => item.subject)).toEqual(["Monthly invoice"]);
    expect((await box.search({ subject: "Quote, again" })).map((item) => item.subject)).toEqual(["Quote, again"]);
    expect((await box.search({ text: "ok" })).map((item) => item.subject)).toEqual(["Quote, again"]);
    expect((await box.search({ text: "oi" })).map((item) => item.subject)).toEqual(["Monthly invoice"]);

    // listAgentMail searches subject, text, fromAddress (including domain via translate), and fromName.
    const list = (q: string) => listAgentMail(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, { q });
    expect((await list("northwind")).map((item) => item.subject)).toEqual(["Monthly invoice"]);
    expect((await list("ana@northwind.com")).map((item) => item.subject)).toEqual(["Monthly invoice"]);
    expect((await list("invoice")).map((item) => item.subject)).toEqual(["Monthly invoice"]);
    expect((await list("ok")).map((item) => item.subject)).toEqual(["Quote, again"]);
  });

  test("whatsapp_search uses FTS for normal words and falls back to exact ILIKE for short/punctuated tokens", async () => {
    const fx = await openFixture();
    const gateway = createFakeWhatsAppGateway();
    const deps: WhatsAppDeps = {
      db: fx.db,
      gateway,
      keyWrappers: [fx.keyWrapper],
      pubsub: fx.pubsub,
      hookBase: "http://dougbot:3000",
    };
    const account = await createWhatsAppAccount(deps, fx.owner.id, fx.org.id, { label: "Suporte" });
    await fx.db
      .update(schema.whatsappAccounts)
      .set({ agentId: fx.agent.id })
      .where(eq(schema.whatsappAccounts.id, account.id));
    const connect = gateway.last("connect");
    const secret = connect?.webhookUrl.split("/").at(-1) as string;
    const post = (payload: unknown) => handleWhatsAppEvent(deps, secret, payload);
    await post({
      event: "Connected",
      instanceId: "instance-1",
      data: { status: "open", jid: "5511911112222:1@s.whatsapp.net", pushName: "Suporte" },
    });
    const sendMsg = (id: string, body: string) =>
      post({
        event: "Message",
        instanceId: "instance-1",
        data: {
          Info: {
            Chat: "5511999990000@s.whatsapp.net",
            Sender: "5511999990000@s.whatsapp.net",
            IsFromMe: false,
            ID: id,
            PushName: "Carla",
            Timestamp: "2026-12-01T12:00:00Z",
          },
          Message: { conversation: body },
        },
      });
    await sendMsg("W1", "Segue contrato e proposta revisada para NF-9021");
    await sendMsg("W2", "Oi! Pode confirmar 100%?");

    const ctx: ToolContext = {
      db: fx.db,
      orgId: fx.org.id,
      agentId: fx.agent.id,
      runId: Bun.randomUUIDv7(),
      channelId: fx.general.id,
      threadRootId: "",
      triggerMessageId: "",
    };
    const tools = await createWhatsAppToolSource(deps).tools(ctx);
    const search = tools.find((t) => t.name === "whatsapp_search");
    if (!search) throw new Error("missing whatsapp_search");

    const ftsHit = await search.execute({ query: "contrato proposta" }, ctx);
    expect(ftsHit.content).toContain("NF-9021");
    const punctHit = await search.execute({ query: "NF-9021" }, ctx);
    expect(punctHit.content).toContain("contrato");
    const shortHit = await search.execute({ query: "oi" }, ctx);
    expect(shortHit.content).toContain("100%");
    const pctHit = await search.execute({ query: "100%" }, ctx);
    expect(pctHit.content).toContain("confirmar");
  });
});

describe("agent deletion DM archiving via indexed channel_members lookup", () => {
  test("archives all agent DMs (person DM, agent DM, routine room) without unindexed dm_key LIKE scan", async () => {
    const fx = await openFixture();
    const otherAgent = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      { name: "Theo", handle: "theo" },
      NEW_AGENT_DEFAULTS,
    );
    const member = await addMember(fx.db, fx.org.id, "member", "clara");
    const personAgentDm = await openDm(fx.db, fx.owner.id, fx.org.id, { agentId: fx.agent.id });
    const agentAgentDm = await openAgentDm(fx.db, fx.org.id, fx.agent.id, otherAgent.id);
    const routineRoom = await openRoutineRoom(fx.db, fx.org.id, fx.agent.id, crypto.randomUUID());
    const otherAgentDm = await openDm(fx.db, fx.owner.id, fx.org.id, { agentId: otherAgent.id });
    const peopleDm = await openDm(fx.db, fx.owner.id, fx.org.id, { userId: member.id });

    const statements = await statementsDuring(async () => {
      await deleteAgent({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.agent.id);
    });

    // No leading-wildcard `dm_key like` scan on `channels`.
    expect(statements.some((s) => /"dm_key"\s+like/i.test(s))).toBe(false);

    const archived = async (id: string) =>
      (
        await fx.db
          .select({ archivedAt: schema.channels.archivedAt })
          .from(schema.channels)
          .where(eq(schema.channels.id, id))
      )[0]?.archivedAt;

    expect(await archived(personAgentDm.id)).toBeInstanceOf(Date);
    expect(await archived(agentAgentDm.id)).toBeInstanceOf(Date);
    expect(await archived(routineRoom.id)).toBeInstanceOf(Date);
    expect(await archived(otherAgentDm.id)).toBeNull();
    expect(await archived(peopleDm.id)).toBeNull();
  });
});
