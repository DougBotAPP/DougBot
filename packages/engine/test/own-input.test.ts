import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  createArtifact,
  createPortalToolSource,
  drainOutbox,
  executeToolForRun,
  getArtifact,
  grantScopes,
  receiveMachineUpload,
  saveSkill,
  setAgentSkills,
  type ToolContext,
  type ToolSource,
} from "../src";
import { madeWhole, SHORT_LINES, stepsOf } from "../src/tools/own-input";
import { type Fixture, setup } from "./fixtures";
import { connectedComputer, pairMachine } from "./machine-fixtures";
import { runContext } from "./mail-fixtures";
import { everywhere } from "./portals";
import { agentRunRow, channelRoutine, fire, messagesIn, routineRunRow } from "./routine-fixtures";

// A call of our own tools that only misses a formality runs at once, and its answer says what was put right
// (docs/adr/0015-tool-gateway-and-approvals.md, addendum of 2026-12-24).

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const text = { type: "string" };
const tool = (name: string, properties: Record<string, unknown>, required: string[] = []) => ({
  name,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});
const call = async (ctx: ToolContext, name: string, input: Record<string, unknown>) => {
  const out = await f.tools?.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (out?.type !== "result") throw new Error(`not a result: ${out?.type}`);
  return out.output;
};
const DRIVE = ["drive:read", "drive:write"].map((scope) => ({ connectionId: null, scope }));

describe("what is sure", () => {
  const board = tool("portal_board", { client: text, card: text, posted: { type: "boolean" } });

  test("a reading tool answers without a field it lacks, and says what that changes", () => {
    const listing = tool("list_artifacts", { query: text, folder: text });
    expect(madeWhole(listing, true, { limit: 10 })).toEqual({
      input: {},
      said: ["list_artifacts has no `limit`: left out."],
    });
    // A filter left out changes what the answer means, so the agent is told in so many words.
    const filtered = madeWhole(board, true, { client: "aurora", query: "reels" });
    expect(filtered?.input).toEqual({ client: "aurora" });
    expect(filtered?.said.join(" ")).toContain("NOT filtered by it");
    expect(filtered?.said.join(" ")).toContain("`client`, `card`, `posted`");
    expect(madeWhole(listing, true, { query: "contrato", includeDrafts: true, sortBy: "date" })?.input).toEqual({
      query: "contrato",
    });
  });

  test("never one that says what to read, nor a filter that was all the call had", () => {
    for (const input of [
      { client: "aurora", channel: "#vendas" },
      { client: "aurora", id: "c-1" },
      { client: "aurora", page: 2 },
      { query: "reels" },
      { query: "reels", posted: true },
      { query: "reels", limit: 5 },
    ])
      expect(madeWhole(board, true, input)).toBeNull();
    // A tool that acts takes every word it was given, or none.
    expect(
      madeWhole(tool("send_dm", { person: text, text }), false, { person: "Ana", text: "Oi", limit: 1 }),
    ).toBeNull();
  });

  test("more than the most a reading tool gives is the most", () => {
    const search = tool("search_context", { query: text, limit: { type: "integer", minimum: 1, maximum: 20 } }, [
      "query",
    ]);
    expect(madeWhole(search, true, { query: "prazo", limit: 50 })).toEqual({
      input: { query: "prazo", limit: 20 },
      said: ["`limit` went as 20, the most search_context takes."],
    });
    expect(madeWhole(search, true, { query: "prazo", limit: "80" })?.input).toEqual({ query: "prazo", limit: 20 });
    expect(madeWhole(search, true, { query: "prazo", limit: 0 })).toBeNull();
    expect(madeWhole(search, true, { limit: 50 })).toBeNull();
    // An amount of a tool that acts is never touched.
    expect(madeWhole(tool("pay", { cents: { type: "integer", maximum: 100 } }), false, { cents: 500 })).toBeNull();
  });

  test("a short line a little too long ends at its last sentence, or at a word", () => {
    const say = tool("say_now", { text: { type: "string", minLength: 1, maxLength: 60 } }, ["text"]);
    const two = madeWhole(say, false, {
      text: "Vou abrir os três relatórios agora. Começo pelo de vendas, que é o maior.",
    });
    expect(two?.input).toEqual({ text: "Vou abrir os três relatórios agora." });
    expect(two?.said).toEqual([
      '`text` was over its 60 characters and went shortened, ending in "Vou abrir os três relatórios agora.".',
    ]);
    const one = madeWhole(say, false, {
      text: "Vou abrir os relatórios de vendas de janeiro, fevereiro e março deste ano",
    });
    expect(String(one?.input.text).length).toBeLessThanOrEqual(60);
    expect(one?.input).toEqual({ text: "Vou abrir os relatórios de vendas de janeiro, fevereiro e…" });
    // A number is never cut in two as if its point ended a sentence.
    const money = madeWhole(say, false, { text: `Fechei o mês em ${"R$ 1.234.567,89 ".repeat(4)}` });
    expect(String(money?.input.text)).toEndWith("…");
    // What a person asked for is the agent's to rewrite.
    expect(
      madeWhole(tool("send_dm", { text: { type: "string", maxLength: 10 } }), false, { text: "x".repeat(20) }),
    ).toBeNull();
  });

  test("a card's action comes from the rest of the call, and none takes a card away", () => {
    const card = tool(
      "portal_card",
      {
        action: { enum: ["create", "update", "delete", "read"] },
        card: text,
        client: text,
        note: text,
        add_files: { type: "array", items: text },
      },
      ["action"],
    );
    const action = (input: Record<string, unknown>) => madeWhole(card, false, input)?.input.action ?? null;
    expect(action({ card: "c-1" })).toBe("read");
    expect(action({ card: "c-1", client: "aurora" })).toBe("read");
    expect(action({ card: "c-1", action: "get" })).toBe("read");
    expect(action({ card: "c-1", note: "Trocar a capa" })).toBe("update");
    expect(action({ card: "c-1", action: "add_files", add_files: ["a"] })).toBe("update");
    expect(action({ card: "c-1", action: "edit", note: "Trocar a capa" })).toBe("update");
    for (const word of ["remove", "archive", "trash", "duplicate"]) {
      expect(action({ card: "c-1", action: word })).toBeNull();
      expect(action({ card: "c-1", action: word, note: "x" })).toBeNull();
    }
    // Asked to look, with something to change: not sure, so the agent says.
    expect(action({ card: "c-1", action: "get", note: "x" })).toBeNull();
    expect(action({ client: "aurora", note: "x" })).toBeNull();
  });
});

