import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Database, schema } from "@dougbot/db";
import { createTestDatabase } from "../../db/test/pglite";
import { checkTeamAction, recordTeamAction } from "../src/team-actions";

describe("W26 checkTeamAction SQL boolean projection (no multi-MB transcript TOAST fetch)", () => {
  let db: Database;
  let close: () => Promise<void>;
  let orgId: string;
  let channelId: string;
  let agentId: string;
  let triggerId: string;

  beforeAll(async () => {
    const t = await createTestDatabase();
    db = t.db;
    close = t.close;
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    if (!org) throw new Error("org missing");
    orgId = org.id;
    const [ch] = await db.insert(schema.channels).values({ orgId, name: "general", kind: "channel" }).returning();
    if (!ch) throw new Error("channel missing");
    channelId = ch.id;
    const [ag] = await db
      .insert(schema.agents)
      .values({ orgId, name: "Sales", handle: "sales", model: "claude-sonnet-4-5" })
      .returning();
    if (!ag) throw new Error("agent missing");
    agentId = ag.id;
    const [msg] = await db
      .insert(schema.messages)
      .values({ orgId, channelId, authorType: "agent", authorAgentId: agentId, body: "go" })
      .returning();
    if (!msg) throw new Error("msg missing");
    triggerId = msg.id;
  });

  afterAll(async () => {
    await close();
  });

  async function seedRun(transcript: Record<string, unknown> | null) {
    const [msg] = await db
      .insert(schema.messages)
      .values({ orgId, channelId, authorType: "agent", authorAgentId: agentId, body: `m-${Math.random()}` })
      .returning();
    if (!msg) throw new Error("msg missing");
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId,
        channelId,
        agentId,
        threadRootId: msg.id ?? triggerId,
        triggerMessageId: msg.id ?? triggerId,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript,
      })
      .returning();
    if (!run) throw new Error("run missing");
    return run.id;
  }

  test("normal run ignores own action; failedOver and failoverTried runs see own action without fetching transcript JSONB", async () => {
    const normalRun = await seedRun({ messages: [{ role: "assistant", content: "x".repeat(200_000) }] });
    await recordTeamAction(db, {
      orgId,
      agentId,
      runId: normalRun,
      channelId,
      source: "tool",
      tool: "mail_send",
      summary: "Sent invoice",
      targets: ["email:normal@example.com"],
    });

    const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    const runSelects: string[] = [];
    client.query = async (...args: unknown[]) => {
      const sqlText = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
      if (/from\s+"?agent_runs"?/i.test(sqlText)) runSelects.push(sqlText);
      return origQuery(...args);
    };

    try {
      const normalCheck = await checkTeamAction(
        db,
        { orgId, agentId, runId: normalRun, channelId },
        { tool: "mail_send", targets: ["email:normal@example.com"] },
      );
      expect(normalCheck.proceed).toBe(true);

      const failedOverRun = await seedRun({
        failedOver: true,
        messages: [{ role: "assistant", content: "y".repeat(200_000) }],
      });
      await recordTeamAction(db, {
        orgId,
        agentId,
        runId: failedOverRun,
        channelId,
        source: "tool",
        tool: "mail_send",
        summary: "Sent before failover",
        targets: ["email:failover@example.com"],
      });
      const foCheck = await checkTeamAction(
        db,
        { orgId, agentId, runId: failedOverRun, channelId },
        { tool: "mail_send", targets: ["email:failover@example.com"] },
      );
      expect(foCheck.proceed).toBe(false);

      const triedRun = await seedRun({ failoverTried: ["backup-1"], failedOver: "not-a-bool" });
      await recordTeamAction(db, {
        orgId,
        agentId,
        runId: triedRun,
        channelId,
        source: "tool",
        tool: "mail_send",
        summary: "Sent before retry",
        targets: ["email:tried@example.com"],
      });
      const triedCheck = await checkTeamAction(
        db,
        { orgId, agentId, runId: triedRun, channelId },
        { tool: "mail_send", targets: ["email:tried@example.com"] },
      );
      expect(triedCheck.proceed).toBe(false);

      expect(runSelects.length).toBe(3);
      for (const q of runSelects) {
        expect(q).not.toMatch(/select\s+"transcript"\s+from/i);
        expect(q).toContain("jsonb_typeof");
      }
    } finally {
      client.query = origQuery;
    }
  });
});
