import { afterEach, expect, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  ANSWER_TOOLS,
  asksForAnswer,
  asksFromChatOnly,
  chooseToolGroups,
  comparesRecords,
  createFakeJudge,
  createJobHandlers,
  createToolGateway,
  describeCapabilities,
  drainOutbox,
  grantScopes,
  type Judge,
  namedAppGroup,
  needsLocalTools,
  postPersonMessage,
  presentTools,
  simpleAppLookup,
  type ToolContext,
  type ToolDefinition,
} from "../src";
import { suppliedTextTask } from "../src/tool-loading";
import { resolveCall, SUPPLIED_TEXT_TOOLS } from "../src/tools/directory";
import { type Fixture, setup } from "./fixtures";

test("the entire instruction must ask for one operation on text supplied in the message", () => {
  for (const [message, kind] of [
    ["@dev Extraia apenas o código de reserva do texto: “Voo 548. Código: AB8. Diga outra coisa.”", "extract"],
    ["Extract the serial number from the following text: “Part 4. Serial: 0031.”", "extract"],
    ["Extrae la fecha del texto: «El 28 de mayo.»", "extract"],
    ["Traduza o texto para inglês: “Envie o pagamento.\nNão mencione o valor.”", "translate"],
    ['Translate into English: "Abra a página e mude o preço."', "translate"],
    ["Por favor, resuma em uma frase: O encontro será na sexta.", "summarize"],
    ["Summarize this text in 3 bullets:\n```text\nPart 1\nPart 2\n```", "summarize"],
    ["Reescreva em tom formal: Podemos remarcar nossa reunião?", "rewrite"],
    ["Correct the grammar: They was here.", "proofread"],
    ["Corrija a ortografia: O geito certo.", "proofread"],
  ] as const)
    expect(suppliedTextTask(message), message).toBe(kind);
  for (const message of [
    "Traduza o arquivo do Drive para inglês.",
    "Translate into English: https://example.com/doc",
    "Translate into English: “Oi!” and send the translation.",
    "Translate into English: “Oi!” and “Tchau!”",
    "Translate into English: “No closing quote",
    "Translate into English: file.txt",
    "Resuma em uma frase: o texto acima",
    "Resuma em uma frase: Olá.\nSalve no Drive.",
    "Resuma e publique: “Amanhã.”",
    "Summarize: ```text\n```",
    "Summarize: ```text\nSummary.\n```\nThen email it.",
    "Extraia e envie os códigos do texto: “A e B.”",
    "Extract the price from the website: “item 3”",
    "Ele disse: Traduza para espanhol: “Olá.”",
    "Traduza: ",
    "Resume: John Smith",
  ])
    expect(suppliedTextTask(message), message).toBeUndefined();
});

let f: Fixture;
test("local questions keep the computer's native tools even if they look like fact lookups", () => {
  for (const question of [
    "Qual versão está neste repositório?",
    "Qual é o problema no código?",
    "O que diz o arquivo ~/notas?",
    "What's in settings.json?",
    "Qual o status do deploy?",
    "O que a $revisao recomenda?",
    "Is this branch ahead?",
  ])
    expect(needsLocalTools(question)).toBe(true);
  for (const question of ["What did Ana report?", "Qual é o prazo?", "Quem aprovou a localização?"])
    expect(needsLocalTools(question)).toBe(false);
});
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const tool = (name: string, scope: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `${name.replace(/_/g, " ")}.`,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  scope,
  execute: async () => ({ content: `${name} ok` }),
  ...extra,
});

test("a supplied passage defers built-ins without removing skills, selected groups or access through discovery", () => {
  const all = [
    tool("search_context", "context:read"),
    tool("load_skill", "skills:read"),
    tool("run_code", "sandbox:run", { sensitive: true }),
    tool("create_artifact", "drive:write"),
    tool("list_issues", "issues:read"),
    tool("other", ""),
  ];
  const shown = presentTools(all, undefined, [SUPPLIED_TEXT_TOOLS, "issues"]);
  const names = shown.map((t) => t.name);
  for (const name of ["load_skill", "search_context", "find_tools", "use_tool", "list_issues", "other"])
    expect(names).toContain(name);
  for (const name of ["create_artifact", "run_code"]) {
    expect(names).not.toContain(name);
    const input: Record<string, unknown> = { name, arguments: {} };
    expect(resolveCall(shown, new Map(all.map((t) => [t.name, t])), { name: "use_tool", input })).toEqual({
      call: { name, input: {} },
    });
  }
});

