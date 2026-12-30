import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { evaluateLookup, lookupCase } from "../eval/table-lookup";
import { workTransition } from "../eval/work-transition";
import { BRAIN_KINDS, buildRunContext, HISTORY_READ_TOOL, postPersonMessage } from "../src";
import { toTurns } from "../src/context";
import { HANDOFF_CHARACTERS, renderReplacementHandoff } from "../src/history/handoff";
import type { HistoryMessageRow } from "../src/history/queries";
import { tableLookup } from "../src/history/table-lookup";
import type { Message } from "../src/messages";
import { setup } from "./fixtures";

const { body, question, answer, source, other } = lookupCase(0);
const entry = { id: "first", origin: "app" as const, authorType: "person" as const, meta: {}, body };
const select = (text: string, ask = question) => tableLookup(ask, [{ ...entry, body: text }], "now")?.body;

test("one literal record and column, including adjacent keys and different separators", () => {
  const fromApp = { ...entry, meta: { clientId: crypto.randomUUID() } };
  expect(tableLookup(question, [fromApp], "now")?.body).toBe(select(body));
  expect(
    tableLookup(question, [{ ...fromApp, meta: { ...fromApp.meta, replyTo: { messageId: "earlier" } } }], "now"),
  ).toBeUndefined();
  for (const sep of [";", ",", "\t", "|"]) {
    const text = `${body.replaceAll(";", sep).replaceAll("\n", "\r\n")}\r\n`;
    const view = select(text);
    expect(view).toContain(source.replaceAll(";", sep));
    expect(view).toContain(`Pedido OS-4347 → Ramal: ${answer}`);
    expect(view).not.toContain(other.replaceAll(";", sep));
    expect(view).toContain("history_read");
    expect(view).toContain("240");
    expect(select(text.replace("Região", "Región"), "¿Cuál es la region del pedido OS-4347?")).toContain(
      "Región: Oeste",
    );
    expect(select(text, "Qual a região de os-4347?")).toContain("Região: Oeste");
  }
  expect(select(body.replace("OS-4348", "OS-43470"))).toContain(source);
  expect(select(body.replace("OS-4347", "OS-43470"))).toBeUndefined();
  expect(select(body.replace(answer, "0007"))).toContain("Ramal: 0007");
});

test("no selection on a missing, ambiguous or unsafe field or record", () => {
  for (const changed of [
    body.replace("OS-4348", "os-4347"),
    body.replace("OS-4300", "os-4301"),
    body.replace("Ramal", "Telefone"),
    body.replace("Caixas", "Rámál"),
    body.replace("Pedido", ""),
    body.replace("OS-4300;", "OS-4300;extra;"),
    body.replace("OS-4302;", ""),
    body.replace(answer, ""),
    body.replace("Norte", "nova referência OS-4347"),
    body.replace("Norte", '"North"'),
    body.replace("Norte", "\u202eNorth"),
    body.replace("Norte", "<data>"),
    body.replace("Norte", "\u0001"),
    body.replace("Norte", "senha=amostra123"),
    body.replace(answer, "rt_synthetic_refresh_for_test_1234"),
    `${body}\nCorreção para o registro acima`,
    body.slice(0, 1200),
    " ".repeat(100_000) + body,
  ])
    expect(select(changed)).toBeUndefined();
  for (const q of [
    "Qual é o ramal do pedido OS-9999?",
    "Qual o ramal do pedido ÓS-4347?",
    "Qual a soma das caixas de OS-4347?",
    "Qual o ramal e setor do pedido OS-4347?",
    "Qual o ramal do pedido OS-4347 e OS-4348?",
    "Qual o ramal do pedido OS-4347? Atualize a tabela.",
    "Qual é o ramal do pedido OS-4347?\nCompare com o outro.",
    "@dev @outro Qual o ramal de OS-4347?",
  ])
    expect(select(body, q)).toBeUndefined();
});

const message = (id: string, text: string, extra: Partial<Message> = {}) =>
  ({
    ...entry,
    id,
    body: text,
    authorUserId: "a",
    channelId: "c",
    threadId: null,
    ...extra,
  }) as Message;