describe("through the gateway", () => {
  test("a list asked with a limit it doesn't take is answered in the same call", async () => {
    f = await setup({ artifactTools: true });
    await grantScopes(f.db, f.org.id, f.agent.id, DRIVE);
    const ctx = await runContext(f);
    await createArtifact(f.artifactDeps, { type: "agent", agentId: f.agent.id, channelId: ctx.channelId }, f.org.id, {
      title: "Plano de janeiro",
      content: { kind: "document", markdown: "# Plano" },
    });
    const out = await call(ctx, "list_artifacts", { query: "Plano", limit: 10 });
    expect(out.isError).toBeFalsy();
    expect(out.content).toStartWith("About your call: list_artifacts has no `limit`: left out.");
    expect(out.content).toContain("Plano de janeiro");
    // The step keeps the call as the agent made it, and the answer it got.
    const steps = await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, ctx.runId));
    expect(steps.find((s) => s.kind === "tool_call")?.data).toMatchObject({ input: { query: "Plano", limit: 10 } });
    // A call with nothing to put right is answered as always.
    expect((await call(ctx, "list_artifacts", { query: "Plano" })).content).not.toContain("About your call");
  });

  test("a CLI session's call gets the same", async () => {
    f = await setup({ artifactTools: true, machines: true });
    await grantScopes(f.db, f.org.id, f.agent.id, DRIVE);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "Notebook",
      exec: true,
    });
    await f.db
      .update(schema.agents)
      .set({ machineId: paired.machineId, brain: "claude_code", cliSession: true })
      .where(eq(schema.agents.id, f.agent.id));
    const ctx = await runContext(f);
    await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, ctx.runId));
    const out = await executeToolForRun(
      f.jobDeps,
      { orgId: f.org.id, agentId: f.agent.id, runId: ctx.runId, machineId: paired.machineId },
      { id: `tu_${crypto.randomUUID()}`, name: "list_artifacts", input: { limit: 10 } },
    );
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain("list_artifacts has no `limit`");
  });

  test("a how-to is saved from the names agents give its fields, with its title as the key", async () => {
    f = await setup({ contextTools: true });
    const ctx = await runContext(f);
    const first = await call(ctx, "save_how_to", {
      title: "Exportar o relatório de vendas",
      content: "Abrir a planilha, filtrar o mês e exportar como PDF.",
    });
    expect(first.isError).toBeFalsy();
    expect(first.content).toContain("the title stands for it");
    // The same title is the same method: it replaces the one before, never a second one.
    const again = await call(ctx, "save_how_to", {
      title: "Exportar o relatório de vendas",
      how_to: "Baixar o CSV do painel, conferir o total com o financeiro e salvar com a data no nome.",
    });
    expect(again.isError).toBeFalsy();
    const kept = await f.db
      .select()
      .from(schema.contextItems)
      .where(and(eq(schema.contextItems.orgId, f.org.id), eq(schema.contextItems.status, "active")));
    expect(kept.map((k) => k.content)).toEqual([
      "Baixar o CSV do painel, conferir o total com o financeiro e salvar com a data no nome.",
    ]);
  });

  test("a command whose time came as text runs", async () => {
    f = await setup({ machines: true });
    const seen: { command: string; timeoutMs?: number }[] = [];
    await connectedComputer(f, {
      exec: (req) => {
        seen.push(req as never);
        return { exitCode: 0, stdout: "feito", stderr: "" };
      },
    });
    const ctx = await runContext(f);
    const out = await call(ctx, "run_code", { language: "bash", code: "echo oi", timeout_seconds: "45" });
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain("feito");
    // Nothing was left out or cut, so there is nothing to tell.
    expect(out.content).not.toContain("About your call");
    expect(JSON.stringify(seen)).toContain("45");
  });

  test("a card named with nothing else is read, and with something to change is changed", async () => {
    const portal = createFakeApprovalPortal();
    f = await setup({
      toolSources: [
        {
          name: "portal",
          tools: (ctx) => createPortalToolSource({ portal: everywhere(portal), artifacts: f.artifactDeps }).tools(ctx),
        },
      ],
    });
    const { id } = await portal.createCard("aurora", { title: "Capa do reel" } as never);
    const ctx = await runContext(f);
    const read = await call(ctx, "portal_card", { card: id });
    expect(read.isError).toBeFalsy();
    expect(read.content).toStartWith('About your call: It went as `action` "read".');
    expect(read.content).toContain("Capa do reel");
    const changed = await call(ctx, "portal_card", { card: id, title: "Capa do reel de janeiro" });
    expect(changed.isError).toBeFalsy();
    expect((await portal.cards()).map((c) => c.title)).toEqual(["Capa do reel de janeiro"]);
    // Taking it away is always said in full.
    expect(await call(ctx, "portal_card", { card: id, action: "remove" })).toMatchObject({ isError: true });
    expect(await portal.cards()).toHaveLength(1);
  });

  test("what deletes, and what an outside tool takes, is refused as before", async () => {
    const outside: ToolSource = {
      name: "crm",
      tools: async () => [
        {
          name: "list_deals",
          description: "Deals",
          scope: "custom:crm:read",
          connectionId: crypto.randomUUID(),
          inputSchema: { type: "object", properties: { stage: text }, additionalProperties: false },
          execute: async () => ({ content: "deals" }),
        },
      ],
    };
    f = await setup({ artifactTools: true, toolSources: [outside] });
    await grantScopes(f.db, f.org.id, f.agent.id, DRIVE);
    const ctx = await runContext(f);
    const trash = await call(ctx, "trash_artifacts", { artifact_ids: [crypto.randomUUID()] });
    expect(trash).toMatchObject({ isError: true, data: { code: "tool.invalid_input" } });
    const deals = await call(ctx, "list_deals", { limit: 5 });
    expect(deals.isError).toBe(true);
    expect(deals.content).not.toContain("About your call");
  });
});