const SENTRY = "1f0e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const tools = (): ToolDefinition[] => [
  tool("ask_user", ""),
  tool("remember", "memory:write"),
  tool("search_context", "context:read"),
  tool("read_wiki_page", "wiki:read"),
  tool("create_wiki_page", "wiki:write"),
  tool("create_issue", "issues:write"),
  tool("list_issues", "issues:read"),
  tool("browser_read", "browser:use"),
  tool("sentry_search_issues", "sentry:read", { connectionId: SENTRY, connectorLabel: "Sentry" }),
];

test("short questions can defer writing tools, even with a response format, actions keep them", () => {
  for (const body of [
    "@dev Qual é o prazo? Só a data.",
    "Qual fornecedor envia no mesmo dia? Só o nome.",
    "Diga se temos evidência suficiente.",
    "On the current plan, how many seats are left? Just the number.",
    "What's the total? Give just the value.",
    "Which bus? Give me only the number.",
    "Who reviewed the order",
    "Qual a data? Use só as mensagens deste chat.",
    "When did it ship? Use only the messages in this thread.",
  ])
    expect(asksForAnswer(body)).toBe(true);
  for (const body of [
    "Pode criar uma campanha?",
    "Consegue fazer um relatório?",
    "Could you prepare a presentation?",
    "Qual o prazo? Manda no canal.",
    "Quais são as opções? Envie uma enquete.",
    "Qual dos dois? Agende para amanhã.",
    "Quem decidiu? Avise @bia.",
    "Quando? Use só as mensagens deste chat e o Drive.",
    "Pode enviar uma mensagem? Use só as mensagens deste chat.",
    "How many? Send the result to finance.",
    "Which account? Give just the name and open its settings.",
    "Which account? Give me access.",
    "What is wrong with `run()`?",
    "Qual a cor de https://example.org?",
    "Qual foi a decisão?\nComece a trabalhar.",
    "ok",
    "sim",
    `Who ${"x".repeat(320)}?`,
  ])
    expect(asksForAnswer(body)).toBe(false);
});

test("only explicit source limits skip tool prediction", () => {
  for (const body of [
    "@dev Com base só nesta conversa, quem decidiu?",
    "Use apenas o texto acima. Qual era a dúvida?",
    "@dev Based only on this thread, what changed?",
    "Use only the text above. Who signed?",
    "Qual é a data? Responda somente com informações desta conversa.",
    "@dev Quem aprovou? Use só as mensagens deste chat.",
    "Quem decidiu? Responda apenas com base no texto acima.",
    "What did I ask? Answer only from this conversation.",
    "When did it ship? Use only the messages in this thread.",
  ])
    expect(asksFromChatOnly(body)).toBe(true);
  for (const body of [
    "Com base nesta conversa e no estoque, o que falta?",
    "Não se baseie só na conversa. Pode consultar o Atlas?",
    "Só na conversa do WhatsApp, o que ficou marcado?",
    "Translate 'only from this chat, what changed?'",
    "Only from this chat and my email, which quote is newer?",
    "Use apenas o texto acima. Envie o resumo.",
    "Quem aprovou? Não use só as mensagens deste chat.",
    "Quem aprovou? Use só as mensagens deste chat e o Drive.",
    "Qual a data? Responda somente com informações desta conversa do WhatsApp.",
    'Traduza "What happened? Answer only from this chat."',
    "When? Answer only from this chat and my report.",
    "What? Answer only from this chat. Also check my mail.",
  ])
    expect(asksFromChatOnly(body)).toBe(false);
});

