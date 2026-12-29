import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { createToolGateway, invokeToolForRun, postPersonMessage } from "../src";
import { transcriptKeys } from "../src/authority";
import {
  absorbBrowserCall,
  absorbToolData,
  BROWSER_TRAIL_MAX,
  countComputerTurn,
  mergeToolEffects,
  storedTranscript,
  type ToolSideEffects,
  takeBridgeResult,
} from "../src/run-tools";
import { setupEach } from "./fixtures";
import { forAll } from "./generate";

const setup = setupEach(afterEach);

describe("files a run's tools leave for its reply", () => {
  test("66c42e4280 61c7a0c6eb partial bridge deliveries preserve card order, versions and already posted media", () => {
    forAll(1000, (g) => {
      const calls = g.list(60, (index) => {
        const id = g.pick(["__proto__", "a", "b", "c", String(index)]);
        const artifact = { id, version: g.int(1, 4), title: String(index) };
        const generation = { id, kind: g.pick(["image", "video"] as const), aspect: g.pick(["1:1", "16:9"]) };
        return { artifact, generation, generationPosted: g.bool() };
      });
      const reply: ToolSideEffects = {};
      let batch: ToolSideEffects = {};
      const deliver = () => {
        const saved = structuredClone(batch);
        mergeToolEffects(reply, batch);
        mergeToolEffects(reply, batch);
        expect(batch).toEqual(saved);
        batch = {};
      };
      for (const call of calls) {
        absorbToolData(batch, call);
        if (g.bool(0.2)) deliver();
      }
      deliver();
      const shown = calls.filter((c) => !c.generationPosted);
      const groups = [...new Set(shown.map((c) => c.artifact.id))].map((id) =>
        shown.filter((c) => c.artifact.id === id),
      );
      expect(reply.generations ?? []).toEqual(groups.map((group) => group.reduce((first) => first).generation));
      expect(reply.artifacts ?? []).toEqual(
        groups.map((group) => group.reduce((a, b) => (a.artifact.version > b.artifact.version ? a : b)).artifact),
      );
    });
  });

  test("the bridge keeps pending generations in order, even when it has no completed files", () => {
    const first = { id: "g1", kind: "video", aspect: "16:9" } as const;
    const second = { id: "g2", kind: "image", aspect: "1:1" } as const;
    const bridge: ToolSideEffects = {};
    const reply: ToolSideEffects = {};
    for (const generation of [first, second, first]) {
      const call: ToolSideEffects = {};
      absorbToolData(call, { generation });
      mergeToolEffects(bridge, call);
    }
    mergeToolEffects(reply, bridge);
    expect(reply.generations).toEqual([first, second]);
  });

  test("the same file twice (kept by the bridge and taken again, or saved again) is one card, newest version", () => {
    const t: ToolSideEffects = {};
    absorbToolData(t, { artifact: { id: "a", version: 1, title: "plan.md" } });
    mergeToolEffects(t, { artifacts: [{ id: "a", version: 1, title: "plan.md" }] });
    mergeToolEffects(t, { artifacts: [{ id: "b", version: 1, title: "chart.png" }] });
    // Renamed with its new version: the card and the agent's context read the newest title.
    absorbToolData(t, { artifact: { id: "a", version: 2, title: "launch plan.md" } });
    expect(t.artifacts).toEqual([
      { id: "a", version: 2, title: "launch plan.md" },
      { id: "b", version: 1, title: "chart.png" },
    ]);
  });

  test("a46ecf0199 0b09fcde63 concurrent takes consume each call and its exact effects once across stale saves", async () => {
    const fx = await setup();
    const trigger = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "make the QR screenshot",
    });
    const generation = {
      kind: "image" as const,
      model: "test",
      quality: null,
      aspect: null,
      seconds: null,
      credits: 2,
      createdAt: new Date().toISOString(),
    };
    const kept = { artifacts: [{ id: "file-1", version: 1, title: "qr.png", generation }] };
    const [run] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        startedAt: new Date(),
      })
      .returning();
    if (!run) throw new Error("no run");
    const save = (t: object) =>
      fx.db
        .update(schema.agentRuns)
        .set({ transcript: storedTranscript(t) })
        .where(eq(schema.agentRuns.id, run.id));
    const stored = async () =>
      (await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id)))[0]?.transcript as Record<
        string,
        unknown
      >;
    const grant = { by: fx.owner.id, at: generation.createdAt };
    for (const calls of [0, 1, 37]) {
      for (const effects of [kept, null]) {
        const bridge = { ...(effects && { bridgeEffects: effects }), ...(calls && { bridgeCalls: calls }) };
        await fx.db
          .update(schema.agentRuns)
          .set({ transcript: { ...bridge, usageGrant: grant } })
          .where(eq(schema.agentRuns.id, run.id));
        const snapshot = { messages: [{ role: "user", content: "x" }], postedUpTo: calls };
        await save(snapshot);
        expect(await stored()).toEqual({ ...snapshot, ...bridge, usageGrant: grant });
        const stale = { ...snapshot, bridgeEffects: kept, bridgeCalls: 42, postedUpTo: calls + 1 };
        const { result, queries } = await countQueries(() =>
          Promise.all([
            takeBridgeResult(fx.db, run.id),
            takeBridgeResult(fx.db, run.id),
            takeBridgeResult(fx.db, run.id),
            save(stale),
          ] as const),
        );
        const [first, second, third] = result;
        const taken = [first, second, third].filter((r) => r.calls || r.effects);
        expect(taken).toEqual(calls || effects ? [{ effects, calls }] : []);
        expect(await stored()).toEqual({ ...snapshot, usageGrant: grant, postedUpTo: calls + 1 });
        await save(stale);
        expect(await takeBridgeResult(fx.db, run.id)).toEqual({ effects: null, calls: 0 });
        expect(queries).toBe(4);
      }
    }
  });
});

