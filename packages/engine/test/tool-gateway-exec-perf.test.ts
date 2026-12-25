import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  ALL_TOOLS,
  type BrainTool,
  bridgeToolsFor,
  createToolGateway,
  enableCaches,
  grantScopes,
  type JsonSchema,
  setDougTeamTexts,
  type ToolContext,
  type ToolDefinition,
  type ToolSource,
} from "../src";
import { listedSchema, mcpListing } from "../src/cli-session/weight";
import { toolInputSchema, usableTools } from "../src/connectors/tool-schema";
import { copiesHouseMaterial, createHouseMaterialScanner, houseInstructions } from "../src/doug-team/protected";
import { pgSafeJson, pgSafeStringify, pgSafeText } from "../src/format";
import { AGENT_RUN_META_COLUMNS } from "../src/runs";
import { apiToolSchema, closestTool } from "../src/tools/directory";
import { withWhy } from "../src/tools/run-policy";
import { toBrainSchema } from "../src/tools/schema-compat";
import { TEST_DOUG_TEAM_TEXTS } from "./doug-team-texts";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const emptySchema: JsonSchema = { type: "object", properties: {}, additionalProperties: false };

function makeTool(
  name: string,
  opts: Partial<Pick<ToolDefinition, "scope" | "connectionId" | "description" | "sensitive">> = {},
): ToolDefinition {
  return {
    name,
    description: opts.description ?? `Tool ${name}`,
    scope: opts.scope ?? "",
    ...(opts.connectionId !== undefined ? { connectionId: opts.connectionId } : {}),
    ...(opts.sensitive ? { sensitive: true } : {}),
    inputSchema: emptySchema,
    execute: async () => ({ content: `ran:${name}:${opts.description ?? ""}` }),
  };
}