const prompt = (
  history: Message[],
  request = message("now", question),
  options: Parameters<typeof toTurns>[4] = { readReports: true },
) => String(toTurns([...history, request], "dev", new Map([["a", "Ana"]]), request.id, options)[0]?.content);

test("only plain messages in scope can be shortened, and both evidence and the model see the same row", () => {
  const seen = new Map<string, string>();
  const original = message("first", body);
  const request = message("now", question);
  const view = prompt([original, message("second", "Correção no pedido OS-43470, novo ramal 0987.")], request, {
    readReports: true,
    onRead: (m, text) => seen.set(m.id, text),
  });
  expect(seen.get("first")).toContain(source);
  expect(seen.get("first")).not.toContain(other);
  expect(seen.get("first")).toContain("Requested field");
  expect(seen.get("second")).toContain("ramal 0987");
  for (const [id, text] of seen) {
    expect(view).toContain(text);
    if (id === "first") expect(text).toContain(`[messageId: ${id}]`);
  }
  expect(view).not.toContain("Changes from");
  expect(view).toContain(question);
  expect(original.body).toBe(body);
  expect(tableLookup(question, [{ ...entry, origin: null }], "now")).toBeUndefined();
  expect(prompt([original], request, {})).toContain(body);
  for (const second of [body.replace(answer, "0987"), "Correção no pedido os-4347, novo ramal 0987."]) {
    const history = [original, message("second", second)];
    expect(prompt(history)).toBe(prompt(history, request, {}));
    expect(prompt(history)).toContain("0987");
  }
  expect(prompt([original], request, { readReports: true, blocks: new Map([["first", "a card"]]) })).toContain(body);
  for (const fields of [
    { origin: "whatsapp" },
    { origin: "mcp" },
    { meta: { readOutside: true } },
    { meta: { files: [{ name: "file" }] } },
    { meta: { routine: { name: "batch" } } },
    { authorType: "agent" },
    { channelId: "elsewhere" },
    { threadId: "another" },
  ] satisfies Partial<Message>[]) {
    expect(prompt([message("first", body, fields)])).toContain(other);
    expect(prompt([original], message("now", question, fields))).toContain(other);
  }
});

test("a replacement session preserves actionable ids, surrounding messages and redaction", () => {
  const first: HistoryMessageRow = {
    ...message("first", body),
    createdAt: new Date(1),
    author: "user",
    authorName: "Ana",
    attachments: [],
  };
  const latest = { ...first, id: "later", createdAt: new Date(2), body: "Correção em OS-43470, novo ramal 0987." };
  const render = (row: HistoryMessageRow, read = true, triggerMessageId = "now", newer = latest) =>
    renderReplacementHandoff(
      { recent: [newer, row], latest: [newer], hasOlder: false, resetSessionId: null },
      new Map(),
      {
        searchable: true,
        readReports: read ? { channelId: "c", threadRootId: null } : undefined,
        triggerMessageId,
        question,
      },
    )?.text;
  const text = render(first);
  expect(text?.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
  for (const part of [source, "[messageId: first]", latest.body]) expect(text).toContain(part);
  expect(text).not.toContain(other);
  expect(text).toContain("Requested field");
  const correction = { ...latest, body: "Novo ramal do pedido OS-4347 confirmado em 8010." };
  expect(render(first, true, "now", correction)).toBe(render(first, false, "now", correction));
  expect(render(first, false)).toContain(other);
  expect(render(first, true, "first")).toContain(other);
  for (const changed of [
    { threadId: "other" },
    { channelId: "another" },
    { blockTitle: "card" },
    { origin: "portal" as const },
    { attachments: [{ id: "file", name: "list", mimeType: "text/plain", size: 5 }] },
  ])
    expect(render({ ...first, ...changed })).toContain(other);
  const secret = render({ ...first, body: body.replace("Norte", "password=amostra123") });
  expect(secret).not.toContain("amostra123");
  expect(secret).not.toContain("Requested field");
});

test("the native conversation reader must be available to reopen a table", async () => {
  const f = await setup();
  try {
    const post = (body: string) => postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body });
    const original = await post(body);
    const request = await post(question);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, request.id));
    if (!run) throw Error("No run for lookup");
    const text = async (opts: Partial<Parameters<typeof buildRunContext>[3]>) => {
      const context = await buildRunContext(f.db, run, f.agent, { maxMessages: 30, ...opts });
      return context.readMessages?.find((row) => row.id === original.id)?.text;
    };
    const native = { name: HISTORY_READ_TOOL };
    const enabled = { toolsAvailable: true, grantedTools: [native] };
    expect(await text(enabled)).toContain("Requested field");
    for (const opts of [
      { toolsAvailable: true },
      { ...enabled, routine: true },
      { ...enabled, toolsAvailable: false },
      { ...enabled, grantedTools: [] },
      { ...enabled, grantedTools: [{ ...native, connectionId: "outside" }] },
    ]) {
      expect(await text(opts)).toBe(body);
    }
  } finally {
    await f.close();
  }
});

