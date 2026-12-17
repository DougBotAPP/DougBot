// The ronda with a judge that fails or is turned away, wired as the server wires it (ADR 9004 addendum 2026-12-17).
import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import {
  createFakeJudge,
  createJevJudge,
  createJevKey,
  createLlmJudge,
  platformCapJudge,
  setOrgLimits,
  setRonda,
  withJudgeFallback,
  withJudgmentLog,
} from "../src";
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

test("Jev rate-limited (429), wired as the server wires it: judge down, never read as no judge", async () => {
  f = await setup();
  const jevFetch = (async () =>
    new Response(JSON.stringify({ detail: "slow down" }), { status: 429 })) as unknown as typeof fetch;
  const key = createJevKey({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    envKey: "ts_proof_key_1",
    fetch: jevFetch,
  });
  await key.ready();
  expect(key.forOrg(f.org.id).usable()).toBe(true); // Jev IS there for the workspace before the slot
  f.context.judge = withJudgeFallback(
    createJevJudge({ key, gateway: f.gateway, fetch: jevFetch }),
    noSmallModel(),
    (orgId) => (orgId === undefined ? key.usable() : key.forOrg(orgId).usable()),
  );
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC");
  await said("bom dia, pessoal!");
  const slot = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  // Jev was asked and failed (its 429 turns the key off on the way out): judge down, nobody interrupted.
  expect(slot.code).toBe("ronda_judge_down");
  expect(await runs()).toHaveLength(0);
});

test("past the platform AI cap with no small model: Jev never asked is no judge, the run starts", async () => {
  f = await setup();
  await setOrgLimits(f.db, f.org.id, {
    members: null,
    membersMax: null,
    payerUserId: null,
    storageBytes: null,
    uploadBytesPerDay: null,
    platformUsdPerMonth: 1,
    connectorUsdPerMonth: null,
  });
  await f.db.insert(schema.usageRecords).values({
    orgId: f.org.id,
    kind: "router",
    provider: "typesafe",
    model: "jev-latest",
    requestedModel: "jev-latest",
    inputTokens: 1,
    outputTokens: 1,
    costNanoUsd: 2e9,
    billedTo: "platform",
  });
  const jev = createFakeJudge(() => 0.9);
  // As in engine.ts: primaryOn is the key's usability, which knows nothing of the cap.
  f.context.judge = withJudgeFallback(platformCapJudge(f.db, jev), noSmallModel(), () => true);
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC");
  await said("o checkout do site caiu de novo, alguém olha?");
  const a = await fire(f, routineId ?? "", minutesFromNow(-2), "schedule");
  const b = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  // Jev was never asked (refused by policy, not failed): no judge, so §3's rule holds and the run starts.
  expect(jev.calls).toHaveLength(0);
  expect(a.code).not.toBe("ronda_judge_down");
  expect(b.code).not.toBe("ronda_judge_down");
  expect((await runs()).length).toBeGreaterThan(0);
});

test("an unreadable answer is kept in jev_judgments as bad_answer, not as a clean no", async () => {
  f = await setup();
  f.context.judge = withJudgmentLog(
    createLlmJudge({
      gateway: { complete: async () => ({ text: '{"worth": "sim"}' }) } as never,
      resolveModel: async () => "claude-haiku-4-5",
    }),
    f.db,
  );
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "daily", "UTC");
  await said("o checkout do site caiu de novo, alguém olha?");
  const slot = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  expect(slot.code).toBe("ronda_judge_down");
  await new Promise((r) => setTimeout(r, 50));
  const rows = (await f.db.select().from(schema.jevJudgments)).filter((r) => r.kind === "ronda_worth");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ error: "bad_answer" });
});