test("concurrent bridge calls keep the history in Postgres and leave each count and file exactly once", async () => {
  const f = await setup();
  const { db, pubsub, owner, org, general, agent } = f;
  const trigger = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, { body: "read the orders" });
  const history = {
    messages: [{ role: "user", content: "order ".repeat(20_000) }],
    usageGrant: { by: owner.id },
    toolGroups: [],
    answerCatalog: true,
  };
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      transcript: history,
    })
    .returning();
  if (!run) throw Error("missing run");
  await db.update(schema.agents).set({ cliSession: true }).where(eq(schema.agents.id, agent.id));
  const tools = createToolGateway({
    sources: [
      {
        name: "test",
        tools: async () => [
          {
            name: "read_order",
            scope: "",
            description: "Read order details.",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
            execute: async ({ id }) => ({
              content: String(id),
              isError: id === "missing",
              ...(String(id).startsWith("file") ? { data: { artifact: { id, title: id, version: 1 } } } : {}),
            }),
          },
        ],
      },
    ],
  });
  const identity = { orgId: org.id, agentId: agent.id, runId: run.id, machineId: "" };
  const call = (name: string, input: Record<string, unknown>) =>
    invokeToolForRun({ db, tools }, identity, { id: crypto.randomUUID(), name, input });
  const stored = async () =>
    (
      await db.select({ t: schema.agentRuns.transcript }).from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id))
    )[0]?.t;
  const ids = ["fileA", "1", "2", "fileB", "missing", "3"];
  const discovery = await statementsDuring(async () => {
    expect((await call("tool_search", { query: "order" })).result.content).toContain("read_order");
    expect((await call("tool_describe", { name: "read_order" })).result.content).toContain("inputSchema");
  });
  expect(discovery.filter((s) => s.includes('from "agent_runs" left join "messages"'))).toHaveLength(2);
  const statements = await statementsDuring(async () => {
    const results = await Promise.all(ids.map((id) => call("read_order", { id })));
    expect(results.filter((r) => r.result.isError)).toHaveLength(1);
    const receipts = await Promise.all([takeBridgeResult(db, run.id), takeBridgeResult(db, run.id)]);
    expect(receipts.map((r) => r.calls).sort()).toEqual([0, ids.length]);
    expect(receipts.flatMap((r) => r.effects?.artifacts?.map((a) => a.id) ?? []).sort()).toEqual(["fileA", "fileB"]);
  });
  for (const statement of [...discovery, ...statements]) {
    expect(statement).not.toMatch(/(?:select |, )(?:"agent_runs"\.)?"transcript"(?:,| from)/);
    expect(statement).not.toMatch(/set "transcript" = \$\d/);
  }
  expect(await stored()).toEqual(history);
  await call("read_order", { id: "fileC" });
  const sql = await statementsDuring(async () => {
    const counted = await countComputerTurn(db, run.id);
    expect(counted?.state.turns).toBe(run.turns + 1);
    expect(counted?.state).not.toHaveProperty("transcript");
    expect(counted?.bridge).toMatchObject({ calls: 1, effects: { artifacts: [{ id: "fileC" }] } });
  });
  expect(sql).toHaveLength(1);
  expect(sql[0]?.split(" returning ")[1]).not.toContain('"transcript"');
  expect(await stored()).toEqual(history);
  for (const key of ["fileD", "fileE"]) {
    await call("read_order", { id: key });
    const tasks = [() => countComputerTurn(db, run.id).then((r) => r?.bridge), () => takeBridgeResult(db, run.id)];
    const taken = await Promise.all((key === "fileD" ? tasks : tasks.reverse()).map((fn) => fn()));
    expect(taken.map((r) => r?.calls).sort()).toEqual([0, 1]);
    expect(taken.flatMap((r) => r?.effects?.artifacts?.map((a) => a.id) ?? [])).toEqual([key]);
    expect(await stored()).toEqual(history);
  }
  await db.update(schema.agentRuns).set({ transcript: null }).where(eq(schema.agentRuns.id, run.id));
  await call("read_order", { id: "fileC" });
  await call("read_order", { id: "1" });
  expect(await takeBridgeResult(db, run.id)).toEqual({ effects: null, calls: 0 });
  const last = await countComputerTurn(db, run.id);
  expect(last?.state.turns).toBe(run.turns + 4);
  expect(last?.bridge).toEqual({ effects: null, calls: 0 });
  expect(await stored()).toBeNull();
  expect(await countComputerTurn(db, crypto.randomUUID())).toBeUndefined();
});

