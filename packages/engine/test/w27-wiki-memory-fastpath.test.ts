import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  caches,
  createAgent,
  createWikiPage,
  drainOutbox,
  enableCaches,
  indexSource,
  insertContextItem,
  insertMessage,
  openAgentDm,
  retrieveForRun,
  retrieveWikiForRun,
  searchWikiForRun,
  setWikiPageAgentContext,
  setWikiPageAudience,
  setWikiPagesAgents,
  speakersOf,
  type WikiActor,
} from "../src";
import { addMember, adminRoleId, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

interface SqlSpy {
  queries: string[];
  rttMs: number;
  reset(): void;
  restore(): void;
}

/** Wraps PGlite's client query method to count executed SQL and optionally simulate concurrent network RTT. */
function attachSqlSpy(db: unknown): SqlSpy {
  const client = (db as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
  const orig = client.query.bind(client);
  const spy: SqlSpy = {
    queries: [],
    rttMs: 0,
    reset() {
      spy.queries.length = 0;
    },
    restore() {
      client.query = orig;
    },
  };
  client.query = async (...args: unknown[]) => {
    spy.queries.push(String(args[0] ?? ""));
    if (spy.rttMs > 0) await Bun.sleep(spy.rttMs);
    return orig(...args);
  };
  return spy;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

const personActor = (userId: string): WikiActor => ({ type: "person", userId });
const wikiDeps = () => ({ db: f.db, pubsub: f.pubsub, search: f.context });
const visibilityQueries = (queries: string[]) =>
  queries.filter(
    (q) =>
      q.includes("channel_members") || q.includes("organization_members") || q.includes("organization_member_roles"),
  );
const tableQueries = (queries: string[], table: string) => queries.filter((q) => q.includes(`from "${table}"`));

const said = (by: string, ref: string = crypto.randomUUID()) => ({
  createdByKind: "person" as const,
  createdById: by,
  evidence: [{ type: "human" as const, ref, at: new Date().toISOString() }],
});

describe("retrieveWikiForRun fast path and visibility parity", () => {
  test("unrestricted pages skip visibility subqueries and reader() while preserving ordering and excerpts", async () => {
    f = await setup();
    const deps = wikiDeps();
    const owner = personActor(f.owner.id);
    const linked = await createWikiPage(deps, owner, f.org.id, {
      title: "Guia de Deploy",
      body: `Primeira linha do guia de deploy. ${"Detalhes de blue-green e rollback automatico. ".repeat(50)}`,
    });
    const always = await createWikiPage(deps, owner, f.org.id, {
      title: "Manual Geral",
      body: "Diretrizes gerais de atendimento ao cliente e SLA de 2 horas.",
    });
    await setWikiPageAgentContext(deps, f.owner.id, f.org.id, always.id, true);
    const hit = await createWikiPage(deps, owner, f.org.id, {
      title: "Politica de Reembolso",
      body: `${"Regras gerais de reembolso e cancelamento para clientes corporativos. ".repeat(24)}O estorno da assinatura anual tem prazo financeiro de 7 dias uteis via departamento contabil.`,
    });
    await drainOutbox(f.db, f.handlers);

    enableCaches(true);
    const spy = attachSqlSpy(f.db);
    try {
      // Warm contextPresence cache.
      await retrieveWikiForRun(deps, {
        orgId: f.org.id,
        text: "veja [[Guia de Deploy]] sobre reembolso assinatura anual prazo financeiro",
        reader: async () => ({
          type: "agent",
          agentId: f.agent.id,
          requestedByUserId: f.owner.id,
          channelId: f.general.id,
        }),
      });

      spy.reset();
      let readerCalls = 0;
      const res = await retrieveWikiForRun(deps, {
        orgId: f.org.id,
        text: "veja [[Guia de Deploy]] sobre reembolso assinatura anual prazo financeiro",
        reader: async () => {
          readerCalls++;
          return { type: "agent", agentId: f.agent.id, requestedByUserId: f.owner.id, channelId: f.general.id };
        },
      });

      expect(res.held).toBe(false);
      // Curated pages come first ([[link]], then always-in-context), then automatic search hit.
      expect(res.pageIds).toEqual([linked.id, always.id, hit.id]);
      expect(res.text).toContain("[… continues: read it with read_wiki_page]");
      expect(res.text).toContain("prazo financeiro de 7 dias uteis");
      expect(res.text).toContain("[Excerpt. Full page with read_wiki_page]");
      // Zero visibility subquery SQL and zero reader() invocations for unrestricted pages.
      expect(readerCalls).toBe(0);
      expect(visibilityQueries(spy.queries)).toHaveLength(0);
      expect(tableQueries(spy.queries, "wiki_pages").length).toBeLessThanOrEqual(2);

      // No-hit message with always-in-context overlaps always row load with searchVisible: 1 wiki_pages SQL, 0 reader calls.
      spy.reset();
      const chatOnly = await retrieveWikiForRun(deps, {
        orgId: f.org.id,
        text: "bom dia pessoal",
        reader: async () => {
          readerCalls++;
          return { type: "agent", agentId: f.agent.id, requestedByUserId: f.owner.id, channelId: f.general.id };
        },
      });
      expect(chatOnly.held).toBe(false);
      expect(chatOnly.pageIds).toEqual([always.id]);
      expect(readerCalls).toBe(0);
      expect(visibilityQueries(spy.queries)).toHaveLength(0);
      expect(tableQueries(spy.queries, "wiki_pages")).toHaveLength(1);

      // searchWikiForRun also skips visibleIds when all search hits are unrestricted.
      spy.reset();
      const searched = await searchWikiForRun(
        deps,
        { type: "agent", agentId: f.agent.id, requestedByUserId: f.owner.id, channelId: f.general.id },
        f.org.id,
        "reembolso assinatura anual",
      );
      expect(searched.held).toBe(false);
      expect(searched.pages.map((p) => p.id)).toContain(hit.id);
      expect(visibilityQueries(spy.queries).length).toBeLessThanOrEqual(1);
    } finally {
      spy.restore();
    }
  });

  test("restricted and agent-limited pages strictly enforce visibility for authorized and unauthorized actors", async () => {
    f = await setup();
    const deps = wikiDeps();
    const owner = personActor(f.owner.id);
    const ana = await addMember(f.db, f.org.id, "admin", "ana");
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const admin = await adminRoleId(f.db, f.org.id);
    const otherAgent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Infra", handle: "infra", role: "Infra", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );

    const openPage = await createWikiPage(deps, owner, f.org.id, {
      title: "Onboarding",
      body: "Guia aberto para todo o time.",
    });
    const restrictedPage = await createWikiPage(deps, owner, f.org.id, {
      title: "Margens",
      body: "Margem minima confidencial de 40% nos contratos.",
    });
    await setWikiPageAudience(deps, ana.id, f.org.id, "margens", { roleIds: [admin], userIds: [] });

    const agentOnlyPage = await createWikiPage(deps, owner, f.org.id, {
      title: "Runbook Secreto",
      body: "Procedimento restrito ao agente principal.",
    });
    await setWikiPagesAgents(deps, f.owner.id, f.org.id, [agentOnlyPage.id], [f.agent.id]);
    await drainOutbox(f.db, f.handlers);

    // 1. Mixed open + restricted in public channel for admin Ana: open returned, restricted held (not leaked).
    const pubAdmin = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "veja [[Onboarding]] e [[Margens]]",
      reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: ana.id, channelId: f.general.id }),
    });
    expect(pubAdmin.pageIds).toEqual([openPage.id]);
    expect(pubAdmin.text).not.toContain("40%");
    expect(pubAdmin.held).toBe(true);

    // 2. Restricted only in channel topic (not named by message): excluded and held=false.
    const topicOnly = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "oi",
      channelText: "[[Margens]]",
      reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: ana.id, channelId: f.general.id }),
    });
    expect(topicOnly.pageIds).toEqual([]);
    expect(topicOnly.held).toBe(false);

    // 3. Unauthorized member Bia or null requester: restricted excluded and held=false.
    for (const requester of [bia.id, null]) {
      const denied = await retrieveWikiForRun(deps, {
        orgId: f.org.id,
        text: "veja [[Margens]]",
        reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: requester, channelId: null }),
      });
      expect(denied.pageIds).toEqual([]);
      expect(denied.text).not.toContain("40%");
      expect(denied.held).toBe(false);
    }

    // 4. Private channel with only Ana: restricted page IS visible, held=false.
    await f.db.update(schema.channels).set({ visibility: "private" }).where(eq(schema.channels.id, f.general.id));
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: ana.id });
    const privAdmin = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "veja [[Margens]]",
      reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: ana.id, channelId: f.general.id }),
    });
    expect(privAdmin.pageIds).toEqual([restrictedPage.id]);
    expect(privAdmin.text).toContain("40%");
    expect(privAdmin.held).toBe(false);

    // 5. Agent-limited page: allowed agent sees it; disallowed agent does not.
    const okAgent = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "abra [[Runbook Secreto]]",
      reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: ana.id, channelId: f.general.id }),
    });
    expect(okAgent.pageIds).toEqual([agentOnlyPage.id]);
    expect(okAgent.held).toBe(false);

    const deniedAgent = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "abra [[Runbook Secreto]]",
      reader: async () => ({
        type: "agent",
        agentId: otherAgent.id,
        requestedByUserId: ana.id,
        channelId: f.general.id,
      }),
    });
    expect(deniedAgent.pageIds).toEqual([]);
    expect(deniedAgent.held).toBe(false);

    // 6. Disallowed agent joins the channel: main agent can no longer inject agent-limited page there (held=true).
    await f.db
      .insert(schema.channelMembers)
      .values({ orgId: f.org.id, channelId: f.general.id, agentId: otherAgent.id });
    const blockedByPeer = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "abra [[Runbook Secreto]]",
      reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: ana.id, channelId: f.general.id }),
    });
    expect(blockedByPeer.pageIds).toEqual([]);
    expect(blockedByPeer.held).toBe(true);

    // 7. With requestedByUserId=null and disallowed agent in channel: excluded and held=false.
    const noRequester = await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "abra [[Runbook Secreto]]",
      reader: async () => ({ type: "agent", agentId: f.agent.id, requestedByUserId: null, channelId: f.general.id }),
    });
    expect(noRequester.pageIds).toEqual([]);
    expect(noRequester.held).toBe(false);
  });

  test("simulated DB RTT benchmark confirms parallel open wiki fast path", async () => {
    f = await setup();
    const deps = wikiDeps();
    const owner = personActor(f.owner.id);
    await createWikiPage(deps, owner, f.org.id, {
      title: "Guia de Deploy",
      body: "Procedimento padrao de deploy em producao com blue-green e rollback.",
    });
    const always = await createWikiPage(deps, owner, f.org.id, {
      title: "Manual Geral",
      body: "SLA de resposta e diretrizes operacionais.",
    });
    await setWikiPageAgentContext(deps, f.owner.id, f.org.id, always.id, true);
    await drainOutbox(f.db, f.handlers);

    enableCaches(true);
    await retrieveWikiForRun(deps, {
      orgId: f.org.id,
      text: "veja [[Guia de Deploy]]",
      reader: async () => ({
        type: "agent",
        agentId: f.agent.id,
        requestedByUserId: f.owner.id,
        channelId: f.general.id,
      }),
    });

    const spy = attachSqlSpy(f.db);
    spy.rttMs = 10;
    try {
      const samples: number[] = [];
      for (let i = 0; i < 5; i++) {
        spy.reset();
        const t0 = performance.now();
        const res = await retrieveWikiForRun(deps, {
          orgId: f.org.id,
          text: "veja [[Guia de Deploy]]",
          reader: async () => {
            await Bun.sleep(10);
            return { type: "agent", agentId: f.agent.id, requestedByUserId: f.owner.id, channelId: f.general.id };
          },
        });
        samples.push(performance.now() - t0);
        expect(res.pageIds).toHaveLength(2);
        expect(visibilityQueries(spy.queries)).toHaveLength(0);
      }
      // 2 RTT hops (~20ms) instead of 5 serial hops (~50-60ms).
      expect(median(samples)).toBeLessThan(40);
    } finally {
      spy.restore();
    }
  });
});