describe("a routine that speaks only with news", () => {
  const ALERT = { key: "budget", title: "A verba da campanha acaba amanhã", text: "Restam R$ 120." };
  const REPORT = { headline: "3 campanhas no ar, 1 no limite.", checked: ["Aurora: R$ 380 de R$ 500"] };

  /** One firing of a routine that hands off `input`; how many times the model was asked, and what it was answered. */
  async function handsOff(
    input: Record<string, unknown>,
    how: { always?: boolean; trigger?: "schedule" | "manual" } = {},
  ) {
    const requests: ModelRequest[] = [];
    f = await setup({
      handOff: true,
      reply: (req) => {
        requests.push(req);
        const said = JSON.stringify(req.messages);
        if (said.includes("Nothing was posted in the chat")) return { chunks: [""] };
        // Refused: it hands off the alerts alone, as it did in production.
        const again = said.includes("go with a `message`");
        const { report: _report, ...alone } = input;
        return { chunks: [], toolUses: [{ name: "hand_off", input: again ? alone : input }] };
      },
    });
    const routine = await channelRoutine(f, {
      name: "Verba das campanhas",
      ...(how.always ? { report: "always" } : {}),
    });
    const run = await fire(f, routine.id, new Date(), how.trigger ?? "schedule");
    await drainOutbox(f.db, f.handlers);
    const results = await f.db
      .select({ data: schema.agentRunSteps.data })
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.agentRunId ?? ""), eq(schema.agentRunSteps.kind, "tool_result")))
      .orderBy(schema.agentRunSteps.seq);
    return { requests, run: await routineRunRow(f, run.id), results: results.map((r) => r.data) };
  }

  test("hands off its alerts with a report and no message at once: nothing posted, what it found kept", async () => {
    const { requests, run, results } = await handsOff({ alerts: [ALERT], report: REPORT });
    // One call and the closing turn: never a refusal and the same alerts again.
    expect(requests).toHaveLength(2);
    expect(results).toHaveLength(1);
    expect(results[0]?.isError).toBeFalsy();
    expect(String(results[0]?.content)).toContain("1 alert open on their Início");
    expect(String(results[0]?.content)).toContain("say in your record what it said");
    expect(await messagesIn(f, f.general.id)).toEqual([]);
    const [alert] = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.kind, "routine_alert"));
    expect(alert?.latest).toMatchObject({ title: ALERT.title });
    // It closed with no words of its own, so its record is what it handed off, for the next run to read.
    expect(run.status).toBe("reported");
    expect(run.summary).toContain(ALERT.title);
    expect(run.summary).toContain(REPORT.headline);
    expect(run.summary).toContain(REPORT.checked[0] ?? "");
  });

  test("asked for by hand, or due every time, its people wait for a message: said, not dropped", async () => {
    for (const how of [{ trigger: "manual" as const }, { always: true }]) {
      const { results } = await handsOff({ alerts: [ALERT], report: REPORT }, how);
      expect(results[0]).toMatchObject({ isError: true });
      expect(String(results[0]?.content)).toContain("add the message");
      // The retry sends alerts alone. Reading it before the refusal hides the missing message.
      expect(results).toHaveLength(2);
      expect(results[1]).toMatchObject({ isError: false, data: { handedOff: { alerts: 1 } } });
      await f.close();
    }
  });

  test("what only goes with a message still needs one", async () => {
    const { results } = await handsOff({
      alerts: [ALERT],
      proposals: [{ kind: "create_task", title: "Pedir mais verba" }],
    });
    expect(results[0]).toMatchObject({ isError: true });
  });

  test("an alert a few words too long goes shortened, never refused", async () => {
    const text = `Restam R$ 120 na campanha da Aurora. ${"Ela para de rodar se ninguém aprovar mais verba até as 18h. ".repeat(6)}`;
    const { results, requests } = await handsOff({ alerts: [{ ...ALERT, text }] });
    expect(requests).toHaveLength(2);
    expect(results[0]?.isError).toBeFalsy();
    const [alert] = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.kind, "routine_alert"));
    const shown = String((alert?.latest as { text?: string } | undefined)?.text);
    expect(shown.length).toBeLessThanOrEqual(280);
    // Whole sentences, the first of them whole.
    expect(shown).toStartWith("Restam R$ 120 na campanha da Aurora.");
    expect(shown).toEndWith("até as 18h.");
  });
});