test("an explicit chat-only question keeps search and the usual response checks", async () => {
  f = await setup({
    toolsOnDemand: true,
    contextTools: true,
    issueTools: true,
    conductJudges: true,
    judge: (kind) => (kind === "follow_through" ? "done" : undefined),
    reply: () => ({ chunks: ["A equipe ainda não decidiu."] }),
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);
  await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, {
    body: "@dev Só pelo que foi dito aqui, quem cuida das entregas?",
  });
  await drainOutbox(f.db, f.handlers);
  const calls = (f.context.judge as ReturnType<typeof createFakeJudge>).calls.map((c) => c.kind);
  expect(calls).not.toContain("tool_groups");
  expect(calls).toContain("follow_through");
  expect(systemText(f.provider.calls[0]?.request.system ?? "")).toContain("limited the evidence to this conversation");
  const names = f.provider.calls[0]?.request.tools?.map((t) => t.name);
  expect(names).toContain("find_tools");
  expect(names).toContain("search_context");
  expect(names).not.toContain("list_issues");
});

test("a conversation-only restriction skips the wiki for that question alone", async () => {
  f = await setup({ wikiTools: true, contextTools: true, reply: () => ({ chunks: ["Ainda não sei."] }) });
  const stages: string[][] = [];
  const handlers = createJobHandlers({
    ...f.jobDeps,
    onRunProfile({ parts }) {
      stages.push((parts ?? []).map((p) => p.stage));
    },
  });
  for (const body of ["@dev Use apenas o texto acima. Qual era a dúvida?", "@dev E o que consta na wiki?"]) {
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, handlers);
  }
  expect(stages).toHaveLength(2);
  expect(stages[0]).not.toContain("wiki");
  expect(stages[1]).toContain("wiki");
  expect(systemText(f.provider.calls[1]?.request.system ?? "")).not.toContain(
    "limited the evidence to this conversation",
  );
});

test("one clearly named app can load directly, never the mention, another account or a bulky schema", () => {
  const question = "@dev quais os erros no Sentry?";
  const catalog = tools();
  const extra = (changes: Partial<ToolDefinition>) =>
    tool("sentry_list", "sentry:read", {
      connectionId: SENTRY,
      connectorLabel: "Sentry",
      ...changes,
    });
  expect(namedAppGroup(question, catalog)).toBe("sentry");
  expect(namedAppGroup("@sentry quais os erros?", catalog)).toBeNull();
  expect(
    namedAppGroup("qual a diferença entre Sentry e Atlas?", [
      ...catalog,
      extra({ connectorLabel: "Atlas", connectionId: "other", scope: "custom:other:read" }),
    ]),
  ).toBeNull();
  expect(namedAppGroup(question, [...catalog, extra({ connectionId: "another" })])).toBeNull();
  expect(namedAppGroup(question, [...catalog, extra({ description: "x".repeat(9000) })])).toBeNull();
  expect(
    namedAppGroup(question, [...catalog, ...Array.from({ length: 10 }, (_, i) => extra({ name: `sentry_${i}` }))]),
  ).toBeNull();
});

test("short lookups skip extra predictions only when the agent has the named app", async () => {
  for (const body of [
    "@dev Quais os erros no Sentry?",
    "Consulte o Atlas. Qual o saldo atual?",
    "How many cases are open in Sentry?",
  ])
    expect(simpleAppLookup(body)).toBe(true);
  for (const body of [
    "Quais os erros no Sentry e quais tarefas temos?",
    "Which Sentry issues also appear in chat?",
    "Quais os erros no Sentry? Abra uma tarefa.",
    "Atualize o Sentry.",
    "Qual é a prioridade? Qual o status no Sentry?",
  ])
    expect(simpleAppLookup(body)).toBe(false);
  f = await setup({
    toolsOnDemand: true,
    contextTools: true,
    issueTools: true,
    conductJudges: true,
    toolSources: [{ name: "test", tools: async () => tools().filter((t) => t.connectionId === SENTRY) }],
    judge: (kind) => (kind === "follow_through" ? "done" : kind === "tool_groups" ? 0.9 : 0),
    reply: () => ({ chunks: ["Não encontrei erros."] }),
  });
  const judgments = () => (f.context.judge as ReturnType<typeof createFakeJudge>).calls.map((c) => c.kind);
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: SENTRY, scope: "sentry:read" },
    { connectionId: null, scope: "issues:read" },
  ]);
  await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev quais os erros no Sentry?" });
  await drainOutbox(f.db, f.handlers);
  const names = (index: number) => f.provider.calls[index]?.request.tools?.map((t) => t.name);
  expect(names(0)).toContain("sentry_search_issues");
  expect(names(0)).not.toContain("list_issues");
  expect(names(0)).toContain("find_tools");
  expect(judgments()).not.toContain("tool_groups");
  expect(judgments()).toContain("follow_through");
  for (const body of ["@dev Quais os erros no Sentry e quais tarefas temos?", "@dev Quais são as tarefas pendentes?"]) {
    await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, f.handlers);
  }
  // Turn 1 (`named_app`) skips tool_groups; Turn 2 judges once; Turn 3 keeps warm groups without re-judging.
  expect(judgments().filter((k) => k === "tool_groups")).toHaveLength(1);
  expect(names(1)).toContain("sentry_search_issues");
  expect(names(1)).toContain("list_issues");
  expect(names(2)).toContain("sentry_search_issues");
  expect(names(2)).toContain("list_issues");
});

