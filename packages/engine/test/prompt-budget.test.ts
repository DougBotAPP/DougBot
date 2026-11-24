import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { buildRunContext, HOW_YOU_WORK, postPersonMessage } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/**
 * Every agent reads the rules before anything about itself: past a size they bury its own instructions and contradict
 * each other, and a model does worse with every rule (docs/adr/doug-0052-smart-routing.md, addendum 2026-11-24). They
 * were 21,555 characters on 2026-11-24 and came to 14,555 once each was said once, the style ones cut and the work ones kept. A new rule makes room by
 * cutting or merging another: these numbers do not go up.
 */
const HOW_YOU_WORK_MAX = 6_500;
const RULES_MAX = 14_700;

test("the rules every agent reads stay within their budget", async () => {
  expect(HOW_YOU_WORK.length).toBeLessThanOrEqual(HOW_YOU_WORK_MAX);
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
    blocks: true,
    liveFiles: { images: true },
    choices: true,
  });
  const rules = ctx.system[0]?.text ?? "";
  expect(rules.startsWith("# How you work")).toBe(true);
  expect(rules.length).toBeLessThanOrEqual(RULES_MAX);
});