describe("a routine that asks for the day's work", () => {
  test("reads the work of whoever set it up, and says whose it is", async () => {
    let portal: ReturnType<typeof createFakeApprovalPortal> | undefined;
    f = await setup({
      handOff: true,
      toolSources: [
        {
          name: "portal",
          tools: async (ctx) =>
            createPortalToolSource({ portal: everywhere(portal ?? null), artifacts: f.artifactDeps }).tools(ctx),
        },
      ],
    });
    portal = createFakeApprovalPortal({ cards: [] });
    await portal.createCard("aurora", { title: "Capa do reel de janeiro", members: [f.owner.id] } as never);
    const fired = await fire(f, (await channelRoutine(f)).id, new Date(), "schedule");
    const run = await agentRunRow(f, fired.agentRunId);
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: run.agentId,
      runId: run.id,
      channelId: run.channelId,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
      background: true,
    };
    const out = await call(ctx, "portal_work", {});
    expect(out.isError).toBeFalsy();
    expect(out.content).toStartWith("No `member` was given, so this is ana's work: they set this routine up.");
    expect(out.content).toContain("Capa do reel de janeiro");
    // Someone who left is nobody to guess: it says which name to give, as before.
    await f.db.delete(schema.organizationMembers).where(eq(schema.organizationMembers.userId, f.owner.id));
    expect(await call(ctx, "portal_work", {})).toMatchObject({ isError: true });
  });
});