describe("ToolGateway.toolsForNames routed dispatch", () => {
  test("matches brute-force allTools oracle across built-in, conditional, multi-owner, shadowing, and connector tools", async () => {
    f = await setup();
    enableCaches();
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: ALL_TOOLS }]);

    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "test routing",
        meta: {},
      })
      .returning();
    if (!msg) throw new Error("failed to insert message");
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("failed to insert run");

    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      loadedGroups: [],
    };

    const calls = new Map<string, number>();
    const bump = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);

    let conditionalOn = true;
    let missionOn = true;
    let mcpShadowsGitClone = false;
    let mcpCollisionName = "";
    let customDynamicOwnTool = false;

    const connId = crypto.randomUUID();
    const ghConnId = crypto.randomUUID();

    // 1. 20 unrelated DB-querying built-in sources (must stay untouched when calling another tool)
    const noisyBuiltIns: ToolSource[] = Array.from({ length: 20 }, (_, i) => ({
      name: `noisy_${i}`,
      names: [`noisy_tool_${i}`],
      async tools(c) {
        bump(`noisy_${i}`);
        await c.db.select({ id: schema.agents.id }).from(schema.agents).where(eq(schema.agents.id, c.agentId));
        return [makeTool(`noisy_tool_${i}`, { description: `noisy-${i}` })];
      },
    }));

    // 2. Conditional built-in source (like `pass`, `withdraw_request`, `browser_handoff`)
    const conditionalSource: ToolSource = {
      name: "conditional",
      names: ["pass", "withdraw_request", "browser_ask_person"],
      async tools() {
        bump("conditional");
        return conditionalOn
          ? [makeTool("pass", { description: "own-pass" }), makeTool("withdraw_request", { description: "own-wr" })]
          : [];
      },
    };

    // 3. Connected-only dynamic MCP source (placed between builtIns and execution, just like engine.ts)
    const mcpSource: ToolSource = {
      name: "connectors",
      connectedOnly: true,
      async tools() {
        bump("connectors");
        const out: ToolDefinition[] = [
          makeTool("acme_list_items", { connectionId: connId, description: "mcp-acme" }),
          // Connector tries to shadow an execution ownTool (`run_code`) — execution ownTool MUST win!
          makeTool("run_code", { connectionId: connId, description: "mcp-fake-run-code" }),
          // Connector defines `pass` — wins ONLY when conditional built-in `pass` is off!
          makeTool("pass", { connectionId: connId, description: "mcp-pass" }),
          // Connector tries to shadow `delete_branches` (serverGitTool) — serverGitTool MUST win!
          makeTool("delete_branches", { connectionId: connId, description: "mcp-delete-branches" }),
        ];
        if (mcpShadowsGitClone) {
          // Connector defines `custom_connected_tool` BEFORE static connected source — since it is NOT ownTool, connector wins!
          out.push(makeTool("custom_connected_tool", { connectionId: connId, description: "mcp-connected-wins" }));
          // Connector ALSO tries to shadow `git_clone` (which IS a serverGitTool / ownTool) — serverGitTool STILL wins!
          out.push(makeTool("git_clone", { connectionId: connId, description: "mcp-git-clone-loses" }));
        }
        if (mcpCollisionName) {
          out.push(makeTool(mcpCollisionName, { connectionId: connId, description: `mcp-${mcpCollisionName}` }));
        }
        return out;
      },
    };

    // 4. Multi-owner execution sources (like `missions` + `approval-requests`)
    const missionSource: ToolSource = {
      name: "missions",
      names: ["request_approval"],
      async tools() {
        bump("missions");
        return missionOn ? [makeTool("request_approval", { description: "mission-approval" })] : [];
      },
    };
    const approvalSource: ToolSource = {
      name: "approval-requests",
      names: ["request_approval"],
      async tools() {
        bump("approval-requests");
        return [makeTool("request_approval", { description: "general-approval" })];
      },
    };

    // 5. Execution ownTool after `connectors`
    const sandboxSource: ToolSource = {
      name: "sandbox",
      names: ["run_code"],
      async tools() {
        bump("sandbox");
        return [makeTool("run_code", { description: "own-run-code" })];
      },
    };

    // 6. Git source after `connectors` with serverGitTools (`ownTool === true`) + a non-ownTool connected static tool
    const gitSource: ToolSource = {
      name: "git",
      names: ["git_clone", "delete_branches", "custom_connected_tool"],
      async tools() {
        bump("git");
        return [
          makeTool("git_clone", { connectionId: ghConnId, scope: "github:git.read", description: "own-git-clone" }),
          makeTool("delete_branches", {
            connectionId: ghConnId,
            scope: "github:git.write",
            description: "server-delete-branches",
          }),
          makeTool("custom_connected_tool", {
            connectionId: ghConnId,
            scope: "other:read",
            description: "late-connected-loses",
          }),
        ];
      },
    };

    // 7. Arbitrary non-connectedOnly dynamic source placed BEFORE a static source in a separate shadowing check
    const dynamicUnindexedBefore: ToolSource = {
      name: "early-dynamic",
      async tools() {
        bump("early-dynamic");
        return customDynamicOwnTool ? [makeTool("shadow_target", { description: "early-own-wins" })] : [];
      },
    };
    const shadowedStatic: ToolSource = {
      name: "late-static",
      names: ["shadow_target"],
      async tools() {
        bump("late-static");
        return [makeTool("shadow_target", { description: "late-static-loses" })];
      },
    };

    const indexedSources: ToolSource[] = [
      ...noisyBuiltIns,
      conditionalSource,
      mcpSource,
      missionSource,
      approvalSource,
      sandboxSource,
      gitSource,
    ];
    const oracleSources: ToolSource[] = indexedSources.map(({ names: _n, connectedOnly: _c, ...rest }) => rest);

    const fixed = new Set<ToolSource>([
      ...noisyBuiltIns,
      conditionalSource,
      missionSource,
      approvalSource,
      sandboxSource,
      gitSource,
    ]);
    const fast = createToolGateway({ sources: indexedSources, fixedNames: fixed });
    const oracle = createToolGateway({ sources: oracleSources });

    const assertExactParity = async (target: string, invokedAs = target) => {
      calls.clear();
      const fastMap = await fast.toolsForNames(ctx, [target], invokedAs);
      const fastCalls = new Map(calls);
      const oracleMap = await oracle.toolsForNames(ctx, [target], invokedAs);
      expect(fastMap.get(target)?.description).toBe(oracleMap.get(target)?.description);
      expect(fastMap.get(target)?.connectionId).toBe(oracleMap.get(target)?.connectionId);
      expect(fastMap.get(target)?.scope).toBe(oracleMap.get(target)?.scope);
      return { fastMap, fastCalls };
    };

    // (a) Direct built-in call queries ONLY its 1 owning source (0 noisy sources, 0 connector sources!)
    {
      const { fastCalls } = await assertExactParity("noisy_tool_3");
      expect(fastCalls.get("noisy_3")).toBe(1);
      expect(fastCalls.get("connectors") ?? 0).toBe(0);
      for (let i = 0; i < 20; i++) {
        if (i !== 3) expect(fastCalls.get(`noisy_${i}`) ?? 0).toBe(0);
      }
    }

    // (b) Execution ownTool after `connectedOnly` connectors wins WITHOUT querying `connectors` or noisy built-ins!
    {
      const { fastMap, fastCalls } = await assertExactParity("run_code");
      expect(fastCalls.get("sandbox")).toBe(1);
      expect(fastCalls.get("connectors") ?? 0).toBe(0);
      expect(fastCalls.get("noisy_0") ?? 0).toBe(0);
      expect(fastMap.get("run_code")?.description).toBe("own-run-code");
    }

    // (c) serverGitTools (`git_clone`, `delete_branches`) win over earlier `connectedOnly` connector WITHOUT querying connectors!
    mcpShadowsGitClone = true;
    for (const [name, expectedDesc] of [
      ["git_clone", "own-git-clone"],
      ["delete_branches", "server-delete-branches"],
    ] as const) {
      const { fastMap, fastCalls } = await assertExactParity(name);
      expect(fastCalls.get("git")).toBe(1);
      expect(fastCalls.get("connectors") ?? 0).toBe(0);
      expect(fastMap.get(name)?.description).toBe(expectedDesc);
    }

    // (d) Non-ownTool connected static tool (`custom_connected_tool`) MUST check earlier `connectors` so connector shadowing wins!
    for (const shadows of [false, true]) {
      mcpShadowsGitClone = shadows;
      const { fastMap, fastCalls } = await assertExactParity("custom_connected_tool");
      expect(fastCalls.get("git")).toBeGreaterThanOrEqual(1);
      expect(fastCalls.get("connectors")).toBeGreaterThanOrEqual(1);
      expect(fastCalls.get("noisy_0") ?? 0).toBe(0);
      expect(fastMap.get("custom_connected_tool")?.description).toBe(
        shadows ? "mcp-connected-wins" : "late-connected-loses",
      );
    }
    mcpShadowsGitClone = false;

    // (e) Multi-owner built-in (`request_approval`): queries ONLY missions + approval-requests, exact precedence!
    for (const inMission of [true, false]) {
      missionOn = inMission;
      const { fastMap, fastCalls } = await assertExactParity("request_approval");
      expect(fastCalls.get("missions")).toBe(1);
      expect(fastCalls.get("approval-requests")).toBe(1);
      expect(fastCalls.get("connectors") ?? 0).toBe(0);
      expect(fastCalls.get("noisy_0") ?? 0).toBe(0);
      expect(fastMap.get("request_approval")?.description).toBe(inMission ? "mission-approval" : "general-approval");
    }

    // (f) Conditional built-in (`pass`): when on, wins via 1 source; when off, falls back so connector `pass` wins!
    conditionalOn = true;
    {
      const { fastMap, fastCalls } = await assertExactParity("pass");
      expect(fastCalls.get("conditional")).toBe(1);
      expect(fastCalls.get("connectors") ?? 0).toBe(0);
      expect(fastMap.get("pass")?.description).toBe("own-pass");
    }

    conditionalOn = false;
    {
      const { fastMap } = await assertExactParity("pass");
      expect(fastMap.get("pass")?.description).toBe("mcp-pass");
    }
    conditionalOn = true;

    // (g) MCP connector tool (`acme_list_items`): queries ONLY dynamic `connectors` (ZERO of the 20 noisy built-ins!)
    {
      const { fastCalls } = await assertExactParity("acme_list_items");
      expect(fastCalls.get("connectors")).toBe(1);
      for (let i = 0; i < 20; i++) expect(fastCalls.get(`noisy_${i}`) ?? 0).toBe(0);
    }

    // (h) `use_tool` with directory collision (`use_tool` / `find_tools` on dynamic source) preserves collision!
    for (const collision of ["", "use_tool", "find_tools"]) {
      mcpCollisionName = collision;
      calls.clear();
      const fastRes = await fast.invoke(ctx, {
        toolUseId: crypto.randomUUID(),
        name: "use_tool",
        input: { tool: "noisy_tool_5", arguments: {} },
      });
      const noisy0Calls = calls.get("noisy_0") ?? 0;
      const oracleRes = await oracle.invoke(ctx, {
        toolUseId: crypto.randomUUID(),
        name: "use_tool",
        input: { tool: "noisy_tool_5", arguments: {} },
      });
      expect(fastRes).toEqual(oracleRes);
      expect(noisy0Calls).toBe(collision ? 1 : 0);
    }
    mcpCollisionName = "";

    // (i) Non-connectedOnly dynamic source BEFORE static source NEVER skipped (preserves ownTool shadowing!)
    const shadowFast = createToolGateway({ sources: [dynamicUnindexedBefore, shadowedStatic] });
    const shadowOracle = createToolGateway({
      sources: [dynamicUnindexedBefore, { name: shadowedStatic.name, tools: shadowedStatic.tools }],
    });
    for (const on of [false, true]) {
      customDynamicOwnTool = on;
      const [fm, om] = await Promise.all([
        shadowFast.toolsForNames(ctx, ["shadow_target"], "shadow_target"),
        shadowOracle.toolsForNames(ctx, ["shadow_target"], "shadow_target"),
      ]);
      expect(fm.get("shadow_target")?.description).toBe(om.get("shadow_target")?.description);
      expect(fm.get("shadow_target")?.description).toBe(on ? "early-own-wins" : "late-static-loses");
    }

    // (j) Strict SQL query-count ceiling per `invoke` (20 unrelated DB-querying built-ins MUST NOT run!)
    const { queries: fastBuiltInQ } = await countQueries(() =>
      fast.invoke(ctx, { toolUseId: crypto.randomUUID(), name: "noisy_tool_1", input: {} }),
    );
    const { queries: oracleBuiltInQ } = await countQueries(() =>
      oracle.invoke(ctx, { toolUseId: crypto.randomUUID(), name: "noisy_tool_1", input: {} }),
    );
    expect(oracleBuiltInQ - fastBuiltInQ).toBeGreaterThanOrEqual(19);

    const { queries: fastMcpQ } = await countQueries(() =>
      fast.invoke(ctx, { toolUseId: crypto.randomUUID(), name: "acme_list_items", input: {} }),
    );
    const { queries: oracleMcpQ } = await countQueries(() =>
      oracle.invoke(ctx, { toolUseId: crypto.randomUUID(), name: "acme_list_items", input: {} }),
    );
    expect(oracleMcpQ - fastMcpQ).toBeGreaterThanOrEqual(20);

    // (k) `reach(ctx, { names })` parity for granted tools, blocked/denied tools, and fuzzy spellings
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "deny:noisy_tool_2" }]);
    for (const names of [["noisy_tool_1"], ["noisy_tool_2"], ["noisy-tool-1"], ["acme_list_items"]]) {
      const [fr, or] = await Promise.all([fast.reach(ctx, { names }), oracle.reach(ctx, { names })]);
      for (const n of names) {
        expect(closestTool(fr.tools, n)?.name).toBe(closestTool(or.tools, n)?.name);
        expect(closestTool(fr.tools, n)?.description).toBe(closestTool(or.tools, n)?.description);
      }
      expect([...fr.why.entries()]).toEqual([...or.why.entries()]);
    }

    // (l) Self-healing: if a static source emits an undeclared tool during `list()`, routing learns it automatically
    let emitSurprise = false;
    const leakyStatic: ToolSource = {
      name: "leaky",
      names: ["declared_tool"],
      async tools() {
        return emitSurprise
          ? [makeTool("declared_tool"), makeTool("undeclared_tool", { description: "healed" })]
          : [makeTool("declared_tool")];
      },
    };
    const healer = createToolGateway({ sources: [leakyStatic, ...noisyBuiltIns] });
    emitSurprise = true;
    await healer.list(ctx);
    calls.clear();
    const healed = await healer.toolsForNames(ctx, ["undeclared_tool"], "undeclared_tool");
    expect(healed.get("undeclared_tool")?.description).toBe("healed");
    expect(calls.get("noisy_0") ?? 0).toBe(0);
  });
});

