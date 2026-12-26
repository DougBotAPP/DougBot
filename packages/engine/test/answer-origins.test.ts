import { expect, test } from "bun:test";
import { drainOutbox, insertContextItem, listMessages, memorySource, postPersonMessage } from "../src";
import { matchOrigins, memoryEvidence, toolEvidence } from "../src/answer-origins";
import { setup } from "./fixtures";

test("a real chat roundtrip carries only a reference, never a copy of the user's message", async () => {
  const f = await setup({ reply: () => ({ chunks: ["O combo custa R$ 19,90 e vale até as 11h."] }) });
  try {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev sobrou margem. O combo sai por R$ 19,90. Horário limite 11h.",
    });
    await drainOutbox(f.db, f.handlers);
    const rows = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    const origin = { kind: "chat", id: rows[0]?.id };
    expect(rows.at(-1)?.meta.origins).toEqual([
      { text: "R$ 19,90", origin },
      { text: "11h", origin },
    ]);
  } finally {
    await f.close();
  }
});

test("only successful paired reads qualify and two matching sources do not settle the origin", () => {
  const id = Bun.randomUUIDv7();
  const steps = (name: string, content: string, input: Record<string, unknown>, other = {}, result = {}) => [
    { kind: "tool_call", data: { name, input, toolUseId: name, builtIn: true, ...other } },
    { kind: "tool_result", data: { name, toolUseId: name, content, ...result } },
  ];
  const evidence = toolEvidence([
    ...steps("read_artifact", '"A" (file, version 3 of 4)\nIntro\fA taxa é 25%', { artifact_id: id }),
    ...steps("get_sales", "Private customer: 1359", {}, { connector: "Stripe", builtIn: false }),
    ...steps("web_fetch", "Amanhã faz 32 graus", {}, {}, { data: { url: "https://site.test/clima" } }),
    ...steps("failed", "20%", {}, { connector: "Stripe", builtIn: false }, { isError: true }),
    ...steps(
      "web_search",
      "",
      {},
      {},
      { data: { cards: [{ url: "https://news.test/preco", title: "Agora custa R$ 40" }] } },
    ),
    ...steps("web_fetch", "78%", {}, {}, { data: { url: "https://site.test/foo?token=hidden" } }),
  ]);
  const body = "Taxa 25%. Total 1359. São 32 graus. Vale R$ 40. 20% e 78%.";
  expect(matchOrigins(body, evidence)).toEqual([
    { text: "25%", origin: { kind: "document", id, page: 2, version: 3 } },
    { text: "1359", origin: { kind: "integration", label: "Stripe" } },
    { text: "32", origin: { kind: "web", url: "https://site.test/clima" } },
    { text: "R$ 40", origin: { kind: "web", url: "https://news.test/preco" } },
  ]);
  expect(matchOrigins("Taxa 25%", [...evidence, { origin: { kind: "chat", id }, text: "25%" }])).toEqual([]);
});

test("memory date, non-numeric statement, explicit inference and missing evidence", () => {
  const e = memoryEvidence("- [fact · Ana, 2026-02-01] O atendimento é remoto (id abc)");
  expect(matchOrigins("O atendimento é remoto.", e)).toEqual([
    { text: "O atendimento é remoto", origin: { kind: "memory", date: "2026-02-01" } },
  ]);
  expect(matchOrigins("Eu suponho que seja cedo.", [])[0]?.origin.kind).toBe("inference");
  expect(matchOrigins("O valor é 29%", e)).toEqual([]);
});

test("an executed search gives an ordinary agent answer a source even without a markdown link", async () => {
  const f = await setup({
    toolSources: [
      {
        name: "web",
        tools: async () => [
          {
            name: "web_search",
            scope: "",
            description: "Search",
            inputSchema: { type: "object", properties: {} },
            execute: async () => ({
              content: "Café R$ 23,50",
              data: {
                cards: [
                  { id: "w1", kind: "page", title: "Cardápio", url: "https://cafe.test/menu", text: "Café R$ 23,50" },
                ],
              },
            }),
          },
        ],
      },
    ],
    reply: (req) =>
      JSON.stringify(req.messages.at(-1)).includes("tool_result")
        ? { chunks: ["Cada café custa R$ 23,50."] }
        : { chunks: [], toolUses: [{ name: "web_search", input: {} }] },
  });
  try {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev qual o preço do café no site?",
    });
    await drainOutbox(f.db, f.handlers);
    const rows = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    expect(rows.at(-1)?.meta.origins).toEqual([
      { text: "R$ 23,50", origin: { kind: "web", url: "https://cafe.test/menu" } },
    ]);
  } finally {
    await f.close();
  }
});

