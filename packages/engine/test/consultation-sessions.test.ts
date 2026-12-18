import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { createAgent, createJobHandlers, drainOutbox, insertMessage } from "../src";
import { cliAgent, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

/**
 * An agent on a computer asked by a colleague thinks in the session of the two agents' conversation: the next question,
 * even one from another thread, resumes it instead of paying a new session's start (docs/adr/doug-0068 §8).
 */
test("a second question from the same colleague resumes the session of the first", async () => {
  f = await setup({ askAgent: true });
  await cliAgent(f);
  const ada = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Ada", handle: "ada", role: "Planejamento", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  const { brain, seen } = scriptedCli(() => [
    { type: "usage", input: 40, output: 5, source: "plan", model: "claude-sonnet-5-5" },
    { type: "done", text: "Está pronto." },
  ]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  /** A run of @ada, in a thread of its own, asks @dev, who answers. */
  const ask = async (question: string) => {
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: `@ada ${question}`,
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: ada.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        status: "running",
        hop: 1,
      })
      .returning();
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: ada.id,
      runId: run?.id ?? "",
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    await f.tools?.invoke(ctx, {
      toolUseId: `tu_${crypto.randomUUID()}`,
      name: "ask_agent",
      input: { agent: "@dev", question },
    });
    await drainOutbox(f.db, handlers);
  };
  await ask("Qual é o status do site?");
  await ask("E o do aplicativo?");
  expect(seen.map((t) => t.session?.resume)).toEqual([false, true]);
  expect(seen[1]?.session?.id).toBe(seen[0]?.session?.id);
  expect(await f.db.select().from(schema.agentCliSessions)).toHaveLength(1);
});