describe("a skill asked for by another spelling of its name", () => {
  async function withSkills(names: string[]) {
    f = await setup({ skillTools: true });
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: null, scope: "skills:read" })
      .onConflictDoNothing();
    const deps = { db: f.db, blobs: f.artifactDeps.blobs };
    const made = [];
    for (const name of names)
      made.push(
        await saveSkill(deps, f.owner.id, f.org.id, {
          name,
          description: `Como fazer ${name}.`,
          body: `Passos de ${name}.`,
          metadata: {},
          source: "manual",
        }),
      );
    await setAgentSkills(
      f.db,
      f.owner.id,
      f.org.id,
      f.agent.id,
      made.map((s) => ({ skillId: s.id, enabled: true })),
    );
    return runContext(f);
  }

  test("is found by the words it says: capitals, accents, separators, its folder or its file", async () => {
    const ctx = await withSkills(["relatorio-de-vendas", "capa-de-reel"]);
    for (const name of [
      "relatorio-de-vendas",
      "Relatório de Vendas",
      "relatorio_de_vendas",
      "skills/relatorio-de-vendas/SKILL.md",
      "aurora:relatorio-de-vendas",
      "relatorio-de-vendas.md",
    ]) {
      const out = await call(ctx, "load_skill", { name });
      expect(out.isError).toBeFalsy();
      // Its own name, so the next call uses it.
      expect(out.content).toStartWith('Skill "relatorio-de-vendas" (v1) loaded.');
      expect(out.content).toContain("Passos de relatorio-de-vendas.");
    }
    // Built-in knowledge the same way.
    expect((await call(ctx, "load_skill", { name: "Web Scraping" })).content).toContain(
      'Built-in knowledge "web-scraping"',
    );
  });

  test("never another one: fewer words, a word more, or one that isn't on are not it", async () => {
    const ctx = await withSkills(["relatorio-de-vendas", "relatorio-de-vendas-mensal"]);
    for (const name of ["relatorio", "vendas", "relatorio-de-vendas-semanal", "relatorio-de-compras", "---"])
      expect(await call(ctx, "load_skill", { name })).toMatchObject({ isError: true });
    await f.db.update(schema.agentSkills).set({ enabled: false });
    expect(await call(ctx, "load_skill", { name: "Relatório de Vendas" })).toMatchObject({ isError: true });
  });
});

