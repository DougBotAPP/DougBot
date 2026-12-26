// Jev through the wallet, its key states and how long a judge that stays down holds a ronda (ADR 9004 addendum 2026-12-17).
import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { createJevJudge, createJevKey, createLlmJudge, jevStateOf, setRonda, withJudgeFallback } from "../src";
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

/** A relay server's Doug Wallet for Jev: `ready` and the relay's answer chosen by the test. */
function wired(o: { ready: () => string; relay: () => Promise<Response> }, clock: { now: number }) {
  let jevCalls = 0;
  const wallet = {
    mode: "relay",
    relay: {
      request: async () => {
        jevCalls++;
        return o.relay();
      },
    },
    ready: async () => o.ready(),
    forget() {},
    served: async () => true,
  };
  const key = createJevKey({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    wallet: wallet as never,
    now: () => clock.now,
  });
  f.context.judge = withJudgeFallback(
    createJevJudge({ key, gateway: f.gateway }),
    noSmallModel(),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).usable()),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).there()),
  );
  return { key, calls: () => jevCalls };
}

test("the wallet relay going away keeps Jev there: every slot of the outage is judge down", async () => {
  f = await setup();
  const clock = { now: 1_800_000_000_000 };
  let away = false;
  const { key } = wired(
    {
      ready: () => (away ? "unavailable" : "ready"),
      relay: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
    clock,
  );
  await key.ready();
  await key.forOrg(f.org.id).way(); // Jev through the wallet answered for this workspace before
  expect(key.forOrg(f.org.id).there()).toBe(true);
  away = true; // the relay goes away (an outage, as a 429 is for a key)
  clock.now += 20_000;
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
    scheduledAi: true,
  });
  await said("o checkout do site caiu de novo, alguém olha?");
  const a = await fire(f, routineId ?? "", minutesFromNow(-2), "schedule");
  clock.now += 20_000;
  const b = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  expect(a.code).toBe("ronda_judge_down");
  // DEFECT: the outage is not "there", so the second slot reads no judge and the run starts.
  expect(b.code).toBe("ronda_judge_down");
  expect(await runs()).toHaveLength(0);
});

test("right after a restart (cold memo) Jev through the wallet that fails is judge down", async () => {
  f = await setup();
  const clock = { now: 1_800_000_000_000 };
  const { key, calls } = wired({ ready: () => "ready", relay: async () => new Response("{}", { status: 503 }) }, clock);
  await key.ready();
  // Nothing asked the wallet yet in this process: not known before, read again after the call fills it.
  expect(key.forOrg(f.org.id).there()).toBe(false);
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
    scheduledAi: true,
  });
  await said("o checkout do site caiu de novo, alguém olha?");
  const a = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  expect(calls()).toBe(1); // Jev WAS asked (through the relay) and failed with a 503
  // DEFECT: a failed judge read as an absent one: the run starts.
  expect(a.code).toBe("ronda_judge_down");
  expect(await runs()).toHaveLength(0);
});

test("a 429 or an outage that mentions credits is a rate limit or an outage, never an empty account", () => {
  expect(
    jevStateOf(
      429,
      {
        error: {
          message:
            "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day",
        },
      },
      "openrouter",
    ),
  ).toBe("rate_limited");
  expect(jevStateOf(503, { detail: "billing service unavailable" })).toBe("down");
  expect(jevStateOf(402, {})).toBe("no_credit");
});

test("a judge down that never ends holds the ronda a day at most, then §3's absent-judge rule lets it run", async () => {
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
  const codes: (string | null)[] = [];
  for (const m of [-6, -5, -4, -3, -2, -1])
    codes.push((await fire(f, routineId ?? "", minutesFromNow(m), "schedule")).code);
  expect(codes.every((c) => c === "ronda_judge_down")).toBe(true);
  expect(key.forOrg(f.org.id).there()).toBe(true);
  expect(await runs()).toHaveLength(0);
  // A day on, the judge still down: the hold ends and the run starts.
  const [first] = await f.db
    .select()
    .from(schema.routineRuns)
    .where(eq(schema.routineRuns.routineId, routineId ?? ""))
    .orderBy(schema.routineRuns.at)
    .limit(1);
  await f.db
    .update(schema.routineRuns)
    .set({ at: new Date(Date.now() - 25 * 3_600_000) })
    .where(eq(schema.routineRuns.id, first?.id ?? ""));
  const later = await fire(f, routineId ?? "", minutesFromNow(1), "schedule");
  expect(later.code).not.toBe("ronda_judge_down");
  expect(await runs()).toHaveLength(1);
});
