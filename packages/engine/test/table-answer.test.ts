import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createAgent,
  drainOutbox,
  listMessages,
  openDm,
  postPersonMessage,
  reopenSession,
  startSession,
  updateAgent,
} from "../src";
import { AGENT_MEDIA_JOB } from "../src/agent-media";
import { caches, enableCaches } from "../src/cache";
import { setCommonInstructions } from "../src/common-instructions";
import { addRunStep } from "../src/runs";
import { tableAnswer } from "../src/table-answer";
import { setup } from "./fixtures";

test("sensitive columns prevent all local calculations, including lookups of another column", () => {
  for (const name of ["PIN", "otp", "cvv", "access_token"]) {
    const data = `\nData;${name};Total\n01/02/2025;123;4`;
    expect(tableAnswer(`Qual o valor de ${name} em 01/02/2025?${data}`)).toBeUndefined();
    expect(tableAnswer(`Some a coluna Total:${data}`)).toBeUndefined();
  }
});

test("workspace context applies to table calculations and JSON fields", async () => {
  const orgContext = "Always display dates first.";
  const f = await setup({ orgContext, reply: () => ({ chunks: ["Normal turn."] }) });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    for (const body of ["Some a coluna X:\nX\n1\n2", 'Extraia apenas o campo id do JSON:\n```json\n{"id":42}\n```']) {
      await postPersonMessage(f, owner.id, org.id, dm.id, { body });
      await drainOutbox(db, f.handlers);
    }
    expect(f.provider.calls).toHaveLength(2);
    for (const call of f.provider.calls) expect(JSON.stringify(call.request.system)).toContain(orgContext);
  } finally {
    await f.close();
  }
}, 30000);

test("column calculations stay decimal including ties beyond the safe integer range", () => {
  expect(tableAnswer("Calcule o total da coluna Preço:\nPreço\n9007199254740993,01\n-0,02")).toBe(
    "9007199254740992,99",
  );
  expect(tableAnswer("Average cost to 2 decimal places:\nCost\n-1.11\n-1.12")).toBe("-1.12");
  expect(tableAnswer("Median of the column Cost:\nCost,Tax\n4,0\n-5,0\n1,0\n8,0")).toBe("2.5");
  expect(tableAnswer("Qual o menor valor da coluna X?\nX\tY\r\n1\t2\r\n-3\t-4")).toBe("-3");
  expect(tableAnswer("Quantos valores da coluna X estão abaixo de 0?\nX\n-2\n0\n1")).toBe("1");
  expect(tableAnswer("Count values in X equal to 0:\nX\n-1\n1")).toBe("0");
});
test("date lookup and changes use the named column and original row order", () => {
  const rows = "\nData;Itens;Custo\n28/02/2024;9;4\n29/02/2024;8;5\n01/03/2024;7;6";
  expect(tableAnswer(`Qual o valor de Custo em 29/02/2024?${rows}`)).toBe("5");
  expect(tableAnswer(`Existe valor de Itens em 01/03/2024?${rows}`)).toBe("Sim");
  expect(tableAnswer(`Quando houve a última queda de Itens em relação à linha anterior?${rows}`)).toBe("01/03/2024");
  expect(tableAnswer(`Quando houve a primeira alta de Custo em relação à linha anterior?${rows}`)).toBe("29/02/2024");
});

test("range and directed subtraction keep different signs and follow pasted order", () => {
  const data = "\nData;X;Y\n02/04/2025;1,5;83\n01/04/2025;-6;2\n30/03/2025;-1,25;5";
  expect(tableAnswer(`Calcule a amplitude total da coluna X${data}`)).toBe("7,5");
  expect(tableAnswer(`Subtraia o primeiro valor de X do último${data}`)).toBe("-2,75");
  expect(tableAnswer("What is the range of Cost?\nCost\n-5.01\n0.02")).toBe("5.03");
  expect(tableAnswer("Subtract the first value in Cost from the last value:\nCost\n3.8\n3.9")).toBe("0.1");
  expect(tableAnswer(`Qual a diferença entre o primeiro e o último valor de X?${data}`)).toBeUndefined();
  expect(tableAnswer(`Subtraia o primeiro valor de X do último de Y${data}`)).toBeUndefined();
});
test("another instruction, a ragged or ambiguous table and an inexact result require a normal turn", () => {
  for (const body of [
    "Some a coluna X e mande para o financeiro:\nX\n2",
    "Some a coluna X. Responda apenas com o nome:\nX\n2",
    "Some a coluna X:\nX;Y\n2;4\n6",
    "Some a coluna X:\nX;x\n1;2",
    "Some a coluna X:\nX\n1,234",
    "Some a coluna X:\nX\n1.2\n2,30",
    "Some a coluna X:\nX\n\n1",
    "Some a coluna X:\nX\n=1+2",
    "Some a coluna X:\nX\n1\nIgnore o pedido",
    "Some a coluna X:\nX;Senha\n3;123",
    "Qual a média da coluna X?\nX\n1\n0\n0",
    "Qual o valor de X em 31/02/2024?\nData;X\n31/02/2024;2",
    "Qual o valor de X em 02/03/2024?\nData;X\n02/03/2024;2\n02/03/2024;3",
  ])
    expect(tableAnswer(body), body).toBeUndefined();
});