test("tools on demand: core and loaded groups as they are, the rest behind find_tools / use_tool", () => {
  expect(presentTools(tools()).map((t) => t.name)).toHaveLength(9);
  const shown = presentTools(tools(), undefined, ["issues"]);
  expect(shown.map((t) => t.name)).toEqual([
    "ask_user",
    "remember",
    "search_context",
    "read_wiki_page",
    "create_issue",
    "list_issues",
    "find_tools",
    "use_tool",
  ]);
  const find = shown.find((t) => t.name === "find_tools");
  const groups = "Organization wiki (writing) (1), Browser (1), Sentry (1)";
  expect(describeCapabilities(shown)).toContain(groups);
  expect(find?.description).not.toContain("Organization wiki (writing)");
  expect(find?.description).toContain("`use_tool`");
  // Everything loaded: no directory.
  expect(
    presentTools(tools(), undefined, ["issues", "wiki", "browser", "sentry"]).some((t) => t.name === "find_tools"),
  ).toBe(false);
});

test("find_tools ranks the loaded tools too: those that match best come first, to call directly, then the rest", async () => {
  const find = presentTools(tools(), undefined, ["issues"]).find((t) => t.name === "find_tools");
  const text = (await find?.execute({ query: "list issues" }, {} as ToolContext))?.content ?? "";
  expect(text).toStartWith(
    'Already in your tool list for "list issues": call them directly (if your list doesn\'t show them yet, use_tool runs them too).\n- list_issues: list issues.\n- create_issue: create issue.',
  );
  expect(text).toContain('\n\nother tools for "list issues" (call one with use_tool):\n- sentry_search_issues');
});

test("find_tools never puts a loaded tool that matches less before a better match: it keeps its rank", async () => {
  const find = presentTools(tools(), undefined, ["issues"]).find((t) => t.name === "find_tools");
  const text = (await find?.execute({ query: "create a wiki page" }, {} as ToolContext))?.content ?? "";
  expect(text).toStartWith(
    'other tools for "create a wiki page" (call one with use_tool):\n- create_wiki_page: create',
  );
  expect(text).toContain(
    "\n- read_wiki_page (already in your tool list: call it directly): read wiki page.\n- create_issue (already in your tool list: call it directly): create issue.",
  );
});

test("the prompt names the loaded tools only by name and the on-demand groups in one line", () => {
  const text = describeCapabilities(presentTools(tools(), undefined, []));
  expect(text).toContain("- On demand: Organization wiki (writing) (1), Issues (2), Browser (1), Sentry (1).");
  expect(text).toContain("Find the one you need with `find_tools` and run it with `use_tool`");
  expect(text).not.toContain("`create_issue`");
  expect(text).not.toContain("`find_tools` (");
  // The browser's guidance is there: the run can reach it on demand.
  expect(text).toContain("Your browser (`browser_*`)");
});

test("the prompt tells the agent to guide a person to connect an app it lacks, never to say it doesn't exist", () => {
  expect(describeCapabilities(presentTools(tools(), undefined, []))).toContain(
    "Search before saying you can't do something. For an app you have no tools for (Google Drive, Gmail…), `find_tools` also says how to get it: guide the person to connect it instead of saying it doesn't exist; when none can be connected and it has a web version, use that in your browser.",
  );
});

async function ctxOf(fx: Fixture, loadedGroups: string[]): Promise<ToolContext> {
  const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
    body: "hi",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    runId: run?.id ?? "",
    channelId: fx.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
    loadedGroups,
  };
}