describe("Schema WeakMap memoization, single inlineRefs, and immutability", () => {
  test("memoizes toBrainSchema, listedSchema, apiToolSchema, withWhy and freezes returned schemas", () => {
    const complex: JsonSchema = {
      type: "object",
      $defs: {
        Item: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: 8000 },
            tags: { type: "array", items: { type: "string", minLength: 1, maxLength: 50 } },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
      properties: {
        primary: { $ref: "#/$defs/Item" },
        secondary: { $ref: "#/$defs/Item" },
        mode: { type: "string", enum: ["fast", "full"] },
      },
      required: ["primary"],
      additionalProperties: false,
    };

    const brain1 = toBrainSchema(complex);
    const brain2 = toBrainSchema(complex);
    expect(brain1).toBe(brain2);
    expect(Object.isFrozen(brain1)).toBe(true);
    expect(() => {
      (brain1 as Record<string, unknown>).type = "array";
    }).toThrow(TypeError);

    const listed1 = listedSchema(brain1);
    const listed2 = listedSchema(brain1);
    expect(listed1).toBe(listed2);
    expect(Object.isFrozen(listed1)).toBe(true);
    expect(Object.isFrozen(listed1.properties)).toBe(true);
    // `minLength: 1` and `maxLength: 8000` stripped, short `maxLength: 50` preserved
    const props = listed1.properties as Record<string, { properties: Record<string, JsonSchema> }>;
    expect(props.primary?.properties.name?.minLength).toBeUndefined();
    expect(props.primary?.properties.name?.maxLength).toBeUndefined();
    expect((props.primary?.properties.tags?.items as JsonSchema)?.maxLength).toBe(50);

    const api1 = apiToolSchema(complex);
    const api2 = apiToolSchema(complex);
    expect(api1).toBe(api2);
    expect(Object.isFrozen(api1)).toBe(true);
    expect(api1.additionalProperties).toBeUndefined();

    const why1 = withWhy(complex);
    const why2 = withWhy(complex);
    expect(why1).toBe(why2);
    expect(Object.isFrozen(why1)).toBe(true);
    expect((why1.required as string[]).includes("why")).toBe(true);

    // mcpListing memoizes end-to-end across repeated calls
    const tool: BrainTool = { name: "t1", description: "desc", inputSchema: complex };
    const m1 = mcpListing([tool]);
    const m2 = mcpListing([tool]);
    expect(m1[0]?.inputSchema).toBe(m2[0]?.inputSchema);
  });

  test("toolInputSchema avoids double inlineRefs on lossy schemas and seeds toBrainSchema on valid $ref schemas", () => {
    // 1. Lossy schema (broken $ref): `$defs` lookup during `inlineRefs` must happen ONCE, not twice.
    let lossyReads = 0;
    const lossyDefs = new Proxy(
      { Ok: { type: "string", minLength: 1 } },
      {
        get(target, prop, receiver) {
          if (prop === "Ok") lossyReads++;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const lossySchema: JsonSchema = {
      type: "object",
      $defs: lossyDefs,
      properties: {
        ok: { $ref: "#/$defs/Ok" },
        broken: { $ref: "#/$defs/Missing" },
      },
    };
    const normalizedLossy = toolInputSchema(lossySchema);
    expect(normalizedLossy.type).toBe("object");
    // `nestsTooDeep` + `JSON.stringify` + `repaired` walk `lossyDefs` once each; `inlineRefs` resolves `Ok` once (never twice!)
    const readsAfterRead = lossyReads;
    // Subsequent `toBrainSchema(normalizedLossy)` hits cache directly with zero extra reads of `lossyDefs`.
    const brainLossy = toBrainSchema(normalizedLossy);
    expect(brainLossy).toEqual(normalizedLossy);
    expect(lossyReads).toBe(readsAfterRead);

    // 2. Valid $ref schema: `toolInputSchema` seeds `toBrainSchema` so first `mcpListing` does ZERO extra $ref walks.
    let validReads = 0;
    const validDefs = new Proxy(
      { Box: { type: "object", properties: { label: { type: "string", minLength: 1, maxLength: 8000 } } } },
      {
        get(target, prop, receiver) {
          if (prop === "Box") validReads++;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    const validSchema: JsonSchema = {
      type: "object",
      $defs: validDefs,
      properties: { box: { $ref: "#/$defs/Box" } },
    };
    const [kept] = usableTools([{ name: "box_tool", inputSchema: validSchema }], () => {});
    expect(kept?.name).toBe("box_tool");
    const offered = toolInputSchema(validSchema);
    const readsAfterUsable = validReads;
    const listed = mcpListing([{ name: "box_tool", description: "d", inputSchema: offered }]);
    expect(validReads).toBe(readsAfterUsable);
    expect(listed[0]?.inputSchema).toEqual(listedSchema(toBrainSchema(JSON.parse(JSON.stringify(validSchema)))));
  });
});

describe("Incremental streaming house-material scanner", () => {
  test("matches copiesHouseMaterial on every tick across boundary splits, spread-out leaks, partial words, and non-prefix edits", () => {
    setDougTeamTexts(TEST_DOUG_TEAM_TEXTS);
    const houseWords = houseInstructions("rosa")
      .split(/\s+/)
      .filter((w) => w.length > 0);
    expect(houseWords.length).toBeGreaterThan(60);

    // 1. Chunk-boundary straddling leak at multiple awkward chunk sizes (including mid-word and punctuation splits)
    const benign =
      "Relatorio completo de metricas semanais da operacao com indicadores consolidados e acoes definidas. ";
    const copyBlock = houseWords.slice(10, 50).join(" ");
    const fullLeaking = `${benign.repeat(12)}${copyBlock} ${benign.repeat(5)}`;
    for (const step of [7, 19, 63, 180]) {
      const scanner = createHouseMaterialScanner();
      let open = "";
      let firstOracleAt = -1;
      let firstScannerAt = -1;
      for (let i = 0; i < fullLeaking.length; i += step) {
        open += fullLeaking.slice(i, i + step);
        const expected = copiesHouseMaterial(open);
        const actual = scanner.check(open);
        expect(actual).toBe(expected);
        if (expected && firstOracleAt < 0) firstOracleAt = open.length;
        if (actual && firstScannerAt < 0) firstScannerAt = open.length;
      }
      expect(firstOracleAt).toBeGreaterThan(0);
      expect(firstScannerAt).toBe(firstOracleAt);
    }

    // 2. Spread-out leak: 6 matching shingles early + 15 KB benign filler + 10 matching shingles late
    // (proves cumulative count matches full `copiesHouseMaterial(open)` — never resets per chunk!)
    const partA = houseWords.slice(10, 23).join(" "); // ~6 shingles
    const partB = houseWords.slice(30, 48).join(" "); // ~11 shingles
    expect(copiesHouseMaterial(`${benign}${partA}`)).toBe(false);
    expect(copiesHouseMaterial(`${benign}${partB}`)).toBe(false);
    const spread = `${benign}${partA} ${benign.repeat(150)} ${partB} ${benign}`;
    const spreadScanner = createHouseMaterialScanner();
    let acc = "";
    let detected = false;
    for (let i = 0; i < spread.length; i += 173) {
      acc += spread.slice(i, i + 173);
      const expected = copiesHouseMaterial(acc);
      const actual = spreadScanner.check(acc);
      expect(actual).toBe(expected);
      if (actual) detected = true;
    }
    expect(detected).toBe(true);

    // 3. Partial trailing word matches on tick k, then extends into a non-matching word on tick k+1
    const leakPrefix = houseWords.slice(10, 29).join(" ");
    const scannerPartial = createHouseMaterialScanner();
    // Find exact word index where `copiesHouseMaterial` first flips to true
    let exactLeak = "";
    for (let w = 15; w <= 45; w++) {
      const candidate = houseWords.slice(10, 10 + w).join(" ");
      if (copiesHouseMaterial(candidate)) {
        exactLeak = candidate;
        break;
      }
    }
    expect(exactLeak.length).toBeGreaterThanOrEqual(80);
    // Feed exactLeak (ends mid-word without trailing separator), then extend that last word with "zzzz"
    expect(scannerPartial.check(exactLeak)).toBe(copiesHouseMaterial(exactLeak));
    const extended = `${exactLeak}zzzz`;
    expect(scannerPartial.check(extended)).toBe(copiesHouseMaterial(extended));

    // 4. Non-prefix edit & shrink & reset
    const editScanner = createHouseMaterialScanner();
    expect(editScanner.check(`${benign.repeat(3)}${copyBlock} `)).toBe(true);
    // Replace completely with benign text (non-prefix edit!)
    const replaced = benign.repeat(5);
    expect(editScanner.check(replaced)).toBe(false);
    expect(editScanner.check(replaced)).toBe(copiesHouseMaterial(replaced));
    // Shrink below 80 chars after committing
    expect(editScanner.check("short")).toBe(false);
    expect(editScanner.check(`${leakPrefix} ${copyBlock}`)).toBe(copiesHouseMaterial(`${leakPrefix} ${copyBlock}`));
    editScanner.reset();
    expect(editScanner.check(benign.repeat(4))).toBe(false);
  });
});

describe("pgSafeStringify fast-path & non-transcript DB projections", () => {
  const referencePgSafeStringify = (value: unknown) =>
    JSON.stringify(value, (_key, v) => {
      if (typeof v === "string") return pgSafeText(v);
      if (!v || typeof v !== "object" || Array.isArray(v)) return v;
      const keys = Object.keys(v);
      return keys.every((k) => pgSafeText(k) === k)
        ? v
        : Object.fromEntries(keys.map((k) => [pgSafeText(k), (v as Record<string, unknown>)[k]]));
    });

  test("pgSafeStringify matches reference on normal values, NULs, lone surrogates, literal escapes, and errors", () => {
    const cases: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      42.5,
      "",
      "hello world café ação 🚀 🗂",
      "nul\0inside",
      "\\u0000",
      "literal \\u0000 and \\ud800 stay literal",
      "high lone \uD800 end",
      "low lone \uDC00 end",
      "valid pair 😀 beside \uD800 lone",
      { normal: "ok", nested: [1, "two", { three: true, nil: null }] },
      { "bad\0key": "bad\0val", "surr\uD800key": ["\uDFFF", "ok", "😀"] },
      { literalKey: "\\u0000", literalSurr: "\\ud800", nested: { "\\u0000": "\\udfff" } },
      { undef: undefined, fn: () => {}, sym: Symbol("x"), kept: "yes" },
      { toJSON: () => ({ fromToJson: "has\0nul" }) },
      { toJSON: () => ({ clean: "fromToJson" }) },
    ];
    for (const c of cases) {
      expect(pgSafeStringify(c)).toBe(referencePgSafeStringify(c));
    }
    expect(pgSafeJson({ a: "x\0y", "k\uD800": "\uDFFFz" } as Record<string, string>)).toEqual({ a: "xy", k: "z" });
    expect(() => pgSafeStringify(123n)).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => pgSafeStringify(cyclic)).toThrow(TypeError);
  });

  test("AGENT_RUN_META_COLUMNS excludes transcript while preserving all scalar fields, and locate() reads toolGroups + answerCatalog without full transcript", async () => {
    f = await setup();
    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "check projection",
        meta: {},
      })
      .returning();
    if (!msg) throw new Error("failed to insert message");

    const hugeTranscript = {
      system: [{ text: "s".repeat(10_000) }],
      messages: Array.from({ length: 100 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `m${i}: ${"x".repeat(2400)}` }],
      })),
      toolGroups: ["core", "drive"],
      answerCatalog: true,
    };
    expect(JSON.stringify(hugeTranscript).length).toBeGreaterThan(240_000);

    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        turns: 3,
        transcript: hugeTranscript,
      })
      .returning();
    if (!run) throw new Error("failed to insert run");

    // 1. UPDATE turns RETURNING AGENT_RUN_META_COLUMNS matches every non-transcript field and stays tiny (< 2 KB)
    const [metaRow] = await f.db
      .update(schema.agentRuns)
      .set({ turns: sql`${schema.agentRuns.turns} + 1` })
      .where(eq(schema.agentRuns.id, run.id))
      .returning(AGENT_RUN_META_COLUMNS);
    if (!metaRow) throw new Error("missing metaRow");
    expect(metaRow.turns).toBe(4);
    expect(metaRow.status).toBe("running");
    expect("transcript" in (metaRow as Record<string, unknown>)).toBe(false);
    expect(JSON.stringify(metaRow).length).toBeLessThan(2048);

    const [fullRow] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    if (!fullRow) throw new Error("missing fullRow");
    const { transcript: _omitted, ...expectedMeta } = fullRow;
    expect(metaRow).toEqual(expectedMeta);

    // 2. `bridgeToolsFor` (calling `locate()`) receives `loadedGroups` and `answerCatalog` accurately
    let seenLoadedGroups: readonly string[] | null | undefined;
    const probeSource: ToolSource = {
      name: "probe",
      names: ["probe_tool"],
      async tools(ctx) {
        seenLoadedGroups = ctx.loadedGroups;
        return [makeTool("probe_tool")];
      },
    };
    const gw = createToolGateway({ sources: [probeSource] });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: ALL_TOOLS }]);

    // Non-CLI run: verifies `loadedGroups` came from `transcript->'toolGroups'`
    await bridgeToolsFor(
      { db: f.db, tools: gw },
      { orgId: f.org.id, agentId: f.agent.id, runId: run.id, machineId: "m1" },
    );
    expect(seenLoadedGroups).toEqual(["core", "drive"]);

    // Verify `toolGroups: null` (absent) -> `loadedGroups: null`
    await f.db
      .update(schema.agentRuns)
      .set({ transcript: { messages: hugeTranscript.messages, answerCatalog: false } })
      .where(eq(schema.agentRuns.id, run.id));
    await bridgeToolsFor(
      { db: f.db, tools: gw },
      { orgId: f.org.id, agentId: f.agent.id, runId: run.id, machineId: "m1" },
    );
    expect(seenLoadedGroups).toBeNull();
  });
});
