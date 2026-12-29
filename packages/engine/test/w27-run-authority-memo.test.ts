import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, type Executor, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  createAgentRuns,
  enableCaches,
  insertMessage,
  type RoutineBrief,
  runAuthority,
  runAuthorityById,
  saveAgentStyle,
  TECHNICAL_STYLE_LINE,
} from "../src";
import { caches, clearRunReadMemo, withRunReadMemo } from "../src/cache";
import { personNotes } from "../src/context/person-notes";
import { addMember, type Fixture, setup } from "./fixtures";

let fixtures: Fixture[] = [];

afterEach(async () => {
  enableCaches(false);
  const current = fixtures;
  fixtures = [];
  for (const fx of current) await fx.close();
});

async function newFixture() {
  const fx = await setup();
  fixtures.push(fx);
  return fx;
}

const byPerson = (fx: Fixture, body: string, meta: Record<string, unknown> = {}, createdAt?: Date) =>
  insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: { type: "person", userId: fx.owner.id },
    body,
    meta,
    ...(createdAt ? { createdAt } : {}),
  });

const byAgent = (fx: Fixture, body: string, runId: string | null, meta: Record<string, unknown> = {}) =>
  insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: runId
      ? { type: "agent", agentId: fx.agent.id, runId, hop: 1 }
      : { type: "agent", agentId: fx.agent.id, runId: null, hop: 1, stretchId: null },
    body,
    meta,
  });

async function runFor(fx: Fixture, messageId: string, options: { background?: boolean } = {}) {
  const [message] = await fx.db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
  if (!message) throw new Error("no message");
  const [run] = await fx.db.transaction((tx) =>
    createAgentRuns(tx, message as never, [fx.agent.id], "mention", options.background ? { background: true } : {}),
  );
  if (!run) throw new Error("no run");
  return run;
}

const makeBrief = (fx: Fixture, over: Partial<RoutineBrief> = {}): RoutineBrief => ({
  routineId: crypto.randomUUID(),
  routineRunId: crypto.randomUUID(),
  name: "Check deploys",
  creatorUserId: fx.owner.id,
  deliverTo: { channelId: fx.general.id, threadId: null },
  access: "act",
  report: "when_new",
  trigger: "schedule",
  dueAt: new Date().toISOString(),
  ...over,
});

/** Wraps an executor with a fixed per-query delay to measure multi-call RTT savings deterministically. */
function withSimulatedRtt(db: Executor, rttMs: number): Executor {
  const wrap = (target: object): unknown =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const val = Reflect.get(obj, prop, receiver);
        if (prop === "then" && typeof val === "function") {
          return (onFulfilled: unknown, onRejected: unknown) =>
            new Promise((resolve) => setTimeout(resolve, rttMs)).then(() =>
              (val as (ok: unknown, err: unknown) => unknown).call(obj, onFulfilled, onRejected),
            );
        }
        if (typeof val === "function") {
          return (...args: unknown[]) => {
            const res = (val as (...a: unknown[]) => unknown).apply(obj, args);
            if (res && (typeof res === "object" || typeof res === "function")) {
              return wrap(res as object);
            }
            return res;
          };
        }
        return val;
      },
    });
  return wrap(db) as Executor;
}