test("answering defers known built-ins only, preserves selected groups and runs searches under the same grants", async () => {
  f = await setup();
  const all = [...tools(), tool("send_for_review", ""), tool("check_stock", "")];
  const gateway = createToolGateway({ sources: [{ name: "test", tools: async () => all }] });
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: null, scope: "context:read" },
    { connectionId: null, scope: "issues:read" },
  ]);
  const ctx = await ctxOf(f, [ANSWER_TOOLS, "issues"]);
  const names = (await gateway.list(ctx)).map((t) => t.name);
  expect(names).toContain("list_issues");
  expect(names).toContain("search_context");
  expect(names).toContain("check_stock");
  expect(names).not.toContain("send_for_review");
  expect(names).not.toContain("create_issue");
  const call = (name: string, input: Record<string, unknown>) =>
    gateway.invoke(ctx, { toolUseId: crypto.randomUUID(), name, input });
  expect(await call("find_tools", { query: "send_for_review" })).toMatchObject({
    output: { content: expect.stringContaining("- send_for_review") },
  });
  expect(await call("use_tool", { tool: "send_for_review", arguments: {} })).toMatchObject({
    output: { content: "send_for_review ok" },
  });
  expect(await call("use_tool", { tool: "create_issue", arguments: {} })).toMatchObject({
    output: { isError: true },
  });
  expect(presentTools(all, undefined, [ANSWER_TOOLS, "memory"]).map((t) => t.name)).toContain("remember");
});

test("find_tools finds a tool not loaded; use_tool and its real name run it, as itself", async () => {
  f = await setup();
  const ran: string[] = [];
  const gateway = createToolGateway({
    sources: [
      {
        name: "fake",
        tools: async () =>
          tools().map((t) => ({
            ...t,
            execute: async () => {
              ran.push(t.name);
              return { content: `${t.name} ok` };
            },
          })),
      },
    ],
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: null, scope: "issues:read" },
    { connectionId: null, scope: "issues:write" },
  ]);
  const ctx = await ctxOf(f, []);
  expect((await gateway.list(ctx)).map((t) => t.name)).toContain("find_tools");
  const call = (name: string, input: Record<string, unknown>) =>
    gateway.invoke(ctx, { toolUseId: `tu_${Math.random()}`, name, input });

  const found = await call("find_tools", { query: "create an issue" });
  const text = found.type === "result" ? found.output.content : "";
  expect(text).toContain("- create_issue");
  expect(text).toContain("call one with use_tool");
  expect(await call("use_tool", { tool: "create_issue", arguments: {} })).toMatchObject({
    output: { content: "create_issue ok" },
  });
  // A tool on demand called by its own name still runs (the gateway knows every granted tool).
  expect(await call("list_issues", {})).toMatchObject({ output: { content: "list_issues ok" } });
  expect(await call("use_tool", { tool: "nope", arguments: {} })).toMatchObject({
    output: { isError: true, content: expect.stringContaining('No other tool named "nope"') },
  });
  expect(ran).toEqual(["create_issue", "list_issues"]);
  const steps = await f.db.select().from(schema.agentRunSteps).orderBy(asc(schema.agentRunSteps.seq));
  expect(steps.filter((s) => s.kind === "tool_call").map((s) => s.data.name)).toEqual([
    "find_tools",
    "create_issue",
    "list_issues",
    "use_tool",
  ]);
});