describe("where the agent browsed, for the card after the run", () => {
  const at = new Date("2026-10-20T21:10:00.000Z");

  test("browser calls are kept with the site of an open (no query string); other tools are not", () => {
    const t: ToolSideEffects = {};
    const url = "https://www.airbnb.com.br/rooms/1?token=x";
    absorbBrowserCall(t, { name: "browser_open", input: { url } }, false, at);
    absorbBrowserCall(t, { name: "mcp__agentes__browser_click", input: { ref: "e2" } }, true, at);
    absorbBrowserCall(t, { name: "read_file", input: { path: "a.md" } }, false, at);
    expect(t.browser).toEqual([
      { tool: "browser_open", detail: "www.airbnb.com.br/rooms/1", at: at.toISOString() },
      { tool: "browser_click", at: at.toISOString(), failed: true },
    ]);
  });

  test("the bridge's calls join the loop's, and only the latest ones are kept", () => {
    const t: ToolSideEffects = {};
    absorbBrowserCall(t, { name: "browser_read", input: {} }, false, at);
    mergeToolEffects(t, {
      browser: Array.from({ length: BROWSER_TRAIL_MAX }, () => ({ tool: "browser_click", at: at.toISOString() })),
    });
    expect(t.browser).toHaveLength(BROWSER_TRAIL_MAX);
    expect(t.browser?.every((s) => s.tool === "browser_click")).toBe(true);
  });
});

test("large and inline transcript projections return exactly the requested fields with their original JSON types", async () => {
  const f = await setup();
  const { db, pubsub, owner, org, general, agent } = f;
  const m = await postPersonMessage({ db, pubsub }, owner.id, org.id, general.id, { body: "get the saved order" });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: m.id,
      triggerMessageId: m.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw Error("no run");
  const cases = [
    null,
    {
      pending: null,
      flag: false,
      recordKey: "EQ-5234",
      items: [true, [], null, { x: "42" }],
      nested: { ids: [], body: "abc" },
    },
    { pending: { calls: [{ id: "id" }] }, flag: 0, recordKey: "null", items: ["true"], nested: null },
    { pending: {}, flag: "false", recordKey: "543", items: [], nested: { list: [1, 2], "a.b": "abc" } },
  ];
  const keys = ["pending", "flag", "recordKey", "items", "nested", "missing"];
  const projections = [
    keys,
    keys.slice(0, 2),
    ["missing"],
    ["recordKey", "recordKey"],
    ["x", "a.b"],
    ["x", 'a"b'],
    ["flag", "r".repeat(75)],
  ];
  const large = Array.from({ length: 2600 }, (_, i) => `entry-${i}=${i * i + 981}`).join("\n");
  for (const fields of cases)
    for (const text of ["x", large]) {
      const transcript = fields ? { ...fields, "a.b": 123, 'a"b': true, messages: [text] } : null;
      await db.update(schema.agentRuns).set({ transcript }).where(eq(schema.agentRuns.id, run.id));
      for (const names of projections) {
        const [row] = await db
          .select({
            record: transcriptKeys(...names),
            bytes: sql<number>`pg_column_size(${schema.agentRuns.transcript})`,
          })
          .from(schema.agentRuns)
          .where(eq(schema.agentRuns.id, run.id));
        if (transcript) expect(Number(row?.bytes) >= 2000).toBe(text === large);
        const entries = Object.entries(transcript ?? {});
        expect(row?.record).toEqual(
          Object.fromEntries(names.map((k) => [k, entries.find(([name]) => name === k)?.[1] ?? null])),
        );
      }
    }
});
