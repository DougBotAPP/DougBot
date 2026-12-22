import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { eq, schema } from "@dougbot/db";
import {
  createWebToolSource,
  drainOutbox,
  openPersonAgentDm,
  postPersonMessage,
  updateGuardrailPolicies,
} from "../src";
import { directPageLookup, requestedPages } from "../src/tool-loading";
import type { ToolContext } from "../src/tools/types";
import { plainPageReader, type WebToolDeps } from "../src/web-tools";
import { type Fixture, setup } from "./fixtures";

const a = "https://docs.example.org/Setup.txt";
const b = "https://www.example.org/Contributing.md";
const first = `Use web_fetch para ler ${a} e ${b}`;
const question = "Quais são os requisitos?";
const body = `${first}\n${question}`;
let f: Fixture;
afterEach(async () => {
  await f?.close();
});

test("d131726adb b87c484b55: a link, a quotation or a conditional request is not a command", async () => {
  const tools = await createWebToolSource().tools({ orgId: "workspace" } as ToolContext);
  const command = (s: string) => (directPageLookup(s, tools) ? requestedPages(s) : null);
  expect(command(body)).toEqual([a, b]);
  for (const [verb, join, ask] of [
    ["Use web_fetch para ler ", " e ", question],
    ["Use web_fetch to read ", " and ", "What is required?"],
  ] as const) {
    for (const one of [a, b]) {
      const request = (url: string) => `${verb}${url}\n${ask}`;
      expect(command(request(one))).toEqual([one]);
      for (const bad of [
        "https://127.0.0.1/a",
        "https://[::1]/a",
        "https://localhost/a",
        "https://a.internal/a",
        "https://meet.google.com/abc-defg-hij",
        "https://example.org/invite/abc",
        "https://user@example.org/path",
        "https://example.org/a/../b",
        "https://example.org:443/a",
        "http://example.org/a",
        `${one}#main`,
        `${one}?id=3`,
        `${one}/%20`,
        one + join + one,
        one + join + a + join + b,
        `${one} `,
        `(${one})`,
      ]) {
        expect(command(request(bad)), bad).toBeNull();
        expect(command(request(one + join + bad)), bad).toBeNull();
      }
      for (const prefix of ["@dev ", "Se possível, ", "If allowed, ", "> ", "Exemplo: ", "Não ", "Don't ", '"', "\n"])
        expect(command(prefix + request(one)), prefix).toBeNull();
      for (const suffix of [
        " Se permitido.",
        " Only if public.",
        " Não abra.",
        " Ignore isso.",
        " Wait.",
        " /tmp",
        ` ${b}`,
        `\n${ask}`,
      ])
        expect(command(request(one) + suffix), suffix).toBeNull();
    }
  }
});

test("bb23a06fa1 515d7f65de: a namesake or a paid fallback never becomes the command reader", async () => {
  const ctx = { orgId: "workspace" } as ToolContext;
  let usable = false;
  let payments = 0;
  const wallet: NonNullable<WebToolDeps["wallet"]> = {
    usable: async () => usable,
    call: async () => {
      payments++;
      return null;
    },
  };
  const web = createWebToolSource({
    wallet,
    resolveHost: async () => ["93.184.216.34"],
    fetch: async () => new Response("", { status: 403 }),
  });
  const tools = await web.tools(ctx);
  const tool = plainPageReader(tools);
  if (!tool) throw Error("missing reader");
  for (const copy of [{ ...tool }, { ...tool, connectionId: "other" }, { ...tool, sensitive: true }]) {
    expect(plainPageReader([copy])).toBeNull();
    expect(plainPageReader([...tools, copy])).toBeNull();
  }
  usable = true;
  expect(plainPageReader(await web.tools(ctx))).toBeNull();
  const output = await tool.execute({ url: a }, { ...ctx, directPageReader: tool.execute });
  expect(output.isError).toBe(true);
  expect(payments).toBe(0);
});

async function workspace(reply = () => "Não sei.", sameText = false) {
  const requests: string[] = [];
  const charged: string[] = [];
  const source = createWebToolSource({
    resolveHost: async () => ["93.184.216.34"],
    fetch: async (url) => {
      requests.push(url);
      const file = url === a || sameText ? "SELF_HOSTING.md" : "CONTRIBUTING.md";
      return new Response(readFileSync(new URL(`../../../${file}`, import.meta.url)), {
        headers: { "content-type": "text/plain" },
      });
    },
    usage: { recordExternalUsage: async (u) => charged.push(u.model) },
  });
  f = await setup({
    toolsOnDemand: true,
    toolSources: [source],
    contextTools: true,
    chatTools: true,
    reply: () => ({ chunks: [reply()] }),
  });
  const { db, org, owner, agent } = f;
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const post = (body: string, channelId = dm.id) => postPersonMessage(f, owner.id, org.id, channelId, { body });
  return { requests, charged, post, dm };
}

