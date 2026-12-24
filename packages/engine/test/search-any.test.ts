import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  createChannel,
  createContextToolSource,
  drainOutbox,
  postPersonMessage,
  searchForUser,
  searchVisible,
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
    expect(found.data?.hits ?? 0).toBeGreaterThanOrEqual(1);
    expect(found.data?.hits ?? 0).toBeLessThanOrEqual(5);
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

  test("the approximate fallback warns, returns at most five items and keeps the decisions on top", async () => {
    f = await setup({ contextTools: true });
    for (const decision of [
      "Decisão: adotar PostgreSQL 18 como banco principal. Responsável: Carla.",
      "Decisão: lançar o piloto em 15 de janeiro. Responsável: Bruno.",
      "Decisão: manter o orçamento em 50 mil reais. Responsável: Carla.",
      "Decisão: congelar novas integrações até março. Responsável: Diego.",
      "Decisão: adotar revisão de segurança antes do deploy. Responsável: Bruno.",
    ]) {
      await post(f, f.general.id, decision);
    }
    for (let i = 0; i < 12; i++) {
      await post(f, f.general.id, `Mensagem ${i} do canal: conversa de rotina sobre o projeto, sem decisão nova.`);
    }
    await drainOutbox(f.db, f.handlers);
    const call = await searchTool(f);
    const found = await call("decisões tomadas no canal #general responsável", { limit: 20 });
    expect(found.content).toStartWith("Note: approximate search:");
    expect(found.data?.hits).toBe(5);
    for (const topic of [
      "PostgreSQL 18",
      "15 de janeiro",
      "50 mil reais",
      "novas integrações",
      "revisão de segurança",
    ]) {
      expect(found.content).toContain(topic);
    }
    expect(await call("decisões do projeto", { limit: 3 })).toMatchObject({
      content: expect.stringContaining("Note: approximate search:"),
      data: { hits: 3 },
    });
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
