import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { lineRefusal, setReportsTo } from "../src/reporting";
import { reportsUnder } from "../src/team-status";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const edge = (agentId: string, reportsToAgentId: string | null) => ({ agentId, reportsToAgentId });

test("30096662e7: every move on every valid five-agent forest agrees with walking all resulting paths", () => {
  const ids = [..."abcde"];
  const choices = [null, ...ids];
  // Three parent steps must leave the forest from every starting vertex.
  const valid = (p: Map<string, string | null>) =>
    ids.every((id) => {
      let at: string | null = id;
      for (let i = 0; i < 3 && at; i++) at = p.get(at) ?? null;
      return at === null;
    });
  let cases = 0;
  for (let n = 0; n < choices.length ** ids.length; n++) {
    const parent = new Map(
      ids.map((id, i) => [id, choices[Math.floor(n / choices.length ** i) % choices.length] ?? null]),
    );
    if (!valid(parent)) continue;
    const team = ids.map((id) => ({ id, builtin: null, reportsToAgentId: parent.get(id) ?? null }));
    const rows = new Map(team.map((a) => [a.id, a]));
    for (const id of ids) {
      const reports = ids.filter((other) => parent.get(other) === id || parent.get(parent.get(other) ?? "") === id);
      expect(reportsUnder(team, id)).toEqual(new Set(reports));
      for (const to of choices) {
        expect(lineRefusal(rows, id, to) === null).toBe(valid(new Map(parent).set(id, to)));
        cases++;
      }
    }
  }
  expect(cases).toBeGreaterThan(10000);
});

test("30096662e7: a stale cycle never includes the supervisor in its own report", () => {
  for (const size of [1, 2, 3, 7, 128]) {
    const team = Array.from({ length: size }, (_, i) => ({ id: String(i), reportsToAgentId: String((i + 1) % size) }));
    for (const { id } of team)
      expect(reportsUnder(team, id)).toEqual(new Set(team.map((r) => r.id).filter((v) => v !== id)));
  }
});

test("undo retraces valid intermediate states even for swapped roles and repeated agents", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const [a, b, c, d] = ["a", "b", "c", "d"].map(() => crypto.randomUUID()) as [string, string, string, string];
  await db
    .insert(schema.agents)
    .values([a, b, c, d].map((id, i) => ({ orgId: org.id, id, handle: `worker${i}`, name: id, model: "test" })));
  const move = (...changes: ReturnType<typeof edge>[]) => setReportsTo(f, owner.id, org.id, changes);
  const state = () =>
    db
      .select({ id: schema.agents.id, to: schema.agents.reportsToAgentId })
      .from(schema.agents)
      .orderBy(schema.agents.id);
  for (const [x, y, z] of [
    [a, b, c],
    [b, c, a],
    [c, a, b],
  ] as const) {
    await move(edge(x, y), edge(z, x));
    const before = await state();
    for (const changes of [
      [edge(x, null), edge(y, x)],
      [edge(x, d), edge(x, null), edge(y, z)],
      [edge(z, null), edge(x, null), edge(y, z), edge(z, x), edge(y, d)],
    ]) {
      const { previous } = await move(...changes);
      expect(previous.length).toBeLessThanOrEqual(changes.length);
      await move(...previous);
      expect(await state()).toEqual(before);
    }
    await move(edge(z, null), edge(x, null));
  }
});

test("one write per batch, one ordered audit per transition, and a late refusal rolls back everything", async () => {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const ids = Array.from({ length: 100 }, () => crypto.randomUUID());
  await db
    .insert(schema.agents)
    .values(ids.map((id, i) => ({ orgId: org.id, id, handle: `worker${i}`, name: id, model: "test" })));
  const audit = () =>
    db
      .select({ details: schema.auditLog.details, target: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "agent.reports_to_changed"))
      .orderBy(schema.auditLog.seq);
  const changes = ids.flatMap((id) => [edge(id, agent.id), edge(id, null)]);
  await expect(setReportsTo(f, owner.id, org.id, [...changes.slice(0, -1), edge(agent.id, agent.id)])).rejects.toThrow(
    "itself",
  );
  expect(await audit()).toEqual([]);
  const { queries } = await countQueries(() => setReportsTo(f, owner.id, org.id, changes));
  expect(await audit()).toEqual(
    ids.flatMap((target) => [
      { target, details: { from: null, to: agent.id } },
      { target, details: { from: agent.id, to: null } },
    ]),
  );
  expect(queries).toBeLessThanOrEqual(12);
});

test.skipIf(!process.env.TEST_DATABASE_URL)("opposing simultaneous edits cannot both commit", async () => {
  const f = await setup();
  const { db, org, owner, agent } = f;
  const a = agent.id,
    b = crypto.randomUUID();
  await db.insert(schema.agents).values({ id: b, orgId: org.id, handle: "second", name: "Second", model: "test" });
  for (let i = 0; i < 5; i++) {
    const result = await Promise.allSettled(
      [edge(a, b), edge(b, a)].map((e) => setReportsTo(f, owner.id, org.id, [e])),
    );
    expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = result.find((r) => r.status === "rejected");
    expect(failed?.reason.message).toContain("loop");
    await setReportsTo(f, owner.id, org.id, [edge(a, null), edge(b, null)]);
  }
});
