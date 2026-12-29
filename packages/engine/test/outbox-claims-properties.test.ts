import { afterEach, beforeEach, expect, test } from "bun:test";
import { countQueries, type Database, inArray, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { geminiRetryAt, ProviderError } from "@dougbot/providers";
import {
  claimJobs,
  completeJob,
  DEFAULT_LEASE_MS,
  drainOutbox,
  enqueueMany,
  failJob,
  type JobContext,
  type OutboxJob,
  processOutbox,
  RETRY_BACKOFF_MS,
  releaseJobs,
  renewLease,
} from "../src/outbox";
import { waitUntil } from "./wait-for-writer";

let db: Database;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(() => close());

const now = new Date("2031-02-01T10:00:00Z");
const options = { workerId: "one", now };
const expires = new Date(+now + DEFAULT_LEASE_MS);
const later = new Date(+expires + 1);
const rows = () => db.select().from(schema.outbox).orderBy(schema.outbox.id);
const jobs = (n: number, kind = "work") =>
  Array.from({ length: n }, (_, i) => ({ kind, orgId: null, payload: { i }, runAt: now }));

// a291d76bfa, 7f848da2b9
for (const reason of ["expired", "released", "handback"] as const) {
  test(`older handlers lose every write after a claim is ${reason}, even if the worker ID is reused`, async () => {
    for (const n of [2, 1, 7])
      for (const workerId of ["one", "two"]) {
        await db.delete(schema.outbox);
        await enqueueMany(db, jobs(n));
        const gate = Promise.withResolvers<void>();
        const started: [OutboxJob, JobContext][] = [];
        const original = processOutbox(
          db,
          {
            work: async (job, ctx) => {
              started.push([job, ctx]);
              await gate.promise;
            },
          },
          options,
        );
        let expected: OutboxJob[] = [];
        try {
          await waitUntil(async () => started.length === n, "all handlers");
          if (reason === "released") expect(await releaseJobs(db, options.workerId, now)).toBe(n);
          if (reason === "handback")
            for (const [job] of started) await failJob(db, job, { handback: true }, { retryable: true, now });
          if (reason === "expired") expect(await claimJobs(db, { workerId, now: expires })).toHaveLength(0);
          const next = await claimJobs(db, { workerId, now: reason === "expired" ? later : now });
          expect(next).toHaveLength(n);
          expect(next.every((j) => j.attempts === (reason === "expired" ? 2 : 1))).toBe(true);
          expected = await rows();
          for (const [job, ctx] of started) {
            expect(await ctx.owned?.()).toBe(false);
            expect(await renewLease(db, job)).toBe(false);
            expect(await completeJob(db, job)).toBe(false);
            for (const retryable of [true, false]) await failJob(db, job, new Error("stale"), { retryable });
          }
        } finally {
          gate.resolve();
          await original;
        }
        expect(await rows()).toEqual(expected);
      }
  });
}

// 578ad6cec7
test("successful siblings finish while one handler is still running", async () => {
  for (const n of [2, 9]) {
    await db.delete(schema.outbox);
    await enqueueMany(db, jobs(n));
    const gate = Promise.withResolvers<void>();
    const run = processOutbox(
      db,
      {
        work: async (job) => {
          if (job.payload.i === 0) await gate.promise;
        },
      },
      options,
    );
    try {
      await waitUntil(
        async () => (await rows()).filter((j) => j.status === "done").length === n - 1,
        "completed siblings",
      );
      expect((await claimJobs(db, { workerId: "two", now: later })).map((j) => j.payload.i)).toEqual([0]);
    } finally {
      gate.resolve();
      await run;
    }
  }
});

test("final expirations cost one lane update, preserve diagnostics and consume no handler slots", async () => {
  for (const n of [1, 8, 129]) {
    await db.delete(schema.outbox);
    await db.insert(schema.outbox).values(
      jobs(n).map(({ runAt, ...j }, i) => ({
        ...j,
        nextAttemptAt: runAt,
        status: "processing" as const,
        lockedBy: "dead",
        lockedUntil: expires,
        attempts: 1 + (i % 3),
        maxAttempts: 1 + (i % 3),
        lastError: i % 2 ? "prior" : null,
        lastErrorStatus: i % 2 ? 429 : null,
      })),
    );
    const failed: string[] = [];
    const { queries, result } = await countQueries(() =>
      claimJobs(db, { ...options, now: later, batchSize: n, onError: (job) => failed.push(job.id) }),
    );
    expect(result).toHaveLength(0);
    const saved = await rows();
    expect(failed.sort()).toEqual(saved.map((j) => j.id));
    for (const j of saved)
      expect(j).toMatchObject({
        status: "failed",
        lockedUntil: null,
        attempts: j.maxAttempts + 1,
        lastError: Number(j.payload.i) % 2 ? "prior" : "lease expired on the final attempt",
        lastErrorStatus: Number(j.payload.i) % 2 ? 429 : null,
      });
    expect(queries).toBeLessThanOrEqual(2);
  }
});

test("an entire batch of final expirations cannot end a drain with due work left", async () => {
  for (const batchSize of [1, 3, 17]) {
    await db.delete(schema.outbox);
    await enqueueMany(
      db,
      jobs(batchSize * 2).map((j) => ({ ...j, maxAttempts: 1 })),
    );
    await claimJobs(db, { ...options, batchSize: batchSize * 2 });
    await enqueueMany(
      db,
      jobs(1).map((j) => ({ ...j, runAt: later })),
    );
    const seen: string[] = [];
    expect(
      await drainOutbox(
        db,
        {
          work: async (j) => {
            seen.push(j.id);
          },
        },
        { now: later, batchSize },
      ),
    ).toBe(1);
    expect(seen).toHaveLength(1);
    expect((await rows()).every((j) => j.status === "done" || j.status === "failed")).toBe(true);
  }
});

test("malformed references cannot block other jobs or match an existing run", async () => {
  for (const key of ["runId", "routineRunId"]) {
    const kind = key === "runId" ? "agent_run.execute" : "routine.run";
    const bad = ["-".repeat(36), "b".repeat(36), `-${"a".repeat(35)}`, null, false, {}, []];
    await enqueueMany(db, [
      ...jobs(1),
      ...bad.map((value) => ({ orgId: null, kind, runAt: now, payload: { [key]: value } })),
    ]);
    const got = await claimJobs(db, options);
    expect(got.filter((j) => !j.long)).toHaveLength(1);
    expect(got.filter((j) => j.long && j.background === (key === "routineRunId"))).toHaveLength(bad.length);
  }
});

test("only registered handlers can succeed, even for names inherited from Object", async () => {
  const keys = Object.getOwnPropertyNames(Object.prototype);
  await enqueueMany(
    db,
    keys.flatMap((k) => jobs(1, k)),
  );
  await processOutbox(db, {}, options);
  expect(
    (await rows()).filter((j) => j.status === "failed" && j.lastError === `no handler for job kind ${j.kind}`),
  ).toHaveLength(keys.length);
});

// f52b0d65bb, 1fcd912418. Independent ordering by held count, then position, then actual due time.
test("turns span both sides of the probe limit, even for an unscoped kind named after a workspace", async () => {
  const [org] = await db.insert(schema.organizations).values({ name: "turns" }).returning();
  if (!org) throw Error("missing organization");
  const orgId = org.id;
  for (const n of [3, 20, 64, 65, 112]) {
    for (const width of [1, 2, 7, 64, 125]) {
      await db.delete(schema.outbox);
      const due = jobs(n).map((job, i) => ({
        ...job,
        orgId: i % 7 ? null : orgId,
        kind: i % 7 ? orgId : "work",
        runAt: new Date(+now - n + i),
      }));
      const held = n % 2;
      if (held)
        await db.insert(schema.outbox).values({
          orgId,
          kind: "work",
          payload: {},
          status: "processing",
          lockedBy: "elsewhere",
          lockedUntil: expires,
        });
      await enqueueMany(db, due);
      const counts = [0, held];
      const ordered = due
        .map((j) => {
          const key = j.orgId ? 1 : 0;
          const turn = (counts[key] ?? 0) + 1;
          counts[key] = turn;
          return { turn, i: j.payload.i };
        })
        .sort((a, b) => a.turn - b.turn || a.i - b.i)
        .slice(0, width);
      const got = await claimJobs(db, { ...options, batchSize: width });
      expect(got.map((j) => j.payload.i).sort()).toEqual(ordered.map((r) => r.i).sort());
    }
  }
});

// A second connection can hold every job in the old pre-lock window, even across workspaces.
test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a locked prefix never hides later free turns or leaves a batch partially filled",
  async () => {
    const [org] = await db.insert(schema.organizations).values({ name: "blocked" }).returning();
    if (!org) throw Error("missing organization");
    for (const batchSize of [1, 2, 20]) {
      for (const shared of [false, true]) {
        await db.delete(schema.outbox);
        const prefix = 64 + 2 * batchSize;
        const due = jobs(prefix + batchSize + 2).map((job, i) => ({
          ...job,
          // Interleave equal-length queues with unique times, or tie by ID within one queue.
          orgId: shared && i % 2 ? org.id : null,
          runAt: shared ? new Date(+now - prefix - batchSize - 2 + i) : now,
        }));
        await enqueueMany(db, due);
        const ordered = await rows();
        if (shared) ordered.sort((a, b) => +a.nextAttemptAt - +b.nextAttemptAt);
        const free = ordered.filter((_, i) => i >= prefix || (batchSize > 1 && i === 0));
        const locked = ordered.filter((j) => !free.includes(j)).map((j) => j.id);
        await db.transaction(async (tx) => {
          await tx.select().from(schema.outbox).where(inArray(schema.outbox.id, locked)).for("update");
          const got = await claimJobs(db, { ...options, batchSize });
          expect(got.map((j) => j.id).sort()).toEqual(
            free
              .slice(0, batchSize)
              .map((j) => j.id)
              .sort(),
          );
        });
      }
    }
  },
);

