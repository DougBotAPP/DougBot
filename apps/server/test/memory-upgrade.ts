import { strict as assert } from "node:assert";
import { createPostgresSearchResolver, noPlatformCredentials } from "@dougbot/adapters";
import { loadConfig } from "@dougbot/config";
import { createDatabase, eq, schema } from "@dougbot/db";
import { createModelGateway, retrieveForRun } from "@dougbot/engine";

/** Disposable CI installations only. Seed rows as an old server left them, without the index job
 * or any new per-agent configuration. Reopen through the real driver on each side of the upgrade. */
export async function memoryUpgrade(url: string, step: "seed" | "verify", owner: string) {
  const handle = createDatabase({ url, poolMax: 2 });
  const { db } = handle;
  try {
    assert.deepEqual(await db.select({ email: schema.users.email }).from(schema.users).limit(2), [{ email: owner }]);
    const [org, extra] = await db.select().from(schema.organizations).limit(2);
    assert(org && !extra, "expected the test workspace");
    const [agent] = await db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.orgId, org.id))
      .orderBy(schema.agents.id);
    const [channel] = await db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.orgId, org.id))
      .orderBy(schema.channels.id);
    assert(agent && channel);
    const answer = "Projeto Aurora PO-4321 exige duas assinaturas.";
    if (step === "seed") {
      const rows = [
        { content: answer, updatedAt: new Date("2024-01-01") },
        { content: "PRIVADO PO-4321", channelIds: [crypto.randomUUID()] },
        ...Array.from({ length: 220 }, (_, i) => ({ content: `Projeto Aurora PO-${5000 + i} exige revisão.` })),
      ];
      await db.insert(schema.contextItems).values(
        rows.map((row) => ({
          orgId: org.id,
          agentId: agent.id,
          kind: "decision" as const,
          scopeType: "agent",
          scopeId: agent.id,
          ...row,
        })),
      );
      return;
    }
    const gateway = createModelGateway({
      db,
      keyWrappers: [],
      providers: {},
      platformCredentials: noPlatformCredentials,
    });
    const result = await retrieveForRun(
      { db, search: createPostgresSearchResolver(db), gateway, summaryModel: "unused" },
      {
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        text: "Qual o próximo passo para o projeto Aurora PO-4321?",
      },
    );
    assert(result.text.split("\n")[0]?.includes(answer), "old unindexed decision must come first");
    assert(!result.text.includes("PRIVADO"), "a private match escaped its channel");
  } finally {
    await handle.close();
  }
}

if (import.meta.main) {
  const step = process.argv[2];
  assert(step === "seed" || step === "verify");
  await memoryUpgrade(loadConfig().DATABASE_URL, step, "owner@ci.invalid");
}