for (const [i, kind] of BRAIN_KINDS.entries()) {
  test(`${kind} can reopen a selected table in both a first turn and a conversation with a reply`, async () => {
    for (const scenario of ["orders", "flights", "amended", "dispatch"] as const) {
      const sample = lookupCase(i, scenario);
      expect(select(sample.body, sample.question)).toEndWith(
        `: ${scenario === "amended" ? lookupCase(i, "flights").answer : sample.answer}`,
      );
      const result = await evaluateLookup(kind, i, scenario);
      expect(result).toMatchObject({
        matched: true,
        other: scenario === "amended",
        cited: scenario !== "amended" || kind !== "model",
        original: true,
        reopened: true,
        updated: scenario === "amended",
        handoff: (scenario === "flights" || scenario === "amended") && kind !== "model",
      });
    }
  }, 60_000);
}

test("one quantity or two compared keys in independent, labelled records", () => {
  for (let index = 0; index < 3 * BRAIN_KINDS.length; index++) {
    const single = lookupCase(index, "series");
    const result = select(single.body, single.question);
    expect(result).toContain(single.source);
    expect(result).not.toContain(single.other);
    expect(result).toContain("history_read");
    const dual = lookupCase(index, "compare");
    const detail = dual.comparison;
    if (!detail) throw Error("Missing paired lookup");
    const picked = select(dual.body, dual.question);
    const expected =
      dual.question.indexOf(detail.first) < dual.question.indexOf(detail.second)
        ? [dual.source, detail.source]
        : [detail.source, dual.source];
    expect(picked?.split("\n").slice(1)).toEqual(expected);
    expect(select(dual.body.replaceAll("\n", "\r\n"), dual.question)).toBe(picked);
  }
});

test("each row is retrievable in either order, even when values coincide or keys have leading zeroes", () => {
  const key = (i: number) => `CA-${String(i).padStart(5, "0")}`;
  const line = (i: number) => `Conta ${key(i)} | Saldo: ${i % 5} créditos | Bloqueado: ${i % 3}`;
  const rows = Array.from({ length: 64 }, (_, i) => line(i));
  const body = rows.join("\n");
  for (let i = 0; i < rows.length; i++) {
    const j = rows.length - 1 - i;
    expect(
      select(body, `Compare os saldos de ${key(i)} e ${key(j)}.`)
        ?.split("\n")
        .slice(1),
    ).toEqual([line(i), line(j)]);
  }
});

