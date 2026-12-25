import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { and, type Database, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { enqueueTeamWatches, enqueueTeamWeeks, knownTimeZone, nearTeamWeeks, runTeamWatch } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  setSystemTime();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const HOUR = 3_600_000;
/** Thursday 2026-11-05, 13:00 UTC: 10:00 in São Paulo, an hour after the day's card is due there. */
const TEN = new Date("2026-11-05T13:00:00Z");

const liveIn = (userId: string, timezone: string) =>
  f.db
    .update(schema.organizationMembers)
    .set({ timezone })
    .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, userId)));

/** A database that only answers the catalog's read, each time with the next of `answers`. */
const catalog = (...answers: (string[] | Error)[]) => {
  const read = { count: 0 };
  const execute = async () => {
    const answer = answers[Math.min(read.count++, answers.length - 1)] ?? [];
    if (answer instanceof Error) throw answer;
    return { rows: answer.map((name) => ({ name })) };
  };
  return { db: { execute } as unknown as Database, read };
};

describe("the database's time zone names", () => {
  test("the sweeps and the reminder read them once between them", async () => {
    f = await setup({ rightHand: true });
    const statements = await statementsDuring(async () => {
      for (const minutes of [0, 10]) {
        const now = new Date(TEN.getTime() + minutes * 60_000);
        await enqueueTeamWatches(f.db, now);
        await enqueueTeamWeeks(f.db, now);
        await runTeamWatch(f.jobDeps, f.org.id, now);
      }
      expect(await knownTimeZone(f.db, "America/Sao_Paulo")).toBe(true);
    });
    expect(statements.filter((s) => s.includes("pg_timezone_names"))).toHaveLength(1);
  });

  test("a stored zone the database doesn't know falls back, and nobody else's card is lost", async () => {
    f = await setup({ rightHand: true });
    await f.db
      .insert(schema.organizationSettings)
      .values({ orgId: f.org.id, timezone: "America/Sao_Paulo" })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { timezone: "America/Sao_Paulo" } });
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await liveIn(f.owner.id, "Nowhere/Here");
    const near = await nearTeamWeeks(f.db, TEN);
    expect(near.map((n) => n.user_id).sort()).toEqual([f.owner.id, bia.id].sort());
    expect(near.find((n) => n.user_id === f.owner.id)?.day_tz).toBe("America/Sao_Paulo");
  });

  test("a zone stored in another case is still the person's", async () => {
    f = await setup({ rightHand: true });
    await liveIn(f.owner.id, "aMERICA/sao_PAULO");
    const [near] = await nearTeamWeeks(f.db, TEN);
    expect(near?.day_tz).toBe("aMERICA/sao_PAULO");
  });

  test("an empty or a failed read is tried again, a good one is kept for a day", async () => {
    const { db, read } = catalog([], new Error("connection lost"), ["UTC"], ["UTC", "Europe/Kyiv"]);
    expect(await knownTimeZone(db, "UTC")).toBe(false);
    await expect(knownTimeZone(db, "UTC")).rejects.toThrow("connection lost");
    expect(await knownTimeZone(db, "UTC")).toBe(true);
    expect(await knownTimeZone(db, "Europe/Kyiv")).toBe(false);
    expect(read.count).toBe(3);
    setSystemTime(new Date(Date.now() + 25 * HOUR));
    expect(await knownTimeZone(db, "Europe/Kyiv")).toBe(true);
    expect(read.count).toBe(4);
  });

  test("two asks at once share one read", async () => {
    const { db, read } = catalog(["UTC"]);
    expect(await Promise.all([knownTimeZone(db, "UTC"), knownTimeZone(db, "Mars/Base")])).toEqual([true, false]);
    expect(read.count).toBe(1);
  });
});
