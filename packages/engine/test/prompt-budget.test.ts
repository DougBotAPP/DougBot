import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  AGENT_CONDUCT_POLICY,
  buildRunContext,
  CONDUCT_POLICY_MAX_CHARS,
  FOLLOW_THROUGH,
  postPersonMessage,
  RIGHT_HAND_RESOLVE,
  RIGHT_HAND_RESOLVE_MAX_CHARS,
  SYSTEM_RULES_MAX_CHARS,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/**
 * Every agent reads the conduct and reply rules before anything about itself (docs/adr/doug-0098-agent-communication-policy.md).
 * A new rule makes room by cutting or merging another. A deliberate product rule (approvals in words, 5273cf3b0f) raises its ceiling in the same change, with the reason.
 */
test("the rules every agent reads stay within their budget", async () => {
  expect(AGENT_CONDUCT_POLICY.length).toBeLessThanOrEqual(CONDUCT_POLICY_MAX_CHARS);
  expect(RIGHT_HAND_RESOLVE.length).toBeLessThanOrEqual(RIGHT_HAND_RESOLVE_MAX_CHARS);
  f = await setup();
  const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi",
  });
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
  if (!run) throw new Error("no run");
  // Every rule that can be on: the most a run reads.
  const ctx = await buildRunContext(f.db, run, f.agent, {
    maxMessages: 30,
    toolsAvailable: true,
    askUser: true,
    react: true,
    followUp: true,
    work: true,
    sayNow: true,
    goal: true,
    blocks: true,
    liveFiles: { images: true },
    choices: true,
  });
  const rules = ctx.system[0]?.text ?? "";
  expect(rules.startsWith("# Conduct")).toBe(true);
  expect(rules).toContain(FOLLOW_THROUGH);
  expect(rules.length).toBeLessThanOrEqual(SYSTEM_RULES_MAX_CHARS);
  expect(systemText(ctx.system).length).toBeLessThan(15_000);
});

/** The most one role's playbook may add to the system of an agent that reads it (the largest is under 4,900). */
const PLAYBOOK_MAX_CHARS = 5_000;

/**
 * The coder's and the studio agents' playbooks come on top of what every agent reads, and the "oi" ceiling of
 * `turns-eval.test.ts` plays a plain agent: here each of those profiles is held too.
 */
test("a role's playbook stays within its budget, one per agent", async () => {
  f = await setup();
  const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi",
  });
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
  if (!run) throw new Error("no run");
  const read = async (handle: string) => {
    const agent = { ...f.agent, handle, role: "Agent" };
    const ctx = await buildRunContext(f.db, run, agent, { maxMessages: 30, toolsAvailable: true, t3Code: true });
    return systemText(ctx.system);
  };
  const plain = (await read("plain")).length;
  for (const handle of ["junin", "chess", "rosa", "sony", "mark", "jev"]) {
    const added = (await read(handle)).length - plain;
    expect(added, `${handle}'s playbook is read`).toBeGreaterThan(500);
    expect(added, `${handle}'s playbook`).toBeLessThanOrEqual(PLAYBOOK_MAX_CHARS);
  }
});