test("same-day memories need distinct references, and a pasted id is never a retrieved item", () => {
  const a = Bun.randomUUIDv7();
  const b = Bun.randomUUIDv7();
  const label = "[fact · 2026-02-01]";
  const line = (id: string) => `- ${label} Prazo de 30 dias (id ${id})`;
  const source = { retrieved: [a, b] };
  expect(memoryEvidence(line(a), { retrieved: [b] })[0]?.origin).toEqual({ kind: "memory", date: "2026-02-01" });
  expect(matchOrigins("Paga em 30 dias.", memoryEvidence([line(a), line(b)].join("\n"), source))).toEqual([]);
  const origin = { kind: "memory", date: "2026-02-01", id: a } as const;
  expect(matchOrigins("Paga em 30 dias.", memoryEvidence(line(a), source))).toEqual([{ text: "30 dias", origin }]);
  for (const name of ["search_context", "expand"]) {
    const content =
      name === "search_context" ? `${label} id=${a} (2026-02-01) Prazo de 30 dias` : `${label} Prazo de 30 dias`;
    const evidence = toolEvidence([
      { kind: "tool_call", data: { name, toolUseId: name, input: { item_id: a }, builtIn: true } },
      { kind: "tool_result", data: { name, toolUseId: name, content } },
    ]);
    expect(matchOrigins("Paga em 30 dias.", evidence)).toEqual([{ text: "30 dias", origin }]);
  }
});

test("a real answer makes a retrieved memory readable from the chat without putting its contents in message metadata", async () => {
  const f = await setup({ reply: () => ({ chunks: ["A Aurora paga em 30 dias."] }) });
  try {
    const item = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      pinned: true,
      content: "Prazo da Aurora de 30 dias, a contar da emissão da nota.",
      channelIds: [f.general.id],
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev qual o prazo da Aurora?",
    });
    await drainOutbox(f.db, f.handlers);
    const rows = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    const reply = rows.at(-1);
    expect(reply?.meta.origins).toMatchObject([{ text: "30 dias", origin: { kind: "memory", id: item.id } }]);
    expect(JSON.stringify(reply?.meta)).not.toContain("emissão da nota");
    expect(
      await memorySource(f.db, f.owner.id, { messageId: reply?.id ?? "", orgId: f.org.id, memoryId: item.id }),
    ).toMatchObject({ text: item.content, agent: f.agent.name });
  } finally {
    await f.close();
  }
});

test("a passage deep in a long memory cites the original item and leaves its unrelated content out of chat", async () => {
  const f = await setup({
    reply: (request) => ({
      chunks: [
        JSON.stringify(request.system).includes("NF-701 tem prazo de 37 dias")
          ? "Entrega em 37 dias."
          : "Prazo desconhecido.",
      ],
    }),
  });
  try {
    const item = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "decision",
      scopeType: "org",
      content: `${"Registro de conferência. ".repeat(120)}NF-701 tem prazo de 37 dias, a contar da emissão da nota.`,
    });
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev qual o prazo de entrega da NF-701?" });
    await drainOutbox(f.db, f.handlers);
    const reply = (await listMessages(f.db, f.owner.id, f.org.id, f.general.id)).at(-1);
    expect(reply?.meta.origins).toMatchObject([{ text: "37 dias", origin: { kind: "memory", id: item.id } }]);
    expect(JSON.stringify(reply?.meta)).not.toContain("conferência");
    expect(
      await memorySource(f.db, f.owner.id, { messageId: reply?.id ?? "", orgId: f.org.id, memoryId: item.id }),
    ).toMatchObject({ text: item.content });
  } finally {
    await f.close();
  }
});
