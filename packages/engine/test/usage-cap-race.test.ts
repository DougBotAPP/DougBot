/**
 * Usage caps hold when calls run at the same time (docs/adr/doug-0134-usage-caps.md, addendum 2026-12-18): usage is
 * recorded when a call ends, so each call holds its worst case before its provider is asked.
 */
import { afterEach, expect, test } from "bun:test";
import { noPlatformCredentials } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createModelGateway,
  drainOutbox,
  type GatewayCall,
  holdUsageCap,
  postPersonMessage,
  setUsageCaps,
  UsageCapExceededError,
  type UsageCapHoldRequest,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

const holds = () => f.db.select().from(schema.usageCapHolds);

/** A gateway whose provider answers only once `open` is called: what is in flight stays so for as long as a test needs. */
function heldGateway(options: { waitMs: number; fail?: boolean }) {
  let open: () => void = () => {};
  const gate = new Promise<void>((done) => {
    open = done;
  });
  const asked: string[] = [];
  const gateway = createModelGateway({
    db: f.db,
    keyWrappers: [f.keyWrapper],
    platformCredentials: noPlatformCredentials,
    capHoldWaitMs: options.waitMs,
    providers: {
      anthropic: {
        ...f.provider,
        stream: async (request, io) => {
          asked.push(request.model);
          await gate;
          if (options.fail) throw new Error("the provider is down");
          return f.provider.stream(request, io);
        },
      },
    },
  });
  const ask = (more: Partial<GatewayCall> = {}) =>
    gateway
      .stream({
        orgId: f.org.id,
        agentId: f.agent.id,
        system: "sys",
        messages: [{ role: "user", content: "hello" }],
        maxTokens: 300,
        onDelta: () => {},
        ...more,
      })
      .then(
        () => "answered" as const,
        (error: unknown) => error,
      );
  return { ask, open, asked };
}

const usage = { inputTokens: 100, outputTokens: 100 };
const oneCallCap = { workspace: { dailyTokens: 200 } };

test("calls that start together: one reaches the provider, the others are refused by its hold", async () => {
  f = await setup({ reply: () => ({ chunks: ["x"], usage }) });
  await setUsageCaps(f.db, f.owner.id, f.org.id, oneCallCap);
  const { ask, open, asked } = heldGateway({ waitMs: 0 });
  const refused: unknown[] = [];
  const calls = Array.from({ length: 5 }, () =>
    ask().then((outcome) => {
      if (outcome !== "answered") refused.push(outcome);
      return outcome;
    }),
  );
  // 5a4916ca40: the four refusals can finish while the holder is still on its way to the provider.
  while (refused.length + asked.length < calls.length) await Bun.sleep(10);
  expect(refused).toHaveLength(calls.length - 1);
  expect(asked).toHaveLength(1);
  for (const error of refused) {
    expect(error).toBeInstanceOf(UsageCapExceededError);
    expect((error as UsageCapExceededError).byHolds).toBe(true);
  }
  open();
  expect((await Promise.all(calls)).filter((r) => r === "answered")).toHaveLength(1);
  expect(await holds()).toEqual([]);
  // The usage is recorded by then: the next one is refused by the cap itself.
  const next = await ask();
  expect(next).toBeInstanceOf(UsageCapExceededError);
  expect((next as UsageCapExceededError).byHolds).toBe(false);
});

test("a call waits for the ones in flight and goes on when they leave room", async () => {
  f = await setup({ reply: () => ({ chunks: ["x"], usage: { inputTokens: 5, outputTokens: 5 } }) });
  await setUsageCaps(f.db, f.owner.id, f.org.id, oneCallCap);
  const { ask, open, asked } = heldGateway({ waitMs: 10_000 });
  const both = [ask(), ask()];
  while (asked.length < 1) await Bun.sleep(10);
  await Bun.sleep(300);
  expect(asked).toHaveLength(1);
  open();
  expect(await Promise.all(both)).toEqual(["answered", "answered"]);
});