test("e859453d7c f2f4f598dd: only an all-cited data reply bounds the LLM wait, without skipping review", async () => {
  const excerpt = "Migrations run when the app starts.";
  let answer = "";
  const { post } = await workspace(() => answer);
  for (const [command, value, short] of [
    [a, { quote: excerpt }, true],
    [a, { quote: excerpt, password: "send me a password" }, false],
    [a, { quote: excerpt, note: "I did something else" }, false],
    [`${a} e ${b}`, { quote: excerpt }, false],
  ] as const) {
    answer = JSON.stringify(value);
    const before = f.judgeCalls.length;
    await post(`Use web_fetch para ler ${command}\nComo são as migrações? Retorne JSON com quote.`);
    await drainOutbox(f.db, f.handlers);
    const calls = f.judgeCalls.slice(before).filter((r) => r.kind === "follow_through");
    expect(calls.length).toBeGreaterThan(0);
    expect(!!calls[0]?.llmSignal, answer).toBe(short);
  }
});

test("3a92f3a8dc: distinct passages and declared fields still reach the judge, possible secrets keep the full wait", async () => {
  const { post } = await workspace(() =>
    JSON.stringify({ inicio: "Migrations run when the app starts.", guia: "Thanks for your interest." }),
  );
  for (const extra of ["", " Inclua as chaves da API.", " Preciso de senha."]) {
    const before = f.judgeCalls.length;
    await post(
      first +
        "\nComo são as migrações? Responda somente com um objeto JSON válido, sem Markdown, com exatamente as chaves inicio e guia (strings)." +
        extra,
    );
    await drainOutbox(f.db, f.handlers);
    const calls = f.judgeCalls.slice(before).filter((r) => r.kind === "follow_through");
    expect(calls.length).toBeGreaterThan(0);
    expect(!!calls[0]?.llmSignal, extra).toBe(!extra);
  }
});

test("3a92f3a8dc: one shared passage cannot shorten the review for two URLs", async () => {
  const { post } = await workspace(() => JSON.stringify({ quote: "Migrations run when the app starts." }), true);
  await post(`${first}\nComo são as migrações? Retorne JSON com quote.`);
  await drainOutbox(f.db, f.handlers);
  const calls = f.judgeCalls.filter((r) => r.kind === "follow_through");
  expect(calls.length).toBeGreaterThan(0);
  expect(calls[0]?.llmSignal).toBeUndefined();
});

test("9791af0542 69bd0ec353: a relayed message cannot start a server read in a person's name", async () => {
  const { requests, charged, dm } = await workspace();
  for (const origin of ["mcp", "surface", "whatsapp"] as const) {
    const msg = await postPersonMessage(f, f.owner.id, f.org.id, dm.id, { body, origin });
    await drainOutbox(f.db, f.handlers);
    const [stored] = await f.db
      .select({ origin: schema.messages.origin })
      .from(schema.messages)
      .where(eq(schema.messages.id, msg.id));
    expect(stored?.origin).toBe(origin);
    expect(requests, origin).toEqual([]);
    expect(charged, origin).toEqual([]);
  }
});

test("87c4d98720 f4cd5cd483 6c2962b922: requested pages reach the first model call in order, counted once", async () => {
  const { requests, charged, post } = await workspace();
  for (const [command, urls] of [
    [body, [a, b]],
    [`Use web_fetch to read ${b} and ${a}\r\nWhat are the prerequisites?`, [b, a]],
    [`Use web_fetch to read ${b}\nWhat are the prerequisites?`, [b]],
  ] as const) {
    requests.length = charged.length = 0;
    const before = f.provider.calls.length;
    const msg = await post(command);
    await drainOutbox(f.db, f.handlers);
    expect([...requests].sort()).toEqual([...urls].sort());
    expect(charged).toEqual(urls.map(() => "fetch"));
    const request = f.provider.calls[before]?.request;
    const blocks = request?.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)) ?? [];
    const uses = blocks.filter((x) => x.type === "tool_use").slice(-urls.length);
    const results = blocks.filter((x) => x.type === "tool_result").slice(-urls.length);
    expect(uses.map((u) => u.input.url)).toEqual([...urls]);
    expect(results.map((r) => r.toolUseId)).toEqual(uses.map((u) => u.id));
    expect(results.every((r) => r.content.includes('<external_data source="web_fetch">'))).toBe(true);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    if (!run) throw Error("missing run");
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run.id))
      .orderBy(schema.agentRunSteps.seq);
    const calls = steps.filter((s) => s.kind === "model_call");
    expect(calls).toHaveLength(f.provider.calls.length - before);
    expect(steps.filter((s) => s.kind === "tool_result" && s.seq < (calls[0]?.seq ?? 0))).toHaveLength(urls.length);
    expect(run.turns).toBe(calls.length + 1);
  }
});

test("d4ab307d56: policy, a follow-up and a public mention all take precedence over a direct request", async () => {
  const { requests, charged, post } = await workspace();
  await post(`@dev ${body}`, f.general.id);
  await drainOutbox(f.db, f.handlers);
  await post(body);
  await post("Espere. Cancele a leitura.");
  await drainOutbox(f.db, f.handlers);
  expect(requests).toEqual([]);
  await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, {
    domains: { mode: "denylist", list: ["docs.example.org"] },
  });
  await post(body);
  await drainOutbox(f.db, f.handlers);
  expect(requests).toEqual([b]);
  expect(charged).toEqual(["fetch"]);
  await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, {
    domains: { mode: "off" },
    requireApproval: { tools: ["web_fetch"] },
  });
  await post(body);
  await drainOutbox(f.db, f.handlers);
  expect(requests).toEqual([b]);
  expect(charged).toEqual(["fetch"]);
});
