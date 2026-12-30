import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { drainOutbox, openDm, postPersonMessage, startSession, updateAgent } from "../src";
import { caches, enableCaches } from "../src/cache";
import { setCommonInstructions } from "../src/common-instructions";
import { setup } from "./fixtures";

const table = "Some a coluna X:\nX;Y\n2;10\n8;9";
const next = "Na mesma tabela, qual o menor valor da coluna Y?";
async function chat() {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Ordinary reply."] }) });
  const { db, owner, org, agent } = f;
  await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const args = [db, owner.id, org.id, dm.id] as const;
  const ask = async (body: string, extra: Partial<Parameters<typeof postPersonMessage>[4]> = {}) => {
    const trigger = await postPersonMessage(f, owner.id, org.id, dm.id, { body, ...extra });
    await drainOutbox(db, f.handlers);
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run?.replyMessageId || run.status !== "done") throw Error("missing completed delivery");
    const [reply] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    if (!reply) throw Error("missing reply");
    return { trigger, reply };
  };
  return { ...f, ask, args };
}
test("an explicit follow-up computes from the table and keeps the original operands across turns", async () => {
  const f = await chat();
  try {
    const first = await f.ask(table);
    expect(first.reply.body).toBe("10");
    const clientId = crypto.randomUUID();
    const second = await f.ask(next, { clientId });
    expect(second.reply).toMatchObject({ body: "9", meta: { tableAnswerMs: expect.any(Number) } });
    expect((await f.ask(next, { clientId })).reply.id).toBe(second.reply.id);
    expect((await f.ask("Using the same table, what is the average of X?")).reply.body).toBe("5");
    expect(f.provider.calls).toHaveLength(0);
    expect((await f.ask("Na mesma tabela, calcule a média da coluna Y e publique.")).reply.body).toBe(
      "Ordinary reply.",
    );
    expect((await f.ask(next)).reply.body).toBe("Ordinary reply.");
  } finally {
    await f.close();
  }
}, 30000);
test("table references cannot cross a session, a correction, another table, a relay or a reply", async () => {
  const f = await chat();
  try {
    const normal = async () => expect((await f.ask(next)).reply.body).toBe("Ordinary reply.");
    await normal();
    for (const action of [
      "edit",
      "delete",
      "relay",
      "reply",
      "other",
      "session",
      "guidance",
      "indirect",
      "missing",
      "overflow",
    ]) {
      await startSession(...f.args);
      const { trigger, reply } = await f.ask(table);
      expect(reply.body).toBe("10");
      if (action === "edit" || action === "delete")
        await f.db
          .update(schema.messages)
          .set(
            action === "edit" ? { body: table.replace("8;9", "8;1"), editedAt: new Date() } : { deletedAt: new Date() },
          )
          .where(eq(schema.messages.id, trigger.id));
      if (action === "relay") await f.ask(table, { origin: "mcp" });
      if (action === "reply") await f.ask(next, { replyTo: reply.id });
      if (action === "indirect")
        expect((await f.ask("Qual o menor valor da coluna Y?")).reply.body).toBe("Ordinary reply.");
      if (action === "missing")
        expect((await f.ask("Na mesma tabela, qual o menor valor da coluna Z?")).reply.body).toBe("Ordinary reply.");
      if (action === "other") await f.ask(table.replace("8;9", "8;1"));
      if (action === "session") {
        enableCaches();
        await startSession(...f.args);
        caches.sessions.set(`${f.org.id}:${f.args[3]}`, []);
      }
      if (action === "guidance") await f.ask("Sempre mostre as contas.");
      if (action === "overflow") {
        for (let n = 0; n < 14; n++) expect((await f.ask(next)).reply.body).toBe("9");
      }
      await normal();
    }
  } finally {
    enableCaches(false);
    await f.close();
  }
}, 30000);
test("active instructions override local calculations without injecting a result from the prior message", async () => {
  const f = await chat();
  try {
    await f.ask(table);
    await setCommonInstructions(f.db, f.owner.id, f.org.id, "Explain calculations.");
    expect((await f.ask(next)).reply.body).toBe("Ordinary reply.");
    expect(JSON.stringify(f.provider.calls.at(-1)?.request.system)).not.toContain("table in the current request:");
  } finally {
    await f.close();
  }
}, 30000);