describe("speakersOf caching and retrieveForRun post-search fast path", () => {
  test("speakersOf uses caches.userNames on warm hits, hydrates only misses, and respects cache-off / rollback", async () => {
    f = await setup();
    const ana = await addMember(f.db, f.org.id, "admin", "ana");
    const bia = await addMember(f.db, f.org.id, "member", "bia");

    const itemAna = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "preference",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content: "Responda de forma objetiva.",
      channelIds: [f.general.id],
      trust: "high",
      ...said(ana.id),
    });
    const itemBia = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "preference",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      content: "Use listas curtas nos relatorios.",
      channelIds: [f.general.id],
      trust: "high",
      ...said(bia.id),
    });

    const spy = attachSqlSpy(f.db);
    try {
      // With caches disabled, every call reads Postgres directly and leaves caches.userNames empty.
      enableCaches(false);
      spy.reset();
      const uncached = await speakersOf(f.db, [itemAna]);
      expect(uncached.get(itemAna.id)).toBe("ana");
      expect(tableQueries(spy.queries, "users")).toHaveLength(1);
      expect(caches.userNames.get(ana.id)).toBeUndefined();

      // With caches enabled: cold miss runs 1 query and hydrates caches.userNames.
      enableCaches(true);
      spy.reset();
      const cold = await speakersOf(f.db, [itemAna]);
      expect(cold.get(itemAna.id)).toBe("ana");
      expect(tableQueries(spy.queries, "users")).toHaveLength(1);
      expect(caches.userNames.get(ana.id)).toBe("ana");

      // Warm hit: 0 users SQL queries!
      spy.reset();
      const warm = await speakersOf(f.db, [itemAna]);
      expect(warm.get(itemAna.id)).toBe("ana");
      expect(tableQueries(spy.queries, "users")).toHaveLength(0);

      // Partial hit (ana cached, bia missed): 1 query for miss only, both returned, bia now cached.
      spy.reset();
      const partial = await speakersOf(f.db, [itemAna, itemBia]);
      expect(partial.get(itemAna.id)).toBe("ana");
      expect(partial.get(itemBia.id)).toBe("bia");
      expect(tableQueries(spy.queries, "users")).toHaveLength(1);
      expect(caches.userNames.get(bia.id)).toBe("bia");

      // Both warm: 0 users SQL queries!
      spy.reset();
      const bothWarm = await speakersOf(f.db, [itemAna, itemBia]);
      expect(bothWarm.get(itemAna.id)).toBe("ana");
      expect(bothWarm.get(itemBia.id)).toBe("bia");
      expect(tableQueries(spy.queries, "users")).toHaveLength(0);

      // Invalidation immediately reloads updated name.
      await f.db.update(schema.users).set({ name: "Ana Paula" }).where(eq(schema.users.id, ana.id));
      caches.userNames.delete(ana.id);
      const updated = await speakersOf(f.db, [itemAna]);
      expect(updated.get(itemAna.id)).toBe("Ana Paula");
      expect(caches.userNames.get(ana.id)).toBe("Ana Paula");

      // A read inside a transaction that rolls back never pollutes caches.userNames.
      caches.userNames.delete(ana.id);
      await f.db
        .transaction(async (tx) => {
          await tx.update(schema.users).set({ name: "Uncommitted" }).where(eq(schema.users.id, ana.id));
          const inTx = await speakersOf(tx as unknown as typeof f.db, [itemAna]);
          expect(inTx.get(itemAna.id)).toBe("Uncommitted");
          tx.rollback();
        })
        .catch(() => {});
      expect(caches.userNames.get(ana.id)).toBeUndefined();
      expect((await speakersOf(f.db, [itemAna])).get(itemAna.id)).toBe("Ana Paula");
    } finally {
      spy.restore();
    }
  });

  test("retrieveForRun avoids duplicate dm.item checks, caches speakers, preserves ordering, and enforces DM isolation", async () => {
    f = await setup();
    const ana = await addMember(f.db, f.org.id, "admin", "ana");
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const carlos = await addMember(f.db, f.org.id, "member", "carlos");
    const other = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", role: "Ops", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );

    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, other.id);
    const makeRunMessage = async (userId: string, body: string) => {
      const trigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId },
        body: `pedido de ${userId}`,
      });
      const runId = Bun.randomUUIDv7();
      await f.db.insert(schema.agentRuns).values({
        id: runId,
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: { requesterUserId: userId },
      });
      return insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: f.agent.id, runId, hop: 1 },
        body,
      });
    };

    const anaMsg = await makeRunMessage(ana.id, "nota da ana na DM interna");
    const biaMsg = await makeRunMessage(bia.id, "segredo da bia na DM interna");

    // Linked item for Ana with distinct words (only pulled via withLinked) AND a distinct speaker (Carlos).
    const anaLinked = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      title: "Checklist Pos-Release",
      content: "Monitorar telemetria de latencia no painel Grafana por 15 minutos.",
      channelIds: [dm.id],
      sourceIds: [anaMsg.id],
      trust: "high",
      ...said(carlos.id, anaMsg.id),
    });
    // Linked item belonging to Bia (MUST be filtered out even when linked from Ana's hit!).
    const biaLinked = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      title: "Segredo Bia Vinculado",
      content: "Codigo confidencial X999 exclusivo da Bia.",
      channelIds: [dm.id],
      sourceIds: [biaMsg.id],
      trust: "high",
      ...said(bia.id, biaMsg.id),
    });
    // Main searched item for Ana linking to both anaLinked and biaLinked.
    const anaDeploy = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      title: "Deploy Northwind",
      content: "O deploy da Northwind na DM interna roda scripts/canary.sh primeiro.",
      channelIds: [dm.id],
      sourceIds: [anaMsg.id],
      relatedIds: [anaLinked.id, biaLinked.id],
      trust: "high",
      ...said(ana.id, anaMsg.id),
    });
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: anaDeploy.id });

    // Pinned + said + often items for Ana (overlapping buckets) and for Bia (must never leak).
    const anaPinned = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "preference",
      pinned: true,
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      title: "Idioma",
      content: "Sempre responder em portugues claro.",
      channelIds: [dm.id],
      sourceIds: [anaMsg.id],
      trust: "high",
      ...said(ana.id, anaMsg.id),
    });
    await f.db.update(schema.contextItems).set({ useCount: 20 }).where(eq(schema.contextItems.id, anaPinned.id));

    const anaOften = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      title: "Agenda Semanal",
      content: "Reuniao de alinhamento toda quarta as 10h.",
      channelIds: [dm.id],
      sourceIds: [anaMsg.id],
      trust: "high",
      ...said(ana.id, anaMsg.id),
    });
    await f.db.update(schema.contextItems).set({ useCount: 12 }).where(eq(schema.contextItems.id, anaOften.id));

    const biaPinned = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      pinned: true,
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      title: "Segredo Bia Pinned",
      content: "Orcamento privado da Bia de 900 mil reais.",
      channelIds: [dm.id],
      sourceIds: [biaMsg.id],
      trust: "high",
      ...said(bia.id, biaMsg.id),
    });
    await f.db.update(schema.contextItems).set({ useCount: 30 }).where(eq(schema.contextItems.id, biaPinned.id));

    const spy = attachSqlSpy(f.db);
    try {
      // Warm caches first.
      enableCaches(true);
      await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        text: "como fazer o deploy da northwind?",
        personIds: [ana.id],
      });

      // Measure warm run with 10ms simulated DB RTT.
      spy.rttMs = 10;
      const samples: number[] = [];
      let lastRes: Awaited<ReturnType<typeof retrieveForRun>> | undefined;
      let usersSqlCount = -1;
      let messagesSqlCount = -1;
      for (let i = 0; i < 5; i++) {
        spy.reset();
        const t0 = performance.now();
        lastRes = await retrieveForRun(f.context, {
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: dm.id,
          text: "como fazer o deploy da northwind?",
          personIds: [ana.id],
        });
        samples.push(performance.now() - t0);
        usersSqlCount = tableQueries(spy.queries, "users").length;
        messagesSqlCount = tableQueries(spy.queries, "messages").length;
      }

      expect(lastRes).toBeDefined();
      // Exact ordering: pinned/core first, then searched hit, immediately followed by its linked item, then Also line.
      expect(lastRes?.text).toContain("Sempre responder em portugues claro.");
      expect(lastRes?.text).toContain("scripts/canary.sh");
      expect(lastRes?.text).toContain("Grafana por 15 minutos");
      expect(lastRes?.text).toContain(`[fact · carlos, ${new Date().toISOString().slice(0, 10)}]`);
      expect(lastRes?.text).toContain(`Also in your memory, open with expand: Agenda Semanal (id ${anaOften.id})`);
      expect(lastRes?.text.indexOf("Sempre responder")).toBeLessThan(lastRes?.text.indexOf("scripts/canary.sh") ?? 0);
      expect(lastRes?.text.indexOf("scripts/canary.sh")).toBeLessThan(lastRes?.text.indexOf("Grafana") ?? 0);
      // Zero cross-person leak in core, linked, or `often`.
      expect(lastRes?.text).not.toContain("900 mil");
      expect(lastRes?.text).not.toContain("X999");
      expect(lastRes?.text).not.toContain("Segredo Bia");
      // Warm cache: 0 users SQL queries and at most 1 batched messages check (all items already checked in stage 1!).
      expect(usersSqlCount).toBe(0);
      expect(messagesSqlCount).toBeLessThanOrEqual(2);
      expect(median(samples)).toBeLessThan(65);

      // Empty-text run collapses static + often DM checks and warm speakers into a single parallel hop (1 messages SQL, 0 users SQL).
      spy.reset();
      const emptyText = await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        text: "",
        personIds: [ana.id],
      });
      expect(emptyText.text).toContain("Sempre responder em portugues claro.");
      expect(emptyText.text).toContain(`Agenda Semanal (id ${anaOften.id})`);
      expect(emptyText.text).not.toContain("900 mil");
      expect(tableQueries(spy.queries, "users")).toHaveLength(0);
      expect(tableQueries(spy.queries, "messages")).toHaveLength(1);
    } finally {
      spy.restore();
    }
  });
});