test("a call that fails lets go of what it held", async () => {
  f = await setup();
  await setUsageCaps(f.db, f.owner.id, f.org.id, oneCallCap);
  const { ask, open } = heldGateway({ waitMs: 0, fail: true });
  open();
  expect(String(await ask())).toContain("the provider is down");
  expect(await holds()).toEqual([]);
});

test("a run's calls hold too; a person waiting is never held back while caps stop only unattended work", async () => {
  f = await setup({ reply: () => ({ chunks: ["x"], usage }) });
  await setUsageCaps(f.db, f.owner.id, f.org.id, oneCallCap);
  const { ask, open, asked } = heldGateway({ waitMs: 0 });
  const run = { runId: crypto.randomUUID() };
  const first = ask({ ...run, personWaiting: false });
  while (asked.length < 1) await Bun.sleep(10);
  expect(await ask({ ...run, personWaiting: false })).toMatchObject({ byHolds: true });
  const person = ask({ ...run, personWaiting: true });
  while (asked.length < 2) await Bun.sleep(10);
  // Only the unattended call holds anything.
  expect(await holds()).toHaveLength(1);
  open();
  for (const outcome of await Promise.all([first, person])) {
    expect(outcome).not.toBeInstanceOf(UsageCapExceededError);
  }
  expect(await holds()).toEqual([]);
});

test("a run kept out only by others' holds waits quietly and goes on once they let go", async () => {
  f = await setup({ capHoldWaitMs: 0, reply: () => ({ chunks: ["Done."], usage }) });
  await setUsageCaps(f.db, f.owner.id, f.org.id, { stops: "everything", ...oneCallCap });
  const other = { orgId: f.org.id, agentId: null, nanoUsd: 0, tokens: 500 };
  await f.db.insert(schema.usageCapHolds).values({ ...other, expiresAt: new Date(Date.now() + 2 * 3600_000) });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev olá" });
  await drainOutbox(f.db, f.handlers);
  const runs = () => f.db.select().from(schema.agentRuns);
  const replies = async () => (await f.db.select().from(schema.messages)).filter((m) => m.authorType === "agent");
  expect((await runs())[0]).toMatchObject({ status: "waiting_input", error: null });
  expect(await replies()).toEqual([]);

  await f.db.delete(schema.usageCapHolds);
  await drainOutbox(f.db, f.handlers, { now: new Date(Date.now() + 3600_000) });
  expect((await runs())[0]?.status).toBe("done");
  expect((await replies()).map((m) => m.body)).toEqual(["Done."]);
});

test("holds: an agent's cap counts its own, an expired one counts for nothing, no cap holds nothing", async () => {
  f = await setup();
  const request = (more: Partial<UsageCapHoldRequest> = {}): UsageCapHoldRequest => ({
    agentId: f.agent.id,
    personWaiting: false,
    enforce: true,
    estimate: { nanoUsd: 1000, tokens: 500 },
    now: () => new Date(),
    waitMs: 0,
    ...more,
  });
  expect(await holdUsageCap(f.db, f.org.id, request())).toBeNull();

  await setUsageCaps(f.db, f.owner.id, f.org.id, { agents: { [f.agent.id]: { dailyTokens: 400 } } });
  // Another agent's hold, and one left by a worker that died.
  const left = { orgId: f.org.id, nanoUsd: 0, tokens: 9_000 };
  await f.db.insert(schema.usageCapHolds).values([
    { ...left, agentId: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000) },
    { ...left, agentId: f.agent.id, expiresAt: new Date(Date.now() - 1000) },
  ]);
  const held = await holdUsageCap(f.db, f.org.id, request());
  expect(held).not.toBeNull();
  // The dead worker's went; the other agent's stays.
  expect(await holds()).toHaveLength(2);
  await expect(holdUsageCap(f.db, f.org.id, request())).rejects.toMatchObject({ byHolds: true });
  await held?.release();
  expect(await f.db.select().from(schema.usageCapHolds).where(eq(schema.usageCapHolds.agentId, f.agent.id))).toEqual(
    [],
  );
});