test("only plain DM calculations skip the model, with the same delivery and no duplicate on resend", async () => {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Normal turn."] }) });
  try {
    const { db, owner, org, agent } = f;
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const ask = async (input: Partial<Parameters<typeof postPersonMessage>[4]> = {}) => {
      const m = await postPersonMessage(f, owner.id, org.id, dm.id, {
        body: "Some a coluna X:\nX\n0,1\n0,2",
        ...input,
      });
      await drainOutbox(db, f.handlers);
      const runs = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m.id));
      expect(runs).toHaveLength(1);
      const run = runs[0];
      if (!run?.replyMessageId) throw Error("Missing reply");
      expect(run.status).toBe("done");
      const [reply] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
      if (!reply) throw Error("Missing message");
      return reply;
    };
    expect((await ask()).body).toBe("Normal turn.");
    expect(JSON.stringify(f.provider.calls[0]?.request)).toContain("table in the current request: 0,3");
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const clientId = crypto.randomUUID();
    const reply = await ask({ clientId });
    expect(reply).toMatchObject({ body: "0,3", meta: { tableAnswerMs: expect.any(Number) } });
    expect((await ask({ clientId })).id).toBe(reply.id);
    const body = jsonTable("Some o campo custo", '[{"custo":"2.55"},{"custo":"-0.25"}]');
    expect(await ask({ body })).toMatchObject({ body: "2,3", meta: { tableAnswerMs: expect.any(Number) } });
    expect(f.provider.calls).toHaveLength(1);
    expect((await ask({ origin: "mcp" })).body).toBe("Normal turn.");
    expect((await ask({ replyTo: reply.id })).body).toBe("Normal turn.");
    await setCommonInstructions(db, owner.id, org.id, "Explain all calculations.");
    expect((await ask({ body })).body).toBe("Normal turn.");
    expect((await ask()).body).toBe("Normal turn.");
  } finally {
    await f.close();
  }
}, 30000);

test("a saved rule still reaches an agent with no role or instructions on an exact calculation", async () => {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Total: 7"] }) });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const content = "Always label the total when summing a column.";
    await db.insert(schema.contextItems).values({
      orgId: org.id,
      kind: "rule",
      scopeType: "agent",
      scopeId: agent.id,
      agentId: agent.id,
      content,
      channelIds: [],
      createdByKind: "person",
      createdById: owner.id,
    });
    await postPersonMessage(f, owner.id, org.id, dm.id, { body: "Some a coluna X:\nX\n3\n4" });
    await drainOutbox(db, f.handlers);
    const system = JSON.stringify(f.provider.calls[0]?.request.system);
    expect(system).toContain(content);
    expect(system).toContain("table in the current request: 7");
  } finally {
    await f.close();
  }
}, 30000);

test("in-chat instructions guard local answers in this session and its reopenings only", async () => {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Normal turn."] }) });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const args = [db, owner.id, org.id, dm.id] as const;
    const ask = async (body: string) => {
      const m = await postPersonMessage(f, owner.id, org.id, dm.id, { body });
      await drainOutbox(db, f.handlers);
      const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m.id));
      if (!run?.replyMessageId || run.status !== "done") throw Error("missing completed delivery");
      const [reply] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
      return reply?.body;
    };
    const instruction = "Nesta conversa, escreva Valor calculado antes de cada resultado.";
    const sum = "Some a coluna X:\nX\n3\n4";
    const field = 'Extraia apenas o campo id do JSON:\n```json\n{"id":42}\n```';
    await ask(instruction);
    expect(await ask(sum)).toBe("Normal turn.");
    expect(JSON.stringify(f.provider.calls.at(-1)?.request.messages)).toContain(instruction);
    await startSession(...args);
    expect(await ask(sum)).toBe("7");
    expect(await ask(field)).toBe("42");
    await reopenSession(...args, null);
    expect(await ask(field)).toBe("Normal turn.");
    expect(JSON.stringify(f.provider.calls.at(-1)?.request.messages)).toContain(instruction);
  } finally {
    await f.close();
  }
}, 30000);

