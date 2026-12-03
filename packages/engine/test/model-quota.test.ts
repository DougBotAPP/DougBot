import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { ProviderError } from "@dougbot/providers";
import {
  cancelRun,
  clearProviderFailures,
  createJobHandlers,
  drainOutbox,
  forgetSpentModels,
  openPersonAgentDm,
  postPersonMessage,
  receiptsFor,
  updateAgent,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  clearProviderFailures();
  forgetSpentModels();
  const fx = f;
  f = undefined;
  await fx?.close();
});

/** A provider's 429 for a model with no quota left today (docs/adr/doug-0122). */
const spent = (retryAt?: number) => {
  const error = new ProviderError("daily limit of this model reached at the provider", true, 429);
  error.quota = retryAt ? { retryAt } : {};
  return error;
};

async function world(model: string, reply: (model: string) => Error | null) {
  f = await setup({ reply: (request) => reply(request.model) ?? { chunks: ["pronto"] } });
  const fx = f;
  await fx.db.update(schema.agents).set({ model }).where(eq(schema.agents.id, fx.agent.id));
  const dm = await openPersonAgentDm(fx.db, fx.org.id, fx.owner.id, fx.agent.id);
  const handlers = createJobHandlers(fx.jobDeps);
  const say = async (body: string) => {
    await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, dm.id, { body });
    await drainOutbox(fx.db, handlers);
  };
  const runs = () => fx.db.select().from(schema.agentRuns).orderBy(schema.agentRuns.createdAt);
  const asked = () => fx.provider.calls.map((c) => c.request.model);
  return { fx, handlers, say, runs, asked };
}

test('"Automático" out of quota answers the same run with another model on the same key, and remembers', async () => {
  let first = "";
  const w = await world("auto", (model) => {
    first ||= model;
    return model === first ? spent(Date.now() + 3600_000) : null;
  });
  await w.say("oi");
  expect((await w.runs()).map((r) => r.status)).toEqual(["done"]);
  expect(w.asked()).toHaveLength(2);
  expect(w.asked()[1]).not.toBe(first);
  expect(new Set(w.fx.provider.calls.map((c) => c.apiKey)).size).toBe(1);
  const usage = await w.fx.db.select().from(schema.usageRecords);
  expect(usage.some((u) => u.model === w.asked()[1] && u.agentId === w.fx.agent.id)).toBe(true);
  await w.say("e agora?");
  expect(w.asked().slice(2)).not.toContain(first);
});

test("a fixed model never changes: it waits for the reset, says until when, and a new AI wakes it at once", async () => {
  const until = Date.now() + 16 * 3600_000;
  const w = await world("claude-sonnet-5-5", (model) => (model === "claude-sonnet-5-5" ? spent(until) : null));
  await w.say("oi");
  let [run] = await w.runs();
  expect(run?.status).toBe("waiting_input");
  const notes = await w.fx.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, w.fx.agent.id));
  expect(notes[0]?.meta).toMatchObject({
    bodyCode: "provider_wait_daily_quota",
    bodyParams: { until: new Date(until).toISOString() },
  });
  // The receipt says a spent quota with its renewal, not a provider that is down.
  const [asked] = await w.fx.db.select().from(schema.messages).where(eq(schema.messages.authorUserId, w.fx.owner.id));
  if (!asked) throw new Error("no message");
  const receipt = (await receiptsFor(w.fx.db, w.fx.org.id, [asked])).get(asked.id);
  expect(receipt?.handled[0]).toMatchObject({ outage: true, quota: { until: new Date(until).toISOString() } });
  // A known daily quota isn't asked again for a message.
  await w.say("oi?");
  expect(w.asked()).toEqual(["claude-sonnet-5-5"]);
  await updateAgent(w.fx.db, w.fx.owner.id, w.fx.org.id, w.fx.agent.id, { model: "claude-haiku-5-5" });
  await drainOutbox(w.fx.db, w.handlers);
  [run] = await w.runs();
  expect(run?.status).toBe("done");
  expect(w.asked().at(-1)).toBe("claude-haiku-5-5");
});

test("a new message tries a parked run once, and Parar cancels it", async () => {
  const w = await world("claude-sonnet-5-5", () => spent());
  await w.say("oi");
  expect(w.asked()).toHaveLength(1);
  await w.say("oi?");
  expect(w.asked()).toHaveLength(2);
  const [run] = await w.runs();
  expect(run?.status).toBe("waiting_input");
  await cancelRun({ db: w.fx.db, pubsub: w.fx.pubsub }, w.fx.owner.id, w.fx.org.id, run?.id ?? "");
  expect((await w.runs())[0]?.status).toBe("canceled");
  await drainOutbox(w.fx.db, w.handlers);
  expect(w.asked()).toHaveLength(2);
});
