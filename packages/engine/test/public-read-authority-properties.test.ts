import { afterEach, beforeEach, expect, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import {
  agentSpendThisMonth,
  createOrganization,
  createToolGateway,
  createWebToolSource,
  decideApproval,
  enableCaches,
  FIRECRAWL_SCRAPE_NANO_USD,
  insertMessage,
  PAGE_TOOLS,
  rightHandId,
  setAgentAccess,
  startOrJoinRun,
  type ToolCall,
  type ToolContext,
  type ToolGateway,
  transitionRun,
  updateGuardrailPolicies,
  usageReport,
  usageSummary,
} from "../src";
import { runItselfReadOutside } from "../src/outside";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup({ rightHand: true });
});
afterEach(async () => {
  enableCaches(false);
  await f.close();
});

const url = "https://docs.example/manual";

async function context(orgId = f.org.id, channelId = f.general.id, agentId = f.agent.id): Promise<ToolContext> {
  const { db, owner } = f;
  const message = await insertMessage(db, {
    orgId,
    channelId,
    author: { type: "person", userId: owner.id },
    body: `Read ${url}`,
  });
  const run = await startOrJoinRun(db, message, agentId, "mention");
  if (!run || !("created" in run)) throw new Error("Missing run");
  await transitionRun(db, run.created.id, "queued", "running");
  return {
    db,
    orgId,
    agentId,
    channelId,
    threadRootId: message.id,
    triggerMessageId: message.id,
    runId: run.created.id,
    loadedGroups: [PAGE_TOOLS],
  };
}

function reader(statusCode = 200) {
  const gets: string[] = [];
  const paid: string[] = [];
  const source = createWebToolSource({
    usage: f.gateway,
    resolveHost: async () => ["93.184.216.34"],
    fetch: async (address) => {
      gets.push(address);
      return new Response("", { status: 403 });
    },
    wallet: {
      usable: async (_, service) => service === "web-scrape",
      call: async (orgId) => {
        paid.push(orgId);
        return Response.json({
          success: true,
          data: { markdown: `# Quotas\nEdition ${paid.length}`, metadata: { statusCode } },
        });
      },
    },
  });
  return { tools: createToolGateway({ sources: [source] }), gets, paid };
}

const direct = (input: ToolCall["input"] = { url }): ToolCall => ({
  name: "web_fetch",
  input,
  toolUseId: crypto.randomUUID(),
});

const indirect = (input: ToolCall["input"]): ToolCall => ({
  name: "use_tool",
  input: { tool: "mcp__agentes__web_fetch", arguments: input },
  toolUseId: crypto.randomUUID(),
});

const outside = (ctx: ToolContext) => runItselfReadOutside(ctx.db, ctx.orgId, ctx.runId);

// Each actual download here is a free GET followed by one wallet scrape.
async function checkUsage(...downloads: ToolContext[]) {
  const { usageRecords } = schema;
  const rows = await f.db.select().from(usageRecords).orderBy(asc(usageRecords.runId), asc(usageRecords.model));
  const expected = downloads.flatMap(({ orgId, agentId, runId }) => {
    const common = { orgId, agentId, runId, kind: "agent", provider: "web", inputTokens: 0, outputTokens: 0 };
    return [
      { ...common, model: "fetch", costNanoUsd: 0, billedTo: "platform" },
      { ...common, model: "firecrawl", costNanoUsd: FIRECRAWL_SCRAPE_NANO_USD, billedTo: "wallet" },
    ];
  });
  expect(rows).toHaveLength(expected.length);
  expect(rows).toMatchObject(expected.sort((a, b) => a.runId.localeCompare(b.runId) || a.model.localeCompare(b.model)));
}

function access({ denied = false, all = false, explicit = false }) {
  const tool = [{ name: "web_fetch", connectionId: null }];
  return setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
    all,
    connectors: {},
    scopes: [],
    tools: { allow: explicit ? tool : [], deny: denied ? tool : [] },
  });
}

test("e2197b2f49 bb23a06fa1 f3344baf5a: denial after listing stops fresh and retained reads directly and via use_tool", async () => {
  const { tools, gets, paid } = reader();
  const first = await context();
  expect(await tools.invoke(first, direct())).toMatchObject({ type: "result", output: { data: { paidBy: "wallet" } } });
  await transitionRun(f.db, first.runId, "running", "done");
  for (const caches of [false, true]) {
    enableCaches(caches);
    for (const all of [false, true]) {
      for (const explicit of [false, true]) {
        const ctx = await context();
        await access({ all, explicit });
        const names = (await tools.list(ctx)).map((tool) => tool.name);
        expect(names).toContain("web_fetch");
        const calls = [direct, indirect].flatMap((call) => [call({ url }), call({ url, lines: "1-2" })]);
        await access({ all, explicit, denied: true });
        const results = await Promise.all(calls.map((call) => tools.invoke(ctx, call)));
        for (const result of results) {
          expect(result).toMatchObject({ type: "result", output: { isError: true, data: { refusal: "noAccess" } } });
        }
        expect(await outside(ctx)).toBe(false);
        const remaining = (await tools.list(ctx)).map((tool) => tool.name);
        expect(remaining).toEqual(names.filter((name) => name !== "web_fetch"));
        await access({ all, explicit });
        expect(await tools.invoke(ctx, indirect({ url, lines: "1-2" }))).toMatchObject({
          type: "result",
          output: { content: expect.stringContaining("Edition 1"), data: { kept: true } },
        });
        expect(await outside(ctx)).toBe(true);
        await transitionRun(f.db, ctx.runId, "running", "done");
      }
    }
  }
  expect(gets).toEqual([url]);
  expect(paid).toEqual([first.orgId]);
  await checkUsage(first);
});