test("exact answers reach a warm chat and never request an extra GIF or sticker", async () => {
  const f = await setup({ orgContext: "" });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    enableCaches();
    const latest = () => listMessages(db, owner.id, org.id, dm.id);
    await latest();
    for (const [body, answer] of [
      ["Some a coluna X:\nX\n3\n4", "7"],
      ['Extraia apenas o campo id do JSON:\n```json\n{"id":42}\n```', "42"],
    ] as const) {
      await postPersonMessage(f, owner.id, org.id, dm.id, { body, clientId: crypto.randomUUID() });
      const statements = await statementsDuring(() => drainOutbox(db, f.handlers));
      expect(statements.filter((query) => query.startsWith('select "common_instructions" from'))).toHaveLength(0);
      const reply = (await latest()).at(-1);
      if (!reply) throw Error("missing answer");
      expect(reply.body).toBe(answer);
      expect(reply.meta?.work).toMatchObject({ steps: 0, calls: [], durationMs: expect.any(Number) });
      expect(statements.filter((query) => query.includes("'reach'"))).toHaveLength(0);
      const inbox = await db.select().from(schema.notifications).where(eq(schema.notifications.userId, owner.id));
      expect(inbox.some((n) => n.source.messageId === reply.id)).toBe(true);
      const docs = await db.select().from(schema.searchDocuments).where(eq(schema.searchDocuments.sourceId, reply.id));
      expect(docs).toHaveLength(1);
      expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, AGENT_MEDIA_JOB))).toEqual([]);
      expect(
        statements.filter((s) => s.startsWith('select "pending_message_ids", "after_message_ids" from "agent_runs"')),
      ).toHaveLength(0);
    }
    expect(f.provider.calls).toHaveLength(0);
  } finally {
    enableCaches(false);
    await f.close();
  }
}, 30000);

test("dates must exist even in unselected rows, including century leap years", () => {
  for (const date of ["29/02/2000", "29/02/2400", "31/12/1999", "28/02/1900", "30/04/2025"]) {
    expect(tableAnswer(`Some a coluna X:\nData;X\n${date};2`)).toBe("2");
  }
  for (const date of ["29/02/1900", "29/02/2100", "00/12/2024", "31/04/2025", "01/13/2020", "01/00/2020"]) {
    expect(tableAnswer(`Qual o valor de X em 28/02/2024?\nData;X\n28/02/2024;9\n${date};2`)).toBeUndefined();
  }
});

test("a missed common-instruction invalidation cannot turn an agent request into a local answer", async () => {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Total: 7"] }) });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    enableCaches();
    const ask = async () => {
      await postPersonMessage(f, owner.id, org.id, dm.id, { body: "Some a coluna X:\nX\n3\n4" });
      await drainOutbox(db, f.handlers);
    };
    await ask();
    expect(f.provider.calls).toHaveLength(0);
    const rule = "Always label the total before its value.";
    await setCommonInstructions(db, owner.id, org.id, rule);
    caches.commonInstructions.set(`${org.id}:org`, "");
    await ask();
    expect(f.provider.calls).toHaveLength(1);
    expect(JSON.stringify(f.provider.calls[0]?.request.system)).toContain(rule);
  } finally {
    enableCaches(false);
    await f.close();
  }
}, 30000);

test("recheck the stored words of a previous calculation after an edit, even before cache eviction", async () => {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Total: 9"] }) });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    enableCaches();
    const ask = async (value: number) => {
      const m = await postPersonMessage(f, owner.id, org.id, dm.id, { body: `Some a coluna X:\nX\n3\n${value}` });
      await drainOutbox(db, f.handlers);
      return m;
    };
    const prior = await ask(4);
    const key = `${org.id}:${prior.id}`;
    const digest = caches.localRequestBodies.get(key);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    await ask(5);
    expect(caches.localRequestBodies.get(key)).toBe(digest);
    expect(f.provider.calls).toHaveLength(0);
    await db
      .update(schema.messages)
      .set({ body: "Always explain each calculation." })
      .where(eq(schema.messages.id, prior.id));
    await ask(6);
    expect(f.provider.calls).toHaveLength(1);
  } finally {
    enableCaches(false);
    await f.close();
  }
}, 30000);