test("incomplete or conflicting records, ambiguous units and other tasks keep ordinary context", () => {
  const { body, question, source } = lookupCase(0, "series");
  const comparison = lookupCase(0, "compare").question;
  for (const altered of [
    body.replace("LT-3100", "LT-3101"),
    body.replace("LT-3109", "LT-31090"),
    body.replace("LT-3100", "lt-3141"),
    body.replace("Reserva", "Disponivel"),
    body.replace("Reserva: 32", "Reserva: Confira LT-3109"),
    body.replace("Reserva: 32", ""),
    body.replace("Depósito Norte", "Correção"),
    body.replace("Depósito Norte", "password=fake"),
    body.replace("Reserva: 32", "Reserva: 23 | Risco: alto"),
    body.replace("Reserva: 32", "Reserva: 55\u202e"),
    body.replace(source, "\n"),
    `${body}\nNão liberar nenhum lote.`,
    `${body}\nLT-3109 mudou.`,
  ]) {
    expect(select(altered, question)).toBeUndefined();
    expect(select(altered, comparison)).toBeUndefined();
  }
  expect(select(body.replaceAll("caixas", "kilos"), question)).toBeUndefined();
  expect(select(body.replaceAll("Disponível:", "Peso:"), question)).toBeUndefined();
  expect(
    select(body.replaceAll("Reserva: 32", "Reserva: 32 caixas"), "Quantas caixas no lote LT-3109?"),
  ).toBeUndefined();
  for (const request of [
    "Compare LT-3109 e LT-31819.",
    "Compare LT-3109 e LT-3109.",
    "Compare todos os lotes entre LT-3109 e LT-3181.",
    "Compare os lotes LT-3109 e LT-3181. Avise a equipe.",
    "Quantas caixas no pedido LT-3109?",
    "Quantas caixas em todos os lotes maiores que o lote LT-3109?",
    "Qual o maior lote acima de LT-3109?",
    "Atualize a disponibilidade de LT-3109 e LT-3181.",
  ])
    expect(select(body, request)).toBeUndefined();
  for (const id of ["LT-3109", "LT-3181"]) {
    const fix = message("second", `Retificação de ${id}. Disponível: 600 caixas.`);
    const original = message("original", body);
    expect(tableLookup(comparison, [original, fix], "now")).toBeUndefined();
    const text = prompt([original, fix], message("now", comparison));
    expect(text).toContain(fix.body);
    expect(text).not.toContain("Requested records");
  }
});

test("changing which records are requested changes the view and evidence only inside this turn", () => {
  const report = lookupCase(0, "compare");
  const input = message("source", report.body);
  const extra = message("ask", report.question);
  const captured = new Map<string, string>();
  const readReports = { readReports: true, onRead: (m: Message, s: string) => captured.set(m.id, s) };
  const text = prompt([input], extra, readReports);
  expect(captured.get(input.id)).toContain(report.source);
  expect(captured.get(input.id)).not.toContain(report.other);
  expect(text).toContain(captured.get(input.id) as string);
  expect(prompt([input], extra, {})).toContain(report.body);
  expect(prompt([input], { ...extra, meta: { readOutside: true } }, readReports)).toContain(report.body);
  expect(prompt([{ ...input, threadId: "different" }], extra, readReports)).toContain(report.body);
  expect(prompt([input], extra, { ...readReports, blocks: new Map([[input.id, "card"]]) })).toContain(report.body);
  expect(input.body).toBe(report.body);
});

for (const [index, kind] of BRAIN_KINDS.entries()) {
  test(`${kind} retains the requested records and can reopen each complete list`, async () => {
    for (const scenario of ["series", "compare"] as const) {
      let first: string | undefined;
      const trial = await evaluateLookup(kind, index + 8, scenario, async (messages) => {
        first ??= messages.map((m) => m.content).join("\n");
        return { answer: "Recebido.", input: 1, output: 1, ms: 0, prefillMs: 0, cached: 0 };
      });
      expect(trial).toMatchObject({ matched: true, other: false, cited: true, original: true, reopened: true });
      expect(first?.includes("label each value with its record ID")).toBe(scenario === "compare");
    }
  }, 60000);
}

for (const kind of BRAIN_KINDS) {
  test(`${kind} keeps the correction before a stack of reports when moving from a greeting to a Drive table`, async () => {
    const result = await workTransition(kind, 4);
    expect(result).toMatchObject({
      requested: true,
      listed: true,
      update: true,
      indexed: true,
      lookups: 0,
      ready: true,
      sent: true,
      correct: true,
    });
    expect(result.priorReads).toBeLessThanOrEqual(1);
  }, 60000);
}