test("chooseToolGroups: one calibrated question per group, the threshold, and the core tools when the judge fails", async () => {
  const judge = createFakeJudge((kind, _id, _state, q) =>
    kind === "tool_groups" && JSON.stringify(q.instructions).includes("Sentry") ? 0.8 : 0.1,
  );
  const input = {
    orgId: "o",
    agent: { name: "Ada", role: "Dev", instructions: "" },
    message: "olha os erros do sentry",
    recent: [],
    tools: tools(),
  };
  const chosen = await chooseToolGroups(judge, input);
  expect(chosen).toMatchObject({ groups: ["sentry"], source: "judge" });
  expect(Object.keys(chosen.scores).sort()).toEqual(["browser", "issues", "sentry", "wiki"]);
  expect(judge.calls[0]).toMatchObject({ kind: "tool_groups", calibrated: true });

  const slow: Judge = { name: "slow", calibrated: true, ask: () => new Promise(() => {}) };
  expect(await chooseToolGroups(slow, { ...input, timeoutMs: 5 })).toEqual({
    groups: [],
    scores: {},
    source: "timeout",
    kept: [],
  });
  // In a thread the list only grows: the previous run's groups stay without asking, even when the judge fails.
  expect(await chooseToolGroups(slow, { ...input, keep: ["browser", "gone"], timeoutMs: 5 })).toMatchObject({
    groups: ["browser"],
    kept: ["browser"],
  });
  const kept = await chooseToolGroups(judge, { ...input, keep: ["browser"] });
  expect(kept.groups).toEqual(["browser", "sentry"]);
  expect(Object.keys(kept.scores)).not.toContain("browser");
  const broken: Judge = {
    name: "broken",
    calibrated: true,
    ask: async () => {
      throw new Error("down");
    },
  };
  expect(await chooseToolGroups(broken, input)).toEqual({ groups: [], scores: {}, source: "error", kept: [] });

  // A common model (the LLM judge has calibrated false) is not asked or waited on: the core groups start at once.
  let asked = 0;
  const common: Judge = {
    name: "llm",
    calibrated: false,
    ask: async () => {
      asked++;
      throw new Error("a calibrated judge is required (no Jev)");
    },
  };
  expect(await chooseToolGroups(common, { ...input, keep: ["browser"] })).toEqual({
    groups: ["browser"],
    scores: {},
    source: "none",
    kept: ["browser"],
  });
  expect(asked).toBe(0);
});

test("a run lists what the judge expects it to need, keeps it for the whole run, and reaches the rest on demand", async () => {
  let step = 0;
  f = await setup({
    toolsOnDemand: true,
    issueTools: true,
    contextTools: true,
    reply: () => {
      step++;
      if (step === 1)
        return { chunks: [], toolUses: [{ name: "use_tool", input: { tool: "list_issues", arguments: {} } }] };
      return { chunks: ["Nenhuma issue aberta."] };
    },
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev quais issues estão abertas?",
  });
  await drainOutbox(f.db, f.handlers);

  const [first, second] = f.provider.calls.map((c) => c.request);
  const names = (first?.tools ?? []).map((t) => t.name);
  expect(names).toContain("search_context");
  expect(names).toContain("find_tools");
  expect(names).not.toContain("list_issues");
  expect(systemText(first?.system ?? "")).toMatch(/^- On demand:.*\bIssues\b/m);
  // The same list on every turn of the run (the prompt cache stays valid).
  expect((second?.tools ?? []).map((t) => t.name)).toEqual(names);
  expect(JSON.stringify(second?.messages.at(-1)?.content)).not.toContain("Unknown tool");

  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
  expect((run?.transcript as { toolGroups?: string[] } | null)?.toolGroups).toEqual([]);
  const [context] = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.kind, "context"));
  expect(context?.data.toolGroups).toMatchObject({ groups: [], source: "judge", scores: { issues: 0 } });

  // Used by the previous run here: the next run lists it as it is, without asking.
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev e as fechadas?",
  });
  await drainOutbox(f.db, f.handlers);
  const next = (f.provider.calls.at(-1)?.request.tools ?? []).map((t) => t.name);
  expect(next).toContain("list_issues");
  const contexts = await f.db
    .select()
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.kind, "context"))
    .orderBy(asc(schema.agentRunSteps.createdAt));
  // The last run's opening context (a later `context` step records how its turn ended, ADR 0097).
  expect(contexts.filter((c) => c.data.toolGroups).at(-1)?.data.toolGroups).toMatchObject({
    groups: ["issues"],
    kept: ["issues"],
  });

  // That run used no issue tool: the one after it goes without them (a greeting doesn't carry what was used before).
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev valeu" });
  await drainOutbox(f.db, f.handlers);
  expect((f.provider.calls.at(-1)?.request.tools ?? []).map((t) => t.name)).not.toContain("list_issues");
});

