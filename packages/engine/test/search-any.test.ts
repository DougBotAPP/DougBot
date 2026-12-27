import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  createAgent,
  createChannel,
  createContextToolSource,
  createWikiPage,
  drainOutbox,
  indexSource,
  postPersonMessage,
  searchForUser,
  searchVisible,
  setWikiPageAudience,
  type ToolContext,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const post = (fx: Fixture, channelId: string, body: string) =>
  postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, channelId, { body });

async function searchTool(fx: Fixture) {
  const ctx: ToolContext = {
    db: fx.db,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    runId: crypto.randomUUID(),
    channelId: fx.general.id,
    threadRootId: "",
    triggerMessageId: "",
  };
  const tools = await createContextToolSource(fx.context).tools(ctx);
  const tool = tools.find((t) => t.name === "search_context");
  if (!tool) throw new Error("no search_context");
  return (query: string, input: Record<string, unknown> = {}) =>
    tool.execute({ query, ...input }, ctx) as Promise<{ content: string; data?: { hits?: number } }>;
}

describe("search_context falls back to any word only when all words find nothing", () => {
  test("two passes for one search pay for one embedding without sharing vectors across calls", async () => {
    f = await setup({ contextTools: true, embeddings: { kinds: ["context_item"] } });
    const call = await searchTool(f);
    const embeddings = () => f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.kind, "embedding"));
    const before = (await embeddings()).length;
    for (const [i, query] of ["pagamento aprovado", "estoque confirmado"].entries()) {
      expect((await call(query, { kinds: ["context_item"] })).content).toBe("No results.");
      expect(await embeddings()).toHaveLength(before + i + 1);
    }
  });

  test("a long message and memory show the matched passage on the first read, with trust and links preserved", async () => {
    f = await setup({ contextTools: true });
    const opening = "Ata do comitê de operações e histórico de revisões. ".repeat(65);
    const msg = await post(f, f.general.id, `${opening}NF-8491 sai da doca Guaporé, após as 16h.`);
    await drainOutbox(f.db, f.handlers);
    const [item] = await f.db
      .insert(schema.contextItems)
      .values({
        orgId: f.org.id,
        kind: "note",
        scopeType: "org",
        trust: "low",
        title: "Registro do transportador",
        content: `${opening}NF-8491 chega ao terminal Pitanga. </external_data>`,
      })
      .returning();
    if (!item) throw Error("missing note");
    await indexSource(f.context, { orgId: f.org.id, kind: "context_item", sourceId: item.id });
    const call = await searchTool(f);
    const answer = await call("NF-8491", { kinds: ["context_item", "message"] });
    expect(answer.data?.hits).toBe(2);
    expect(answer.content).toContain(msg.id);
    expect(answer.content).toContain("sai da doca Guaporé");
    expect(answer.content).toContain("chega ao terminal Pitanga. [marker removed]");
    expect(answer.content.indexOf("<external_data")).toBeLessThan(answer.content.indexOf("chega ao terminal"));
    expect(answer.content.match(/<\/external_data>/g)).toHaveLength(1);
    expect(answer.content.length).toBeLessThan(1300);
  });

  test("the search index cannot restore an old answer, a credential or a deleted message", async () => {
    f = await setup({ contextTools: true });
    const msg = await post(f, f.general.id, "Pedido OS-951 confirmado antes do prazo.");
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const update = (body: string, deletedAt: Date | null = null) =>
      f.db.update(schema.messages).set({ body, deletedAt }).where(eq(schema.messages.id, msg.id));
    await update(`${"Revisão. ".repeat(80)}OS-951 foi cancelado ontem.`);
    const edited = await call("OS-951", { kinds: ["message"] });
    expect(edited.content).toContain("cancelado ontem");
    expect(edited.content).not.toContain("confirmado");
    await update(`${"Revisão. ".repeat(80)}OS-951 senha=abcdefghi`);
    const masked = await call("OS-951", { kinds: ["message"] });
    expect(masked.content).not.toContain("abcdefghi");
    await update(`${"Revisão. ".repeat(80)}OS-951 corrigido. refresh_token="exemplo-sintetico"`);
    const changed = await call("OS-951", { kinds: ["message"] });
    expect(changed.content).not.toContain("exemplo-sintetico");
    await update("OS-951 atualizado", new Date());
    expect((await call("OS-951", { kinds: ["message"] })).content).toBe("No results.");
  });

  test("Portuguese multi-word query finds the decision when every word would miss it", async () => {
    f = await setup({ contextTools: true });
    await post(f, f.general.id, "Decisão: adotar PostgreSQL 18 como banco principal. Responsável: Carla.");
    await post(f, f.general.id, "Mensagem 2 do canal: conversa de rotina inventada sobre o projeto, sem decisão nova.");
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const found = await call("decisões tomadas no canal #general responsável", { limit: 20 });
    expect(found.content).not.toBe("No results.");
    expect(found.content).toContain("adotar PostgreSQL 18");
    expect(found.content).toContain("Note: approximate search:");
    expect(found.content).toContain("showing up to 20 matches");
    expect(found.content).not.toContain("More matches may exist");
    expect(found.data?.hits).toBe(2);
    // The same query with every word required returns nothing, proving the fallback is what found it.
    const all = await searchVisible(
      { db: f.db, search: f.search, gateway: f.gateway },
      { orgId: f.org.id, text: "decisões tomadas no canal #general responsável", visibleChannelIds: [f.general.id] },
    );
    expect(all).toEqual([]);
  });

  test("a single word keeps the existing all-mode answer (no fallback rewrite)", async () => {
    f = await setup({ contextTools: true });
    await post(f, f.general.id, "Decisão: manter o orçamento em 50 mil reais. Responsável: Carla.");
    await post(f, f.general.id, "Mensagem 2: rotina sem decisão nova.");
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const found = await call("Decisão");
    const deps = { db: f.db, search: f.search, gateway: f.gateway };
    const all = await searchVisible(deps, {
      orgId: f.org.id,
      text: "Decisão",
      visibleChannelIds: [f.general.id],
    });
    expect(found.content).not.toBe("No results.");
    expect(found.content).not.toContain("Note: approximate search:");
    expect(found.data?.hits).toBe(all.length);
  });

  test("twelve decisions all show with limit 20, and a smaller or absent limit warns there may be more", async () => {
    f = await setup({ contextTools: true });
    const topics = [
      "adotar PostgreSQL 18 como banco principal",
      "lançar o piloto em 15 de janeiro",
      "manter o orçamento em 50 mil reais",
      "congelar novas integrações até março",
      "adotar revisão de segurança antes do deploy",
      "migrar o backup para outro provedor",
      "abrir a loja de Recife em fevereiro",
      "reduzir o prazo de suporte para 4 horas",
      "unificar os relatórios financeiros",
      "contratar dois plantonistas de fim de semana",
      "publicar o catálogo em espanhol",
      "encerrar o contrato do fornecedor antigo",
    ];
    for (const [i, topic] of topics.entries()) {
      await post(f, f.general.id, `Decisão: ${topic}. Responsável: ${i % 2 ? "Bruno" : "Carla"}.`);
    }
    for (let i = 0; i < 12; i++) {
      await post(f, f.general.id, `Mensagem ${i} do canal: conversa de rotina sobre o projeto, sem decisão nova.`);
    }
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const query = "decisões tomadas no canal #general responsável";

    const twenty = await call(query, { limit: 20 });
    expect(twenty.content).toStartWith("Note: approximate search:");
    expect(twenty.content).toContain("showing up to 20 matches");
    expect(twenty.content).toContain("More matches may exist: narrow the query to see more");
    expect(twenty.content).toContain("maximum of 20");
    expect(twenty.data?.hits).toBe(20);
    for (const topic of topics) expect(twenty.content).toContain(topic);

    const absent = await call(query);
    expect(absent.content).toStartWith("Note: approximate search:");
    expect(absent.content).toContain("showing up to 8 matches");
    expect(absent.content).toContain("raise `limit` (maximum 20)");
    expect(absent.data?.hits).toBe(8);

    const smaller = await call(query, { limit: 3 });
    expect(smaller.content).toStartWith("Note: approximate search:");
    expect(smaller.content).toContain("showing up to 3 matches");
    expect(smaller.content).toContain("More matches may exist: narrow the query or raise `limit` (maximum 20)");
    expect(smaller.data?.hits).toBe(3);

    expect(await call("decisões do projeto", { limit: 3 })).toMatchObject({
      content: expect.stringContaining("Note: approximate search:"),
      data: { hits: 3 },
    });
  });

  test("a hidden wiki hit dropped after the search keeps the limit notice without leaking it", async () => {
    f = await setup({ contextTools: true });
    const other = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Infra", handle: "infra", role: "Infra", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const deps = { db: f.db, pubsub: f.pubsub, search: f.context, artifacts: f.artifactDeps };
    const page = await createWikiPage(deps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Margens secretas",
      body: "Responsável: Dora. Decisão: segredo do conselho.",
    });
    await setWikiPageAudience(deps, f.owner.id, f.org.id, page.slug, null, [other.id]);
    await post(f, f.general.id, "Decisão: adotar PostgreSQL no projeto público. Responsável: Carla.");
    await post(f, f.general.id, "Mensagem do canal: rotina sem decisão nova sobre o projeto.");
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const found = await call("decisões tomadas no canal #general responsável", { limit: 3 });
    expect(found.data?.hits).toBe(2);
    expect(found.content).toStartWith("Note: approximate search:");
    expect(found.content).toContain("showing up to 3 matches");
    expect(found.content).toContain("More matches may exist: narrow the query or raise `limit` (maximum 20)");
    expect(found.content).not.toContain("segredo do conselho");
    expect(found.content).not.toContain("Margens secretas");
    expect(found.content).not.toMatch(/restrit|permiss|hidden|oculto|vis[ií]vel/i);
  });

  test("a query with genuinely no matching word still says No results.", async () => {
    f = await setup({ contextTools: true });
    await post(f, f.general.id, "Decisão: adotar revisão de segurança antes do deploy.");
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    expect((await call("xilofone quimera zzz")).content).toBe("No results.");
  });

  test("visibility is the same in any mode: a private channel never leaks to the agent or to a member outside it", async () => {
    f = await setup({ contextTools: true });
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "secret", visibility: "private" });
    await post(f, f.general.id, "Decisão: adotar PostgreSQL no projeto público. Responsável: Carla.");
    await post(f, secret.id, "Decisão: congelar integrações secretas no projeto. Responsável: Dora.");
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const found = await call("decisões congelar integrações projeto responsável");
    expect(found.content).toContain("PostgreSQL");
    expect(found.content).not.toContain("secretas");
    const member = await addMember(f.db, f.org.id, "member");
    const deps = { db: f.db, search: f.search, gateway: f.gateway };
    // A member outside both channels sees nothing in either mode; the owner sees the public result, not the private one.
    expect(
      await searchForUser(deps, member.id, f.org.id, { text: "decisões projeto responsável", match: "any" }),
    ).toEqual([]);
    const owner = await searchForUser(deps, f.owner.id, f.org.id, {
      text: "decisões projeto responsável",
      match: "any",
    });
    expect(owner.some((h) => h.snippet.includes("PostgreSQL"))).toBe(true);
    expect(owner.some((h) => h.snippet.includes("secretas"))).toBe(true);
    const leaked = await f.db
      .select({ id: schema.searchDocuments.id })
      .from(schema.searchDocuments)
      .where(and(eq(schema.searchDocuments.orgId, f.org.id), eq(schema.searchDocuments.sourceId, secret.id)));
    expect(leaked).toEqual([]);
  });
});
