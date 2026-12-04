import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { ProviderError } from "@dougbot/providers";
import {
  cancelRun,
  clearProviderFailures,
  createCredential,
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
  const credential = model.startsWith("gemini")
    ? await createCredential(fx.db, fx.keyWrapper, fx.owner.id, fx.org.id, {
        provider: "gemini",
        label: "free",
        apiKey: "AIza-test-key",
      })
    : undefined;
  await fx.db
    .update(schema.agents)
    .set({ model, ...(credential ? { credentialId: credential.id } : {}) })
    .where(eq(schema.agents.id, fx.agent.id));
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

test('"Automático" on a model the provider says is overloaded (a long 503) answers at once with another of the key', async () => {
  let first = "";
  const w = await world("auto", (model) => {
    first ||= model;
    return model === first ? new ProviderError("The model is overloaded. Please try again later.", true, 503) : null;
  });
  await w.say("oi");
  // No park, no waiting note: the same run answers on a sibling, on the same key.
  expect((await w.runs()).map((r) => r.status)).toEqual(["done"]);
  expect(w.asked()).toHaveLength(2);
  expect(w.asked()[1]).not.toBe(first);
  expect(new Set(w.fx.provider.calls.map((c) => c.apiKey)).size).toBe(1);
  // The next run skips the overloaded model while it is held.
  await w.say("e agora?");
  expect(w.asked().slice(2)).not.toContain(first);
});

test("a fixed model on an overloaded provider doesn't change by itself", async () => {
  const w = await world("gemini-3.8-flash", () => new ProviderError("The model is overloaded.", true, 503));
  await w.say("oi");
  expect(new Set(w.asked())).toEqual(new Set(["gemini-3.8-flash"]));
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
  // What was written during the wait reaches the model with the first message, and nothing is left unread.
  const woken = JSON.stringify(w.fx.provider.calls.at(-1)?.request.messages);
  expect(woken).toContain('[ana]: oi"');
  expect(woken).toContain("[ana]: oi?");
  expect(run?.pendingMessageIds).toEqual([]);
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
  // The wait's note no longer promises an answer that won't come.
  const [note] = await w.fx.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, w.fx.agent.id));
  expect(note?.meta).toMatchObject({ bodyCode: "provider_wait_stopped" });
  expect(note?.meta).not.toHaveProperty("retrying");
  await drainOutbox(w.fx.db, w.handlers);
  expect(w.asked()).toHaveLength(2);
});

/** Google's 404 for a model it stopped giving new keys, and its 429 for one the free tier gives none of. */
const notOffered = () =>
  new ProviderError("provider rejected the request (404 not_found)", false, 404, undefined, "no longer available");
const noneOnTier = () => {
  const error = new ProviderError("daily limit of this model reached at the provider", true, 429);
  error.quota = { none: true };
  return error;
};

test("a fixed model the key can't answer with gives way to another of its maker, and the reply says which", async () => {
  const refused: Record<string, () => Error> = { "gemini-4-argon": notOffered, "gemini-4-neon": noneOnTier };
  const w = await world("gemini-4-argon", (model) => refused[model]?.() ?? null);
  await w.say("oi");
  expect((await w.runs()).map((r) => r.status)).toEqual(["done"]);
  expect(w.asked()).toEqual(["gemini-4-argon", "gemini-4-neon", "gemini-4-hydrogen"]);
  const replies = () => w.fx.db.select().from(schema.messages).where(eq(schema.messages.authorAgentId, w.fx.agent.id));
  const standIn = { modelStandIn: { plan: "Gemini", from: "Gemini 4 Argon", to: "Gemini 4 Hydrogen" } };
  expect((await replies())[0]?.meta).toMatchObject(standIn);
  // The person's pick stays theirs; the next run goes straight to the one that answers, and still says so.
  await w.say("e agora?");
  expect(w.asked().slice(3)).toEqual(["gemini-4-hydrogen"]);
  expect((await replies()).map((m) => m.meta)).toEqual([
    expect.objectContaining(standIn),
    expect.objectContaining(standIn),
  ]);
  const [agent] = await w.fx.db.select().from(schema.agents).where(eq(schema.agents.id, w.fx.agent.id));
  expect(agent?.model).toBe("gemini-4-argon");
});