describe("runAuthority per-run memoization", () => {
  test("10x repeated calls inside a run resolve the chain once (both 3-hop and 20-hop deep chains)", async () => {
    const fx = await newFixture();
    await fx.db.update(schema.agents).set({ taskLimit: 32 }).where(eq(schema.agents.id, fx.agent.id));

    const ask = await byPerson(fx, "@dev acompanha o deploy");
    let chainRun = await runFor(fx, ask.id);
    for (let i = 0; i < 3; i++) {
      chainRun = await runFor(fx, (await byAgent(fx, `hop ${i}`, chainRun.id)).id);
    }

    const single = await countQueries(() => runAuthority(fx.db, chainRun));
    expect(single.result).toEqual({ kind: "person", personId: fx.owner.id });
    expect(single.queries).toBe(7);

    const memoized = await countQueries(() =>
      withRunReadMemo(async () => {
        const out = [];
        for (let i = 0; i < 10; i++) out.push(await runAuthority(fx.db, chainRun));
        return out;
      }),
    );
    expect(memoized.queries).toBe(single.queries);
    for (const entry of memoized.result) expect(entry).toEqual({ kind: "person", personId: fx.owner.id });

    // Simulated 5ms DB RTT: 10 memoized calls pay ~1x chain walk instead of 10x.
    const rttDb = withSimulatedRtt(fx.db, 5);
    const t0 = performance.now();
    await withRunReadMemo(async () => {
      for (let i = 0; i < 10; i++) await runAuthority(rttDb, chainRun);
    });
    const elapsedMs = performance.now() - t0;
    // 70 queries * 5ms would exceed 350ms; 7 queries * 5ms stays well below 200ms.
    expect(elapsedMs).toBeLessThan(250);

    // Large/degraded case: 20-hop deep chain across 10 calls executes 41 queries instead of 410.
    let deepRun = chainRun;
    for (let i = 0; i < 17; i++) {
      deepRun = await runFor(fx, (await byAgent(fx, `deep ${i}`, deepRun.id)).id);
    }
    const deep = await countQueries(() =>
      withRunReadMemo(async () => {
        for (let i = 0; i < 10; i++) {
          expect(await runAuthority(fx.db, deepRun)).toEqual({ kind: "person", personId: fx.owner.id });
        }
      }),
    );
    expect(deep.queries).toBe(41);
  });

  test("auto-invalidates when steeredBy or steeredRelayed changes, and clears with clearRunReadMemo", async () => {
    const fx = await newFixture();
    const bia = await addMember(fx.db, fx.org.id, "member", "bia");
    const own = await byAgent(fx, "Lembrete próprio", null);
    const run = await runFor(fx, own.id);

    await withRunReadMemo(async () => {
      // Unsteered unattended run.
      expect(await runAuthority(fx.db, run)).toEqual({ kind: "unattended", personId: null, reason: "agent" });

      // Steered by owner (copy with transcript).
      expect(await runAuthority(fx.db, { ...run, transcript: { messages: [], steeredBy: fx.owner.id } })).toEqual({
        kind: "person",
        personId: fx.owner.id,
      });

      // Mutating transcript in place on the same run object still produces a distinct memo key.
      const mutable: {
        id: string;
        orgId: string;
        triggerMessageId: string;
        background: boolean;
        transcript: Record<string, unknown>;
      } = {
        id: run.id,
        orgId: run.orgId,
        triggerMessageId: run.triggerMessageId,
        background: run.background,
        transcript: { messages: [] },
      };
      expect(await runAuthority(fx.db, mutable)).toEqual({ kind: "unattended", personId: null, reason: "agent" });
      mutable.transcript.steeredBy = bia.id;
      expect(await runAuthority(fx.db, mutable)).toEqual({ kind: "person", personId: bia.id });
      mutable.transcript.steeredRelayed = true;
      expect(await runAuthority(fx.db, mutable)).toEqual({ kind: "person", personId: bia.id, relayed: true });

      // clearRunReadMemo forces fresh evaluation on the next call.
      clearRunReadMemo();
      const afterClear = await countQueries(() => runAuthority(fx.db, run));
      expect(afterClear.queries).toBeGreaterThan(0);
      expect(afterClear.result).toEqual({ kind: "unattended", personId: null, reason: "agent" });
    });
  });

  test("isolates distinct databases and transactions with zero cross-DB leakage", async () => {
    const fx1 = await newFixture();
    const fx2 = await newFixture();

    const msg1 = await byPerson(fx1, "@dev check 1");
    const run1 = await runFor(fx1, msg1.id);
    const msg2 = await byPerson(fx2, "@dev check 2");
    const run2 = await runFor(fx2, msg2.id);

    // Distinct executors inside the same run memo never bleed into each other.
    await withRunReadMemo(async () => {
      expect(await runAuthority(fx1.db, run1)).toEqual({ kind: "person", personId: fx1.owner.id });
      // Passing run1's ids against fx2.db must not return fx1's cached person.
      expect(await runAuthority(fx2.db, run1)).toEqual({ kind: "unattended", personId: null, reason: "agent" });
      expect(await runAuthority(fx2.db, run2)).toEqual({ kind: "person", personId: fx2.owner.id });
    });

    // Transactions bypass the shared run memo so uncommitted changes inside `tx` are always observed.
    const brief1 = makeBrief(fx1, { creatorUserId: fx1.owner.id });
    const bgTrigger = await byPerson(fx1, "Rotina", { routineBrief: brief1, background: true });
    const bgRun = await runFor(fx1, bgTrigger.id, { background: true });

    await withRunReadMemo(async () => {
      const outer = await runAuthority(fx1.db, bgRun);
      expect(outer).toEqual({ kind: "routine", personId: null, brief: brief1 });

      await fx1.db
        .transaction(async (tx) => {
          await tx
            .update(schema.messages)
            .set({ meta: { routineBrief: { ...brief1, creatorUserId: null }, background: true } })
            .where(eq(schema.messages.id, bgTrigger.id));
          const insideTx = await runAuthority(tx, bgRun);
          expect(insideTx).toEqual({
            kind: "routine",
            personId: null,
            brief: { ...brief1, creatorUserId: null },
          });
          tx.rollback();
        })
        .catch(() => {});

      // Root db still sees committed state unaffected by rolled-back tx.
      expect(await runAuthority(fx1.db, bgRun)).toEqual({ kind: "routine", personId: null, brief: brief1 });
    });
  });

  test("evicts rejected promises immediately so retries succeed", async () => {
    const fx = await newFixture();
    const ask = await byPerson(fx, "@dev status");
    const run = await runFor(fx, ask.id);

    let failOnce = true;
    const flakyDb = new Proxy(fx.db, {
      get(target, prop, receiver) {
        if (prop === "select" && failOnce) {
          failOnce = false;
          return () => {
            throw new Error("transient DB failure");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Executor;

    await withRunReadMemo(async () => {
      await expect(runAuthority(flakyDb, run)).rejects.toThrow("transient DB failure");
      // Next call must not replay the rejected promise and must resolve cleanly.
      expect(await runAuthority(flakyDb, run)).toEqual({ kind: "person", personId: fx.owner.id });
    });
  });

  test("coalesces concurrent background calls outside withRunReadMemo via single-flight", async () => {
    const fx = await newFixture();
    const brief = makeBrief(fx);
    const trigger = await byPerson(fx, "Check", { routineBrief: brief, background: true });
    const bgRun = await runFor(fx, trigger.id, { background: true });

    const burst = await countQueries(() => Promise.all(Array.from({ length: 10 }, () => runAuthority(fx.db, bgRun))));
    expect(burst.queries).toBe(1);
    for (const auth of burst.result) {
      expect(auth).toEqual({ kind: "routine", personId: null, brief });
    }
  });

  test("runAuthorityById avoids duplicate steeredRelayed query when transcriptKeys already projected it", async () => {
    const fx = await newFixture();
    const own = await byAgent(fx, "Own note", null);
    const run = await runFor(fx, own.id);
    await fx.db
      .update(schema.agentRuns)
      .set({ transcript: { steeredBy: fx.owner.id } })
      .where(eq(schema.agentRuns.id, run.id));

    enableCaches(true);
    // Warm run header + message root.
    expect(await runAuthorityById(fx.db, fx.org.id, run.id)).toEqual({ kind: "person", personId: fx.owner.id });
    const warm = await countQueries(() => runAuthorityById(fx.db, fx.org.id, run.id));
    expect(warm.result).toEqual({ kind: "person", personId: fx.owner.id });
    expect(warm.queries).toBe(1);

    // Still honors steeredRelayed: true when stored in DB.
    await fx.db
      .update(schema.agentRuns)
      .set({ transcript: { steeredBy: fx.owner.id, steeredRelayed: true } })
      .where(eq(schema.agentRuns.id, run.id));
    const relayed = await countQueries(() => runAuthorityById(fx.db, fx.org.id, run.id));
    expect(relayed.result).toEqual({ kind: "person", personId: fx.owner.id, relayed: true });
    expect(relayed.queries).toBe(1);
  });
});

describe("background run recentMessages cache and UUIDv7 partition pruning", () => {
  test("hits caches.recentMessages (0 queries) on warm cache and uses UUIDv7 partition bounds on miss", async () => {
    const fx = await newFixture();
    const brief = makeBrief(fx);
    enableCaches(true);
    const trigger = await byPerson(fx, "Monitor inbox", { routineBrief: brief, background: true });
    const bgRun = await runFor(fx, trigger.id, { background: true });

    // Warm recentMessages: 0 SQL queries across 10 calls.
    caches.recentMessages.set(`${fx.org.id}:${trigger.id}`, trigger);
    const warm = await countQueries(async () => {
      for (let i = 0; i < 10; i++) {
        expect(await runAuthority(fx.db, bgRun)).toEqual({ kind: "routine", personId: null, brief });
      }
    });
    expect(warm.queries).toBe(0);

    // Evict recentMessages & orgResources: cold miss uses UUIDv7 created_at bounds and caches the brief.
    caches.recentMessages.delete(`${fx.org.id}:${trigger.id}`);
    caches.orgResources.clear();
    const coldStmts = await statementsDuring(async () => {
      for (let i = 0; i < 10; i++) {
        expect(await runAuthority(fx.db, bgRun)).toEqual({ kind: "routine", personId: null, brief });
      }
    });
    expect(coldStmts).toHaveLength(1);
    expect(coldStmts[0]).toContain('"messages"');
    expect(coldStmts[0]).toContain('"created_at" >=');
    expect(coldStmts[0]).toContain('"created_at" <=');
  });

  test("falls back cleanly when a background trigger was stored outside its UUIDv7 timestamp window or has a UUIDv4 id", async () => {
    const fx = await newFixture();
    const brief = makeBrief(fx);

    // Backdated 48 hours relative to the UUIDv7 timestamp.
    const oldDate = new Date(Date.now() - 48 * 3600_000);
    const backdated = await byPerson(fx, "Old routine", { routineBrief: brief, background: true }, oldDate);
    const backdatedRun = await runFor(fx, backdated.id, { background: true });
    expect(await runAuthority(fx.db, backdatedRun)).toEqual({ kind: "routine", personId: null, brief });

    // Non-UUIDv7 (UUIDv4) trigger id skips the window in 1 query.
    const v4Id = crypto.randomUUID();
    await fx.db.insert(schema.messages).values({
      id: v4Id,
      orgId: fx.org.id,
      channelId: fx.general.id,
      authorType: "person",
      authorUserId: fx.owner.id,
      body: "UUIDv4 brief",
      meta: { routineBrief: brief, background: true },
    });
    const v4Run = await runFor(fx, v4Id, { background: true });
    const v4Stmts = await statementsDuring(() => runAuthority(fx.db, v4Run));
    expect(v4Stmts).toHaveLength(1);
    expect(v4Stmts[0]).not.toContain('"created_at"');
    expect(await runAuthority(fx.db, v4Run)).toEqual({ kind: "routine", personId: null, brief });
  });

  test("routine_report feedingBrief hits runHeaders + recentMessages caches with 0 SQL queries", async () => {
    const fx = await newFixture();
    const brief = makeBrief(fx);
    enableCaches(true);
    const fired = await byPerson(fx, "Check checkout", { routineBrief: brief, background: true });
    const bgRun = await runFor(fx, fired.id, { background: true });
    const report = await byAgent(fx, "Error in checkout", null, {
      notice: { kind: "routine_handoff", text: "Error", from: "Routine", refs: { runId: bgRun.id } },
    });
    const woken = await runFor(fx, report.id);

    // First call primes caches (messageRoots, runHeaders, orgResources/recentMessages).
    const first = await runAuthority(fx.db, woken);
    expect(first).toEqual({ kind: "unattended", personId: null, reason: "routine_report", brief });

    // 10 subsequent calls outside withRunReadMemo execute 0 SQL queries.
    const repeated = await countQueries(async () => {
      for (let i = 0; i < 10; i++) {
        expect(await runAuthority(fx.db, woken)).toEqual(first);
      }
    });
    expect(repeated.queries).toBe(0);
  });
});

describe("personNotes optimizations and behavior preservation", () => {
  test("non-human triggers reuse memoized/pre-resolved authority and skip work when style is unwanted or nobody is behind", async () => {
    const fx = await newFixture();
    await saveAgentStyle(fx.db, fx.org.id, fx.owner.id, "technical");

    const ask = await byPerson(fx, "@dev olha os testes");
    const firstRun = await runFor(fx, ask.id);
    const handed = await byAgent(fx, "@dev verifica o log", firstRun.id);
    const chainedRun = await runFor(fx, handed.id);

    // style: false short-circuits with 0 SQL queries.
    const noStyle = await countQueries(() => personNotes(fx.db, chainedRun, null, { language: true, style: false }));
    expect(noStyle.result).toEqual([]);
    expect(noStyle.queries).toBe(0);

    // Inside a run where runAuthority already resolved, personNotes runs only agentStyleOf (1 query, not 4).
    const insideRun = await withRunReadMemo(async () => {
      const auth = await runAuthority(fx.db, chainedRun);
      expect(auth).toEqual({ kind: "person", personId: fx.owner.id });
      return countQueries(() => personNotes(fx.db, chainedRun, null, { language: true, style: true }));
    });
    expect(insideRun.result).toEqual([TECHNICAL_STYLE_LINE]);
    expect(insideRun.queries).toBe(1);

    // Passing pre-resolved authority skips runAuthority even outside withRunReadMemo.
    const withPreResolved = await countQueries(() =>
      personNotes(fx.db, chainedRun, null, { language: true, style: true }, { kind: "person", personId: fx.owner.id }),
    );
    expect(withPreResolved.result).toEqual([TECHNICAL_STYLE_LINE]);
    expect(withPreResolved.queries).toBe(1);

    // Unattended run with nobody behind it skips agentStyleOf completely when authority is already resolved.
    const unattended = await runFor(fx, (await byAgent(fx, "Aviso solto", null)).id);
    const nobody = await countQueries(() =>
      personNotes(
        fx.db,
        unattended,
        null,
        { language: true, style: true },
        { kind: "unattended", personId: null, reason: "agent" },
      ),
    );
    expect(nobody.result).toEqual([]);
    expect(nobody.queries).toBe(0);

    // With caches enabled and style warm: 0 SQL queries total for non-human trigger.
    enableCaches(true);
    await personNotes(fx.db, chainedRun, null, { language: true, style: true });
    const warmNonHuman = await countQueries(() =>
      personNotes(fx.db, chainedRun, null, { language: true, style: true }),
    );
    expect(warmNonHuman.result).toEqual([TECHNICAL_STYLE_LINE]);
    expect(warmNonHuman.queries).toBe(0);
  });

  test("human triggers avoid unnecessary joins on single-field reads and partial cache misses", async () => {
    const fx = await newFixture();
    await fx.db.update(schema.users).set({ locale: "pt-BR" }).where(eq(schema.users.id, fx.owner.id));
    await saveAgentStyle(fx.db, fx.org.id, fx.owner.id, "technical");

    const ask = await byPerson(fx, "@dev resumo");
    const run = await runFor(fx, ask.id);

    // Neither language nor style wanted: 0 queries.
    const neither = await countQueries(() => personNotes(fx.db, run, fx.owner.id, { language: false, style: false }));
    expect(neither.result).toEqual([]);
    expect(neither.queries).toBe(0);

    // Style only (e.g. background routine / translation): queries organization_members directly without users join.
    const styleOnlyStmts = await statementsDuring(() =>
      personNotes(fx.db, run, fx.owner.id, { language: false, style: true }),
    );
    expect(styleOnlyStmts).toHaveLength(1);
    expect(styleOnlyStmts[0]).toContain('"organization_members"');
    expect(styleOnlyStmts[0]).not.toContain('"users"');
    expect(await personNotes(fx.db, run, fx.owner.id, { language: false, style: true })).toEqual([
      TECHNICAL_STYLE_LINE,
    ]);

    // Language only (e.g. agents' DM): queries users directly without organization_members join.
    const langOnlyStmts = await statementsDuring(() =>
      personNotes(fx.db, run, fx.owner.id, { language: true, style: false }),
    );
    expect(langOnlyStmts).toHaveLength(1);
    expect(langOnlyStmts[0]).toContain('"users"');
    expect(langOnlyStmts[0]).not.toContain('"organization_members"');
    const langNotes = await personNotes(fx.db, run, fx.owner.id, { language: true, style: false });
    expect(langNotes).toHaveLength(1);
    expect(langNotes[0]).toContain("pt-BR");

    // Both wanted with caches ON:
    enableCaches(true);
    // 1) Both cold -> single LEFT JOIN query populates both caches.
    const bothColdStmts = await statementsDuring(() =>
      personNotes(fx.db, run, fx.owner.id, { language: true, style: true }),
    );
    expect(bothColdStmts).toHaveLength(1);
    expect(bothColdStmts[0]).toContain('"users"');
    expect(bothColdStmts[0]).toContain('"organization_members"');

    // 2) Both warm -> 0 SQL queries.
    const bothWarm = await countQueries(() => personNotes(fx.db, run, fx.owner.id, { language: true, style: true }));
    expect(bothWarm.queries).toBe(0);
    expect(bothWarm.result).toHaveLength(2);
    expect(bothWarm.result[0]).toContain("pt-BR");
    expect(bothWarm.result[1]).toBe(TECHNICAL_STYLE_LINE);

    // 3) Partial miss (userLocales warm, agentStyle expired) -> single-table organization_members query.
    caches.orgResources.delete(`${fx.org.id}:agentStyle:${fx.owner.id}`);
    const missStyleStmts = await statementsDuring(() =>
      personNotes(fx.db, run, fx.owner.id, { language: true, style: true }),
    );
    expect(missStyleStmts).toHaveLength(1);
    expect(missStyleStmts[0]).toContain('"organization_members"');
    expect(missStyleStmts[0]).not.toContain('"users"');

    // 4) Partial miss (agentStyle warm, userLocales expired) -> single-table users query.
    caches.userLocales.delete(fx.owner.id);
    const missLocaleStmts = await statementsDuring(() =>
      personNotes(fx.db, run, fx.owner.id, { language: true, style: true }),
    );
    expect(missLocaleStmts).toHaveLength(1);
    expect(missLocaleStmts[0]).toContain('"users"');
    expect(missLocaleStmts[0]).not.toContain('"organization_members"');
  });
});