describe("a picture sent again", () => {
  const PNG = new TextEncoder().encode("\x89PNG capa");

  test("over the one before, goes as a file of its own, and the answer says the first is still there", async () => {
    f = await setup({ machines: true, artifactTools: true });
    let machineId = "";
    const computer = await connectedComputer(f, {
      async push(req, bytes, name) {
        await receiveMachineUpload(
          { db: f.db, artifacts: f.artifactDeps, pubsub: f.pubsub },
          {
            uploadId: req.uploadId,
            machineId,
            name,
            contentType: "",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            body: bytes,
          },
        );
      },
    });
    machineId = computer.paired.machineId;
    await grantScopes(f.db, f.org.id, f.agent.id, DRIVE);
    computer.runner.files.set("capa.png", PNG);
    computer.runner.files.set("capa-nova.png", new TextEncoder().encode("\x89PNG capa nova"));
    computer.runner.files.set("relatorio.pdf", new TextEncoder().encode("%PDF-1.4 um"));
    const ctx = await runContext(f);
    const idOf = (content: string) => /artifact ([0-9a-f-]{36})/.exec(content)?.[1] ?? "";
    const first = idOf((await call(ctx, "upload_file", { path: "capa.png" })).content);
    const again = await call(ctx, "upload_file", { path: "capa-nova.png", artifact_id: first });
    expect(again.isError).toBeFalsy();
    expect(idOf(again.content)).not.toBe(first);
    expect(again.content).toContain(`so this is a new file: ${first} is still there as it was`);
    const actor = { type: "agent" as const, agentId: f.agent.id, channelId: ctx.channelId };
    expect((await getArtifact(f.artifactDeps, actor, f.org.id, first)).version).toBe(1);
    // A document keeps versions, as before.
    const report = idOf((await call(ctx, "upload_file", { path: "relatorio.pdf" })).content);
    computer.runner.files.set("relatorio.pdf", new TextEncoder().encode("%PDF-1.4 dois"));
    const next = await call(ctx, "upload_file", { path: "relatorio.pdf", artifact_id: report });
    expect(next.content).toContain(`artifact ${report}, version 2`);
  });
});

test("every line the server may shorten is a text the real tool limits, and none is what a person asked for", async () => {
  f = await setup({
    machines: true,
    artifactTools: true,
    contextTools: true,
    skillTools: true,
    handOff: true,
    sayNow: true,
    workTools: true,
  });
  await connectedComputer(f);
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "*" }]);
  const talk = await runContext(f);
  const fired = await agentRunRow(f, (await fire(f, (await channelRoutine(f)).id, new Date(), "schedule")).agentRunId);
  const routine: ToolContext = {
    db: f.db,
    orgId: f.org.id,
    agentId: fired.agentId,
    runId: fired.id,
    channelId: fired.channelId,
    threadRootId: fired.threadRootId,
    triggerMessageId: fired.triggerMessageId,
    background: true,
  };
  const real = [...((await f.tools?.granted(talk)) ?? []), ...((await f.tools?.granted(routine)) ?? [])];
  const limitAt = (schema: Record<string, unknown> | undefined, [step, ...rest]: string[]): unknown =>
    step === undefined
      ? schema?.maxLength
      : limitAt(
          (step === "[]" ? schema?.items : (schema?.properties as Record<string, unknown> | undefined)?.[step]) as
            | Record<string, unknown>
            | undefined,
          rest,
        );
  for (const [name, paths] of Object.entries(SHORT_LINES)) {
    const listed = real.find((t) => t.name === name);
    for (const path of paths)
      expect(`${name} ${path} ${typeof limitAt(listed?.inputSchema, stepsOf(path))}`).toBe(`${name} ${path} number`);
    expect(paths).not.toContain("message");
    expect(paths).not.toContain("body");
  }
});