// f8f4a0b4bf, f52b0d65bb, 1b8676187a. No import, routine or push may take a reserved slot.
test("a truncated probe never hides a lane or relaxes a cap", async () => {
  for (const n of [1, 65])
    for (const maxQuick of [0, 2])
      for (const maxLong of [0, 3, 7])
        for (const [maxTeamImports, importFirst] of [
          [0, true],
          [1, true],
          [1, false],
        ] as const) {
          await db.delete(schema.outbox);
          const entries = [
            ...jobs(n, "push.send"),
            ...jobs(n, "routine.run"),
            ...jobs(2, "doug_team.skills").map((j) => ({ ...j, runAt: new Date(+now - (importFirst ? 2 : 0)) })),
            ...jobs(2, "org.delete").map((j) => ({ ...j, runAt: new Date(+now - 1) })),
            ...jobs(3),
          ];
          await enqueueMany(db, maxTeamImports ? entries.reverse() : entries);
          const got = await claimJobs(db, {
            ...options,
            batchSize: 6,
            maxQuick,
            maxLong,
            maxTeamImports,
            maxBackground: 2,
            skipKinds: ["push.send"],
          });
          // Only the first pass admits imports. Exercise each winner explicitly
          // because SQL leaves equal-time turns in different workspaces unordered.
          const imports = importFirst && maxLong ? maxTeamImports : 0;
          const foreground = Math.min(6 - maxQuick, maxLong, 2 + imports);
          const background = Math.min(n, 2, 6 - maxQuick - foreground, maxLong - foreground);
          expect(got.filter((j) => !j.long).map((j) => j.kind)).toEqual(Array(maxQuick).fill("work"));
          expect(got.filter((j) => j.background).map((j) => j.kind)).toEqual(Array(background).fill("routine.run"));
          expect(got.filter((j) => j.kind === "doug_team.skills").length).toBe(imports);
          expect(got).toHaveLength(maxQuick + foreground + background);
        }
}, 30000);

