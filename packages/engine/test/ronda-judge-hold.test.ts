// A relay never reached, and how a judge down past its hold stays absent for the rest of the outage (ADR 9004 addendum 2026-12-17).
import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createJevJudge, createJevKey, createLlmJudge, setRonda, withJudgeFallback } from "../src";
import { type Fixture, setup } from "./fixtures";
import { fire, minutesFromNow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});
const deps = () => ({ db: f.db, pubsub: f.pubsub });
const said = (body: string) =>
  f.db.insert(schema.messages).values({
    orgId: f.org.id,
    channelId: f.general.id,
    authorType: "person",
    authorUserId: f.owner.id,
    body,
    createdAt: new Date(Date.now() - 60_000),
  });
const runs = () => f.db.select().from(schema.agentRuns);
const noSmallModel = () =>
  createLlmJudge({ gateway: { complete: async () => ({ text: "{}" }) } as never, resolveModel: async () => null });

test("a relay never reached and no Jev key is no judge: the ronda runs", async () => {
  f = await setup();
  let jevCalls = 0;
  const wallet = {
    mode: "relay",
    relay: {
      request: async () => {
        jevCalls++;
        return new Response("{}", { status: 200 });
      },
      available: () => false,
      registered: () => false,
    },
    ready: async () => "unavailable",
    forget() {},
    served: async () => false,
  };
  const key = createJevKey({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    wallet: wallet as never,
  });
  await key.ready();
  f.context.judge = withJudgeFallback(
    createJevJudge({ key, gateway: f.gateway }),
    noSmallModel(),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).usable()),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).there()),
  );
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
    scheduledAi: true,
  });
  await said("o checkout do site caiu de novo, alguém olha?");
  const codes: (string | null)[] = [];
  for (const m of [-3, -2, -1]) codes.push((await fire(f, routineId ?? "", minutesFromNow(m), "schedule")).code);
  expect(jevCalls).toBe(0); // Jev was never asked: nothing can answer
  expect(key.forOrg(f.org.id).there()).toBe(false);
  expect(codes.includes("ronda_judge_down")).toBe(false);
  expect((await runs()).length).toBeGreaterThan(0);
});

test("after the day's hold ends, the rest of the same outage runs too, never another quiet day", async () => {
  f = await setup();
  const jevFetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Not Found" } }), { status: 404 })) as unknown as typeof fetch;
  const key = createJevKey({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    envKey: "sk-or-v1-proof",
    fetch: jevFetch,
  });
  await key.ready();
  f.context.judge = withJudgeFallback(
    createJevJudge({ key, gateway: f.gateway, fetch: jevFetch }),
    noSmallModel(),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).usable()),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).there()),
  );
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
    scheduledAi: true,
  });
  await said("o checkout do site caiu de novo, alguém olha?");
  const first = await fire(f, routineId ?? "", minutesFromNow(-3), "schedule");
  expect(first.code).toBe("ronda_judge_down");
  await f.db
    .update(schema.routineRuns)
    .set({ at: new Date(Date.now() - 25 * 3_600_000) })
    .where(eq(schema.routineRuns.id, first.id));
  const ran = await fire(f, routineId ?? "", minutesFromNow(-2), "schedule");
  expect(ran.code).not.toBe("ronda_judge_down");
  expect(await runs()).toHaveLength(1);
  // Close that run so the next slot isn't skipped as "previous still running".
  const [row] = await f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.id, ran.id));
  // Its window ended before the new message (as a real slot an hour earlier would).
  await f.db
    .update(schema.routineRuns)
    .set({
      status: "silent",
      finishedAt: new Date(),
      event: { ...(row?.event ?? {}), until: new Date(Date.now() - 3_600_000).toISOString() },
    })
    .where(eq(schema.routineRuns.id, ran.id));
  await f.db.update(schema.agentRuns).set({ status: "done" as never });
  await said("e agora o pagamento falhou também");
  const next = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  // The same outage, 25 h on: the hold stays over, the judge is still taken as absent.
  expect(next.code).not.toBe("ronda_judge_down");
});