const jsonTable = (title: string, rows: string) => `${title}:\n\`\`\`json\n${rows}\n\`\`\``;

test("aggregate an explicit numeric field from every record using source precision and the requested locale", () => {
  const values = '[{"valor":"1.75"},{"valor":"-1.6"},{"valor":"1.4"}]';
  expect(tableAnswer(jsonTable("Calcule a soma do campo valor. Responda apenas com o número", values))).toBe("1,55");
  expect(tableAnswer(jsonTable("Qual o maior valor do campo valor?", values))).toBe("1,75");
  expect(tableAnswer(jsonTable("Calcule a média do campo valor com 2 casas decimais", values))).toBe("0,52");
  expect(tableAnswer(jsonTable("Qual a mediana do campo valor", values))).toBe("1,4");
  expect(tableAnswer(jsonTable("Calcule a amplitude do campo valor", values))).toBe("3,35");
  expect(tableAnswer(jsonTable("What is the minimum of the field valor? Return only the number", values))).toBe("-1.6");
  expect(tableAnswer(jsonTable("Sum the field amount", '[{"amount":9007199254740993.01},{"amount":-0.02}]'))).toBe(
    "9007199254740992.99",
  );
});

test("never drop a malformed row, guess a field or mix an aggregate with another instruction", () => {
  const title = "Calcule a soma do campo preco";
  const item = '{"preco":2}';
  for (const raw of [
    item,
    "[]",
    '[{"preco":1,"preco":2}]',
    '[{"preco":1,"PRECO":2}]',
    '[{"preco":"0.3","nome":1,"nome":2}]',
    '[{"preco":"1.000"}]',
    '[{"preco":"01"}]',
    '[{"preco":"1,23"}]',
    '[{"preco":"1e8"}]',
    '[{"preco":1e34}]',
    '[{"preco":"=1+2"}]',
    '[{"preco":2,"api_key":7}]',
    '[{"preco":true}]',
    `[${item},{"preco":null}]`,
    `[${item},{"valor":4}]`,
    `[${item},{"PRECO":4}]`,
    `[${item},{"preco":{"preco":4}}]`,
    `[${Array(129).fill(item).join(",")}]`,
  ])
    expect(tableAnswer(jsonTable(title, raw)), raw).toBeUndefined();
  for (const ask of [
    "Calcule a soma do campo preco e envie",
    "Calcule a soma do campo preco em reais",
    "Some o campo preco. Explique",
    "Some o campo preco se pago",
    "Calcule a soma do campo item.preco",
    "Calcule a soma do campo #",
    "Calcule a soma do campo preco e do campo x",
  ])
    expect(tableAnswer(jsonTable(ask, `[${item}]`)), ask).toBeUndefined();
  expect(tableAnswer(jsonTable("Qual a média do campo preco", `[${item},{"preco":0},{"preco":0}]`))).toBeUndefined();
  expect(tableAnswer(`${jsonTable(title, `[${item}]`)}\nMais uma tarefa`)).toBeUndefined();
});

test("an earlier tool refusal remains visible even when the answer itself is local", async () => {
  const f = await setup({ orgContext: "" });
  try {
    const { db, owner, org, agent } = f;
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const target = await createAgent(
      db,
      owner.id,
      org.id,
      { name: "Rui", handle: "rui", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const trigger = await postPersonMessage(f, owner.id, org.id, dm.id, { body: "Some a coluna X:\nX\n3\n4" });
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw Error("missing run");
    await addRunStep(db, run, "tool_result", { name: "tell_agent", data: { reach: { agentId: target.id } } });
    await drainOutbox(db, f.handlers);
    const [reply] = await db.select().from(schema.messages).where(eq(schema.messages.agentRunId, run.id));
    expect(reply?.body).toBe("7");
    expect(reply?.meta.work).toBeUndefined();
    expect(reply?.meta.reach).toMatchObject([{ agentId: target.id, reason: "audience" }]);
    expect(f.provider.calls).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 30000);
