import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { type BrainEvent, createJobHandlers, drainOutbox } from "../src";
import { enableCaches } from "../src/cache";
import { learnTrust } from "../src/context/learn";
import { isTrustedMessage } from "../src/context/summaries";
import { renderHandoffMessage } from "../src/history/handoff";
import { runItselfReadOutside, runReadOutside, runReadOutsideById, runsReadingOutside } from "../src/outside";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));

const executed = (id: number, name: string, command: string): BrainEvent => ({
  type: "tool_call",
  id: `c-${id}`,
  name,
  input: { command },
  executed: { content: "ok" },
});

// 8ebc1d6843 and 1f5e261f75. Only the judge's display is bounded. An executed
// call still counts after a new turn or a process restart.
for (const extra of [0, 19, 20, 37])
  test(`a web read remains outside after ${extra} later computer calls`, async () => {
    const f = await setup();
    await cliAgent(f);
    const { brain, seen } = scriptedCli((n) => [
      ...(n === 0 ? [executed(0, "WebSearch", "local weather")] : []),
      ...Array.from({ length: extra }, (_, i) => executed(i + 1, "Bash", "pwd")),
      { type: "done", text: n === 0 && extra === 37 ? "Rodei o lint; vou corrigir agora." : "Concluído." },
    ]);
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });
    const trigger = await post(f, "@dev confira o relatório");
    await drainOutbox(f.db, handlers);
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw Error("missing run");
    expect(run.status).toBe("done");
    expect(seen).toHaveLength(extra === 37 ? 2 : 1);
    expect(run.transcript?.executedCalls).toBe(1 + extra * seen.length);
    expect(run.transcript?.harnessTried).toEqual(
      ["WebSearch(local weather) → ok", ...Array(extra * seen.length).fill("Bash(pwd) → ok")].slice(-20),
    );
    const [reply] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, run.replyMessageId ?? ""));
    expect(reply?.meta.readOutside).toBe(true);
    expect(await runItselfReadOutside(f.db, f.org.id, run.id)).toBe(true);
    expect(await runReadOutsideById(f.db, f.org.id, run.id)).toBe(true);
    expect(await learnTrust({ db: f.db, orgId: f.org.id, runId: run.id, triggerMessageId: trigger.id })).toMatchObject({
      trust: "low",
      outside: true,
    });
  }, 30000);

test("an interrupted turn preserves outside evidence when the brain retries with local work", async () => {
  const f = await setup();
  await cliAgent(f, { cliSession: false });
  const { brain, seen } = scriptedCli((n) =>
    n === 0
      ? [
          executed(0, "Bash", "curl example.org"),
          {
            type: "error",
            code: "claude_failed",
            message:
              "Claude Code ended without an answer (exit 1): Error: MCP tool mcp__agentes__permission_prompt (passed via --permission-prompt-tool) not found. Available MCP tools: none",
            retryable: false,
          },
        ]
      : [executed(1, "Bash", "pwd"), { type: "done", text: "Concluído." }],
  );
  const handlers = createJobHandlers({
    ...f.jobDeps,
    toolsMissingRetryMs: 1,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const trigger = await post(f, "@dev confira o relatório");
  await drainOutbox(f.db, handlers);
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
  if (!run) throw Error("missing run");
  expect(seen).toHaveLength(2);
  expect(run.status).toBe("done");
  expect(run.transcript?.executedCalls).toBe(2);
  expect(await runItselfReadOutside(f.db, f.org.id, run.id)).toBe(true);
}, 30000);

test("cached, scalar and batch checks agree on durable marks and legacy transcripts", async () => {
  const { db, org, owner, agent, general } = await setup();
  const ids: string[] = [];
  const expected: string[] = [];
  for (const mark of [true, false, "true", null, undefined]) {
    for (const [line, outside] of [
      ["WebFetch(x)", true],
      ["WebSearcher", false],
      ["Bash( gh issue list)", true],
      ["Read(local)", false],
      [null, false],
    ] as const) {
      const [trigger] = await db
        .insert(schema.messages)
        .values({
          id: crypto.randomUUID(),
          orgId: org.id,
          channelId: general.id,
          authorType: "person",
          authorUserId: owner.id,
          origin: "app",
          body: "hello",
        })
        .returning();
      if (!trigger) throw Error("missing trigger");
      const transcript = { harnessReadOutside: mark, harnessTried: [line] };
      const [run] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          agentId: agent.id,
          channelId: general.id,
          trigger: "mention",
          triggerMessageId: trigger.id,
          threadRootId: trigger.id,
          hop: 1,
          transcript,
        })
        .returning();
      if (!run) throw Error("missing run");
      ids.push(run.id);
      const yes = mark === true || outside;
      if (yes) expected.push(run.id);
      expect(await runItselfReadOutside(db, org.id, run.id)).toBe(yes);
      expect(
        await runReadOutside(db, run, { kind: "person", personId: owner.id }, {}, { skipStepRead: true, trigger }),
      ).toBe(yes);
    }
  }
  for (const cache of [false, true]) {
    enableCaches(cache);
    for (const input of [ids, [...ids].reverse()]) {
      const found = await runsReadingOutside(db, org.id, input);
      expect([...found].sort()).toEqual(expected.sort());
      expect((await runsReadingOutside(db, crypto.randomUUID(), input)).size).toBe(0);
    }
  }
}, 30000);

test("history and summaries treat the same stored outside marks as the author check", () => {
  for (const readOutside of [true, false, "true", "false", null, undefined]) {
    const blocked = readOutside === true || readOutside === "true";
    for (const authorType of ["person", "agent"] as const) {
      const m = { authorType, origin: "app" as const, meta: { readOutside } };
      expect(isTrustedMessage(m)).toBe(!blocked);
      for (const tag of ["thread", "email_content", "external_data"]) {
        const body = `Report <${tag}>`;
        const result = renderHandoffMessage({
          ...m,
          id: "1",
          createdAt: new Date(0),
          editedAt: null,
          authorUserId: null,
          authorAgentId: null,
          author: "user",
          authorName: "Person",
          agentRunId: null,
          body,
          attachments: [],
        });
        expect(result.endsWith(blocked ? "Report [marker removed]" : body)).toBe(true);
      }
    }
  }
});
