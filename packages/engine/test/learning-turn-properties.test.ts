import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import {
  addRunStep,
  afterTurnDone,
  fixedAfterFailing,
  howToSubject,
  learnRun,
  learnTags,
  setMemoryReviewSettings,
} from "../src";
import { addMember, mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("175e2c0445: agent metadata never overwrites the failed model or judge tags", () => {
  forAll(
    tuple(
      pick(["model", "codex", "claude_code", "antigravity"]),
      pick(["unknown", "model-id"]),
      pick([null, "configured"]),
    ),
    ([brain, model, brainModel]) => {
      const tags = learnTags({ orgId: "org", id: "agent", brain, model, brainModel });
      const failure = { model: "caller", provider: "service", judge_model: "judge", judge_provider: "judge-provider" };
      expect({ ...failure, ...tags }).toMatchObject({
        ...failure,
        agent_brain: brain,
        agent_model: brain === "model" ? model : (brainModel ?? "default"),
        agent_account: brain === "model" ? "api_key" : "plan_sign_in",
      });
      expect(Object.keys(tags).filter((k) => !k.startsWith("agent_"))).toEqual(["org_id"]);
    },
  );
});

test("recovery requires a later completed success on the same tool and the minimum call count", () => {
  forAll(
    tuple(
      array(tuple(pick(["a", "b", "constructor", "__proto__"]), pick(["error", "ok", "open"])), { max: 60 }),
      int(0, 65),
    ),
    ([events, min]) => {
      const calls = events.map(([name, state]) => ({
        name,
        input: {},
        result: state === "open" ? undefined : { content: "", isError: state === "error" },
      }));
      const recovered = events.some(
        ([name, state], i) =>
          state === "error" && events.some(([tool, outcome], j) => j > i && tool === name && outcome === "ok"),
      );
      expect(fixedAfterFailing(calls, min)).toBe(events.length >= min && recovered);
    },
    { runs: 1000, maxSize: 60 },
  );
});

test("5e6d81a50c: simultaneous turn completions count each reused how-to once per run", async () => {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const orgId = org.id;
  await setMemoryReviewSettings(db, owner.id, orgId, { interval: 0 });
  const items = await db
    .insert(schema.contextItems)
    .values(
      ["alpha", "beta", "other"].map((key, i) => ({
        orgId,
        agentId: agent.id,
        scopeType: "agent",
        scopeId: agent.id,
        kind: "note" as const,
        content: key,
        subjectKey: i === 2 ? key : howToSubject(key),
      })),
    )
    .returning();
  const ids = items.map((x) => x.id);
  let runs = 0;
  for (const n of [2, 1, 8, 3]) {
    const run = await mentionRun(f, Bun.randomUUIDv7(), { status: "done" });
    await addRunStep(db, run, "context", { memoryItems: [...ids, ...ids] });
    const finish = () => afterTurnDone(f.context, run, { judged: true, signal: "none", executedCalls: 0 });
    await Promise.all(Array.from({ length: n }, finish));
    await finish();
    runs++;
    const notes = await db.select().from(schema.contextItems).where(eq(schema.contextItems.orgId, orgId));
    expect(notes.map((r) => r.recurrence).sort()).toEqual([1, 1 + runs, 1 + runs]);
    const steps = await db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, run.id));
    expect(steps.filter((s) => s.data.howTosCounted)).toHaveLength(1);
  }
}, 30000);

test("5e6d81a50c, aae70ebef9: learning waits for the last turn and takes its language from the requester", async () => {
  const f = await setup({ reply: () => ({ chunks: [JSON.stringify({ items: [], skill_fixes: [] })] }) });
  const { db, org, owner, general } = f;
  const orgId = org.id;
  const peer = await addMember(db, orgId, "member");
  for (const [i, locale] of ["fr", "en", "pt-BR", "es", "de", "it"].entries()) {
    const person = i % 2 ? owner : peer;
    await db.update(schema.users).set({ locale }).where(eq(schema.users.id, person.id));
    const triggerMessageId = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      id: triggerMessageId,
      orgId,
      channelId: general.id,
      body: `Request ${i}`,
      authorType: "person",
      authorUserId: person.id,
      origin: "app",
    });
    const run = await mentionRun(f, triggerMessageId, { status: "done" });
    const learn = () => learnRun(f.context, { orgId, runId: run.id });
    const at = f.provider.calls.length;
    for (const status of ["queued", "running", "done"] as const) {
      await db.update(schema.agentRuns).set({ status }).where(eq(schema.agentRuns.id, run.id));
      if (status !== "done") expect((await learn()).skipped).toBe("running");
      expect(f.provider.calls).toHaveLength(at);
    }
    expect((await learn()).skipped).toBeUndefined();
    const req = f.provider.calls[at]?.request;
    if (!req) throw Error("missing learning request");
    expect(systemText(req.system)).toContain("Write title and content in the language");
    expect(req.messages[0]?.content).toContain(`App language of the person this turn was for: ${locale}\n`);
    expect(req.messages[0]?.content).toContain(`Request ${i}`);
  }
}, 30000);
