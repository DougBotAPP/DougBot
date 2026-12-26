// bun packages/engine/eval/history-efficiency.ts
// The same history tools serve every brain. Two requesters share an agents' DM.
// Measure a complete search and all extra reads needed to see the five amounts.
import { schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { createAgent, createHistoryToolSource, type HistoryPageResult, openAgentDm } from "../src";
import { cachesEnabled, clearCaches, enableCaches } from "../src/cache";
import { addMember, setup } from "../test/fixtures";

export async function historyEfficiency(tokens: (s: string) => number = (s) => s.length) {
  const f = await setup();
  const enabled = cachesEnabled();
  try {
    const orgId = f.org.id;
    const agentId = f.agent.id;
    const colleague = await createAgent(
      f.db,
      f.owner.id,
      orgId,
      { name: "Ops", handle: "ops", role: "Ops", instructions: "Help.", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const channelId = (await openAgentDm(f.db, orgId, agentId, colleague.id)).id;
    const other = await addMember(f.db, orgId, "member", "bia");
    const start = Date.now() - 3_600_000;
    const entries = Array.from({ length: 600 }, (_, i) => ({
      i,
      id: Bun.randomUUIDv7(),
      ask: Bun.randomUUIDv7(),
      run: Bun.randomUUIDv7(),
      own: i % 3 === 0,
    }));
    const first = entries[0];
    if (!first) throw Error("No entries");
    await f.db.insert(schema.messages).values(
      entries.map(({ ask, own, i }) => ({
        id: ask,
        orgId,
        channelId: f.general.id,
        authorType: "person" as const,
        authorUserId: own ? f.owner.id : other.id,
        body: `Confira o pedido ${i}.`,
        createdAt: new Date(start + 2 * i),
      })),
    );
    await f.db.insert(schema.agentRuns).values(
      entries.map(({ run, ask }) => ({
        id: run,
        orgId,
        channelId: f.general.id,
        agentId: colleague.id,
        threadRootId: ask,
        triggerMessageId: ask,
        trigger: "mention" as const,
        hop: 1,
        status: "done" as const,
      })),
    );
    await f.db.insert(schema.messages).values(
      entries.map(({ i, id, run, own }) => ({
        id,
        orgId,
        channelId,
        agentRunId: run,
        authorType: "agent" as const,
        authorAgentId: colleague.id,
        body: !own
          ? `PRIVADO saldo confirmado NF-577: ${i}`
          : i % 120 === 0
            ? [
                "NF-577 • Conferência de entregas",
                ...Array.from(
                  { length: 90 },
                  (_, k) => `Pedido NF-${1000 + k} • ${k + 1} unidades entregues em ${1 + (k % 28)}/11`,
                ),
                `NF-577 • saldo confirmado: R$ ${230 + i},00`,
              ].join("\n")
            : `Pedido NF-${i} em conferência`,
        createdAt: new Date(start + 2 * i + 1),
      })),
    );
    const runId = Bun.randomUUIDv7();
    await f.db.insert(schema.agentRuns).values({
      id: runId,
      orgId,
      channelId,
      agentId,
      threadRootId: first.id,
      triggerMessageId: first.id,
      trigger: "mention",
      hop: 2,
      status: "running",
    });
    const ctx = {
      db: f.db,
      orgId,
      channelId,
      agentId,
      runId,
      threadRootId: first.id,
      triggerMessageId: first.id,
    };
    const tools = await createHistoryToolSource().tools(ctx);
    const call = async (name: string, input: Record<string, unknown>) => {
      const result = await tools.find((t) => t.name === name)?.execute(input, ctx);
      if (!result || result.isError || result.content.includes("PRIVADO")) throw Error("Invalid history result");
      return result.content;
    };
    enableCaches();
    const results = [];
    for (let round = 0; round < 6; round++) {
      clearCaches();
      for (const cold of [true, false]) {
        let content = "";
        const t = performance.now();
        const statements = await statementsDuring(async () => {
          content = await call("history_search", { query: 'NF-577 "saldo confirmado"' });
        });
        const ms = performance.now() - t;
        const hits = (JSON.parse(content) as HistoryPageResult).messages;
        if (hits.length !== 5) throw Error("Missing orders");
        let extraReads = 0;
        const outputs = [content];
        for (const [j, hit] of hits.entries()) {
          const value = `R$ ${710 - 120 * j},00`;
          if (hit.text.includes(value)) continue;
          const read = await call("history_read", { messageId: hit.messageId });
          if (!read.includes(value)) throw Error("Missing amount");
          outputs.push(read);
          extraReads++;
        }
        const lookupMs = performance.now() - t;
        const input = outputs.reduce((total, output) => total + tokens(output), 0);
        if (round > 0) results.push({ cold, ms, lookupMs, statements: statements.length, extraReads, input });
      }
    }
    return results;
  } finally {
    enableCaches(enabled);
    await f.close();
  }
}

if (import.meta.main) console.table(await historyEfficiency());