test("simultaneous successes coalesce by claim while single completions report exactly one winner", async () => {
  for (const n of [2, 17, 65]) {
    await db.delete(schema.outbox);
    await enqueueMany(db, jobs(n));
    const { queries, result } = await countQueries(() =>
      processOutbox(db, { work: async () => {} }, { ...options, batchSize: n }),
    );
    expect(queries).toBeLessThanOrEqual(3);
    expect(result).toBe(n);
    expect((await rows()).every((j) => j.status === "done" && j.completedAt?.getTime() === +now)).toBe(true);
    await enqueueMany(db, jobs(1));
    const [job] = await claimJobs(db, options);
    if (!job) throw Error("missing job");
    expect((await Promise.all(Array.from({ length: n }, () => completeJob(db, job)))).filter(Boolean)).toHaveLength(1);
  }
});

// 7236781406. Exercise every step of the backoff, including attempts past the end of the schedule.
test("a provider can extend a retry up to the queue ceiling without spending the attempt early", async () => {
  for (const delay of [1, 5, 6, 30, 61, 120, 3600, 10800, 86400]) {
    const delays = [...RETRY_BACKOFF_MS, 10800000];
    await db.delete(schema.outbox);
    await db.insert(schema.outbox).values(
      delays.map((_, attempts) => ({
        kind: "limited",
        payload: {},
        attempts,
        maxAttempts: delays.length + 1,
        nextAttemptAt: now,
      })),
    );
    const limited = new ProviderError("rate limited by provider", true, 429);
    limited.retryNotBefore = geminiRetryAt("", [], String(delay), +now);
    const claimed = await claimJobs(db, options);
    expect(claimed).toHaveLength(delays.length);
    for (const job of claimed) expect(await failJob(db, job, limited, { retryable: true, now })).toBe("retry");
    for (const job of await rows()) {
      const backoff = delays[job.attempts - 1] ?? 0;
      const wait = Math.max(backoff, Math.min(delay * 1000, 10800000));
      expect(job.nextAttemptAt.getTime()).toBe(+now + wait);
    }
    const first = Math.max(5000, Math.min(delay * 1000, 10800000));
    expect(await claimJobs(db, { ...options, now: new Date(+now + first - 1) })).toHaveLength(0);
    expect(await claimJobs(db, { ...options, now: new Date(+now + first) })).toHaveLength(
      delays.filter((d) => d <= first).length,
    );
  }
});