async function decide(tools: ToolGateway, ctx: ToolContext, call: ToolCall, decision: "approve" | "refuse") {
  const result = await tools.invoke(ctx, call);
  if (result.type !== "approval") throw new Error(`Expected an approval, got ${result.type}`);
  const { id } = result.approval;
  await decideApproval(f, f.owner.id, ctx.orgId, id, { decision });
  const [row] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
  if (!row) throw new Error("Missing decision");
  expect(row).toMatchObject({
    tool: "web_fetch",
    params: { url },
    decidedByUserId: f.owner.id,
    status: decision === "approve" ? "approved" : "refused",
    approveAlways: null,
  });
  return row;
}

test("d4ab307d56 544ae1ad6f: only a still-authorized read spends once and marks its run, even on a site error", async () => {
  enableCaches();
  await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, { requireApproval: { tools: ["web_fetch"] } });
  const downloads: ToolContext[] = [];
  for (const call of [direct, indirect]) {
    for (const outcome of ["refused", "revoked", "read", "site error"]) {
      const { tools, gets, paid } = reader(outcome === "site error" ? 404 : 200);
      const ctx = await context();
      await access({ all: true, explicit: true });
      const approval = await decide(tools, ctx, call({ url }), outcome === "refused" ? "refuse" : "approve");
      expect(await outside(ctx)).toBe(false);
      expect(gets).toEqual([]);
      expect(paid).toEqual([]);
      if (outcome === "revoked") await access({ all: true, explicit: true, denied: true });
      const result = await tools.executeApproved(ctx, approval);
      const ran = outcome === "read" || outcome === "site error";
      expect(Boolean(result.isError)).toBe(outcome !== "read");
      if (ran) {
        downloads.push(ctx);
        expect(result.content).toContain(outcome === "read" ? "Edition 1" : "404");
        await tools.executeApproved(ctx, approval);
      }
      expect(await outside(ctx)).toBe(ran);
      expect(gets).toEqual(ran ? [url] : []);
      expect(paid).toEqual(ran ? [ctx.orgId] : []);
      await checkUsage(...downloads);
      await transitionRun(f.db, ctx.runId, "running", "done");
    }
  }
});

test("7e77fd842e 515d7f65de 6e991c4cf7: retained passages belong to a workspace and only downloads reach its bill", async () => {
  const { db, owner, org, general } = f;
  const other = await createOrganization(db, owner.id, { name: "Other" });
  const hand = await rightHandId(db, org.id);
  const otherHand = await rightHandId(db, other.organization.id);
  if (!hand || !otherHand) throw new Error("Missing agent");
  const first = await context();
  const same = await context(org.id, general.id, hand);
  const there = await context(other.organization.id, other.general.id, otherHand);
  const { tools, paid, gets } = reader();
  const downloads: ToolContext[] = [];
  const editions = new Map<string, number>();
  for (const ctx of [first, there, same, first, there]) {
    for (const input of [{ url, find: "Edition" }, { url, section: "Quotas" }, { url }, { url, lines: "1-2" }]) {
      const kept = Object.keys(input).length > 1 && editions.has(ctx.orgId);
      if (!kept) {
        downloads.push(ctx);
        editions.set(ctx.orgId, downloads.length);
      }
      const result = await tools.invoke(ctx, direct(input));
      if (result.type !== "result") throw new Error(result.type);
      expect(result.output.content).toContain(`Edition ${editions.get(ctx.orgId)}`);
      expect(result.output.data?.kept).toBe(kept ? true : undefined);
      expect(result.output.data?.paidBy).toBe(kept ? undefined : "wallet");
      expect(await outside(ctx)).toBe(true);
      expect(paid).toEqual(downloads.map((d) => d.orgId));
      expect(gets).toEqual(downloads.map(() => url));
    }
  }
  await checkUsage(...downloads);
  for (const { orgId, agentId } of [first, same, there]) {
    const count = downloads.filter((read) => read.orgId === orgId).length;
    const report = await usageReport(db, owner.id, orgId);
    expect(report.platformBilled).toEqual({ calls: count, costNanoUsd: 0 });
    expect(report.totalNanoUsd).toBe(count * FIRECRAWL_SCRAPE_NANO_USD);
    expect(report.agents.find((row) => row.agentId === agentId)?.calls).toBe(0);
    expect(await usageSummary(db, owner.id, orgId)).toEqual([]);
    expect(await agentSpendThisMonth(db, orgId, agentId)).toBe(0);
  }
});

test("d4ab307d56: a domain blocked since a person's approval cannot be read on resume", async () => {
  const { tools, gets, paid } = reader();
  const ctx = await context();
  await updateGuardrailPolicies(f.db, f.owner.id, ctx.orgId, { requireApproval: { tools: ["web_fetch"] } });
  const approval = await decide(tools, ctx, direct(), "approve");
  await updateGuardrailPolicies(f.db, f.owner.id, ctx.orgId, { domains: { mode: "denylist", list: ["docs.example"] } });
  expect(await tools.invoke(ctx, direct())).toMatchObject({
    type: "result",
    output: { isError: true, data: { code: "guardrail.domain_blocked" } },
  });
  const result = await tools.executeApproved(ctx, approval);
  expect({ refused: result.isError, gets, paid, outside: await outside(ctx) }).toEqual({
    refused: true,
    gets: [],
    paid: [],
    outside: false,
  });
  await checkUsage();
});