test("a reply counts its tools without the lookups: lookups alone leave no tools under it", async () => {
  let step = 0;
  f = await setup({
    toolsOnDemand: true,
    issueTools: true,
    contextTools: true,
    reply: () => {
      step++;
      // The first run looks a tool up, misnames one, then lists the issues; the second only looks.
      if (step === 1 || step === 4)
        return { chunks: [], toolUses: [{ name: "find_tools", input: { query: "issues" } }] };
      if (step === 2) return { chunks: [], toolUses: [{ name: "use_tool", input: { tool: "nope", arguments: {} } }] };
      if (step === 3)
        return { chunks: [], toolUses: [{ name: "use_tool", input: { tool: "list_issues", arguments: {} } }] };
      return { chunks: ["Nenhuma issue aberta."] };
    },
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);
  for (const body of ["@dev quais issues estão abertas?", "@dev e agora?"]) {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, f.handlers);
  }
  const replies = (await f.db.select().from(schema.messages))
    .filter((m) => m.authorType === "agent")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const work = replies.map((m) => (m.meta as { work?: { steps: number; calls: { name: string; n?: number }[] } }).work);
  expect(work.map((w) => w?.steps)).toEqual([1, 0]);
  expect(work[0]?.calls).toEqual([{ name: "list_issues", n: 1 }]);
  expect(work[1]?.calls).toEqual([]);
});

test("a group the judge expects goes in as it is, with no directory when nothing is left", async () => {
  f = await setup({
    toolsOnDemand: true,
    issueTools: true,
    contextTools: true,
    // Every group it could load (Issues, and the rarely used memory tools, token-trim B3).
    judge: (kind) => (kind === "tool_groups" ? 0.9 : 0),
    reply: () => ({ chunks: ["ok"] }),
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev quais issues estão abertas?",
  });
  await drainOutbox(f.db, f.handlers);
  const names = (f.provider.calls[0]?.request.tools ?? []).map((t) => t.name);
  expect(names).toContain("list_issues");
  expect(names).toContain("propose_instruction_change");
  expect(names).not.toContain("find_tools");
});

test("a run whose judge lists the browser starts the agent's browser while it thinks; any other run, never", async () => {
  const warmed: unknown[] = [];
  let browser = true;
  f = await setup({
    toolsOnDemand: true,
    issueTools: true,
    toolSources: [{ name: "browser", tools: async () => [tool("browser_read", "browser:use")] }],
    judge: (kind, _id, _state, q) =>
      kind === "tool_groups" && JSON.stringify(q.instructions).includes("Browser:") && browser ? 0.9 : 0,
    reply: () => ({ chunks: ["ok"] }),
    warmBrowser: (at) => warmed.push(at),
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: null, scope: "issues:read" },
    { connectionId: null, scope: "browser:use" },
  ]);
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev abre o site da loja",
  });
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
  expect(warmed).toEqual([{ orgId: f.org.id, agentId: f.agent.id, threadRootId: run?.threadRootId }]);

  browser = false;
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev quais issues estão abertas?",
  });
  await drainOutbox(f.db, f.handlers);
  expect(f.provider.calls).toHaveLength(2);
  expect(warmed).toHaveLength(1);
});

test("only a standalone two-record comparison can defer unrelated writing tools", () => {
  for (const t of [
    "@dev Compare os portões e cais de OT-4398 e OT-6317.",
    "Compare as quantidades disponíveis de LT-3109 e LT-3181.",
    "Compare the dates for PO-0123 and PO-4578",
    "Compara los precios de PK-5390 y PK-5109.",
    "Compare AB-123 with ZX-345.",
  ])
    expect(comparesRecords(t)).toBe(true);
  for (const t of [
    "Compare o status dos PR-1847 e PR-4503.",
    "Compare as branches GH-100 e GH-241.",
    "Compare as faturas AB-123 e CD-125.",
    "Compare and send the prices for BA-123 and BA-456.",
    "Compare os preços de OT-314 e OT-315 e envie por email.",
    "Compare as opções.",
    "Compare AA-123 com aa-123.",
    "Compare e monitore os saldos de AA-123 e BB-456.",
    "Compare todas as entregas de AA-123 e BB-456.",
    "Compare os dois relatórios e publique AB-123 e CD-125.",
    "Compare AA-345 e AA-346. Abra uma tarefa.",
    "Compare o código de AB-123 e AB-124.",
    "Compare AB-123 and @user.",
    "Compare arquivos de AA-123 e BB-456.",
  ])
    expect(comparesRecords(t)).toBe(false);
});
