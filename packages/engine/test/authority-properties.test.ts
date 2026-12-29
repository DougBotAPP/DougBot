import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createAgent, createChannel, enableCaches, messageRoot, type RunAuthority, runAuthorityById } from "../src";
import { knownMessageRoot, MAX_AUTHORITY_CHAIN, type MessageRoot, runChain, steeredByOthers } from "../src/authority";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(async () => {
  setSystemTime();
  enableCaches(false);
  await f.close();
});

async function start(
  meta: Record<string, unknown>,
  opts: { background?: boolean; app?: boolean; transcript?: Record<string, unknown>; parent?: string } = {},
) {
  const orgId = f.org.id;
  const channelId = f.general.id;
  const [m] = await f.db
    .insert(schema.messages)
    .values({
      orgId,
      channelId,
      body: "test",
      meta,
      authorType: opts.app ? "app" : opts.background ? "person" : "agent",
      authorUserId: opts.background ? f.owner.id : null,
      agentRunId: opts.parent,
    })
    .returning();
  if (!m) throw Error("missing message");
  const [r] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      channelId,
      agentId: f.agent.id,
      trigger: "mention",
      hop: 1,
      triggerMessageId: m.id,
      threadRootId: m.id,
      transcript: opts.transcript,
      background: opts.background,
    })
    .returning();
  if (!r) throw Error("missing run");
  return r.id;
}

const nobody = { kind: "unattended", personId: null, reason: "agent" } as const;
const person = (personId: string, relayed: boolean): Extract<RunAuthority, { kind: "person" }> => ({
  kind: "person",
  personId,
  ...(relayed ? { relayed: true } : {}),
});

async function check(cases: Map<string, RunAuthority>, limit: number) {
  const other = crypto.randomUUID();
  for (const cache of [false, true]) {
    enableCaches(cache);
    const list = [...cases.keys()];
    for (const ids of [list, [...list].reverse().map((id) => id.toUpperCase())]) {
      const read = (org: string) => Promise.all(ids.map((id) => runAuthorityById(f.db, org, id)));
      const {
        result: [here, elsewhere],
        queries,
      } = await countQueries(() => Promise.all([read(f.org.id), read(other)]));
      expect(here).toEqual(ids === list ? [...cases.values()] : [...cases.values()].reverse());
      expect(elsewhere).toEqual(ids.map(() => nobody));
      expect(queries).toBeLessThanOrEqual(limit);
    }
  }
}

// 9791af0542, 141ce2e027, 76782742e9, a587bd9440. A server notice names its own person or no one.
test("parallel lookups keep notice authors and relayed flags separate from the run they refer to", async () => {
  const cases = new Map<string, RunAuthority>();
  const parent = await start({ notice: { kind: "github_event", refs: { personId: f.owner.id } } });
  const member = await addMember(f.db, f.org.id, "member", "guest");
  for (const kind of ["github_event", "portal_watch", "work_follow_up", "review_decision"]) {
    for (const personId of ["", member.id]) {
      for (const relayed of ["0", "1"]) {
        const id = await start({ notice: { kind, refs: { personId, relayed, runId: parent } } }, { parent });
        cases.set(id, personId ? person(personId, relayed === "1") : nobody);
      }
    }
  }
  // 0c9eb7de11. A missing or malformed run never inherits a parallel result.
  for (const id of ["bad-id", crypto.randomUUID()]) cases.set(id, nobody);
  await check(cases, 5);
});

// 2fa8155e52. A usage wait returns to its recorded run just like a machine or consultation result.
test("all supported return links lead to the recorded person across mixed paths", async () => {
  const cases = new Map<string, RunAuthority>();
  for (const relayed of ["0", "1"]) {
    const runId = await start({ notice: { kind: "portal_watch", refs: { personId: f.owner.id, relayed } } });
    for (const meta of [
      { usageWait: { runId } },
      { machineTask: { runId } },
      { machineAccess: { runId } },
      { notice: { kind: "consult_reply", refs: { runId } } },
    ]) {
      cases.set(await start(meta), person(f.owner.id, relayed === "1"));
    }
  }
  await check(cases, 5);
});

test("steering changes unattended work but cannot claim an app or meeting's outside words", async () => {
  const cases = new Map<string, RunAuthority>();
  for (let i = 0; i < 8; i++) {
    const transcript = { steeredBy: f.owner.id, steeredRelayed: i % 2 === 0 };
    const sessionId = String(i);
    cases.set(await start({}, { transcript }), person(f.owner.id, transcript.steeredRelayed));
    cases.set(await start({ app: { id: sessionId } }, { transcript, app: true }), {
      ...nobody,
      reason: "app",
      appId: sessionId,
    });
    for (const live of [true, false]) {
      const notice = { kind: live ? "meeting_request" : "wait_result", refs: { meetingSessionId: sessionId } };
      cases.set(await start({ notice }, { transcript }), {
        ...nobody,
        reason: "meeting",
        meetingSessionId: sessionId,
        ...(live ? { meetingLive: true as const } : {}),
      });
    }
  }
  for (const steeredBy of [null, 42, ""]) {
    cases.set(await start({}, { transcript: { steeredBy, steeredRelayed: "malformed" } }), nobody);
  }
  await check(cases, 4);
});

// c4fbef02a8, cb112d272d, aed7bbbfbc, c44c1fa9d5. Reports and replies keep the originating routine's own brief.
test("routine reports, direct results and follow-ups never acquire another routine's creator or brief", async () => {
  const cases = new Map<string, RunAuthority>();
  const member = await addMember(f.db, f.org.id, "member", "peer");
  for (const creatorUserId of [f.owner.id, member.id, null]) {
    const brief = {
      routineId: crypto.randomUUID(),
      routineRunId: crypto.randomUUID(),
      creatorUserId,
      name: String(creatorUserId),
      deliverTo: { channelId: f.general.id, threadId: null },
      access: "act",
      report: "always",
      trigger: "schedule",
      dueAt: new Date().toISOString(),
    } as const;
    const parent = await start({ routineBrief: brief }, { background: true });
    const report = await start({ notice: { kind: "routine_handoff", refs: { runId: parent } } });
    const child = await start({}, { parent });
    cases.set(parent, { kind: "routine", personId: null, brief });
    cases.set(child, { ...nobody, reason: "routine", brief });
    cases.set(report, { ...nobody, reason: "routine_report", brief });
    cases.set(await start({}, { parent: report }), { ...nobody, reason: "routine_report", brief });
  }
  await check(cases, 12);
});

test("a transaction sees each change to the person steering the run", async () => {
  const id = await start({});
  await f.db.transaction(async (tx) => {
    for (const transcript of [{ steeredBy: f.owner.id }, { steeredBy: f.owner.id, steeredRelayed: true }, {}]) {
      await tx.update(schema.agentRuns).set({ transcript }).where(eq(schema.agentRuns.id, id));
      expect(await runAuthorityById(tx, f.org.id, id)).toEqual(
        transcript.steeredBy ? person(f.owner.id, !!transcript.steeredRelayed) : nobody,
      );
    }
  });
});

test("neither committed nor rolled-back message roots cross a transaction boundary", async () => {
  const { db, org, owner, general } = f;
  enableCaches();
  for (const warm of [false, true]) {
    const id = crypto.randomUUID();
    const row = { id, orgId: org.id, channelId: general.id, body: "test", authorType: "agent" as const };
    if (warm) {
      await db.insert(schema.messages).values(row);
      expect(await messageRoot(db, org.id, id)).toEqual({ kind: "agent" });
    }
    const rollback = new Error("rollback");
    await expect(
      db.transaction(async (tx) => {
        if (warm) await tx.delete(schema.messages).where(eq(schema.messages.id, id));
        await tx
          .insert(schema.messages)
          .values({ ...row, authorType: "person", authorUserId: owner.id, origin: "app" });
        expect(await messageRoot(tx, org.id, id)).toEqual(person(owner.id, false));
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await messageRoot(db, org.id, id)).toEqual({ kind: "agent" });
  }
});

test("a cached suffix consumes the same authority depth as a cold walk", async () => {
  const { db, org, owner, agent, general } = f;
  const ids = Array.from({ length: MAX_AUTHORITY_CHAIN + 3 }, () => crypto.randomUUID());
  const links = ids.map((_, i) => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    channelId: general.id,
    authorType: "agent" as const,
    body: "link",
    meta: i ? { usageWait: { runId: ids[i - 1] } } : { notice: { kind: "github_event", refs: { personId: owner.id } } },
  }));
  for (let i = 0; i < ids.length; i += 100) {
    await db.insert(schema.messages).values(links.slice(i, i + 100));
    await db.insert(schema.agentRuns).values(
      links.slice(i, i + 100).map((m, j) => ({
        id: ids[i + j],
        orgId: org.id,
        channelId: general.id,
        agentId: agent.id,
        threadRootId: m.id,
        triggerMessageId: m.id,
        trigger: "mention" as const,
        hop: 1,
      })),
    );
  }
  enableCaches();
  // b4d7a7f210. Follow-ups within a day only need the newest link, even when every
  // wait outlasts the short cache. The age of the chain itself is unbounded.
  const waits = [30_001, 60_000, 3_600_000, 86_399_999];
  let now = Date.now();
  for (const [depth, m] of links.entries()) {
    now += waits[depth % waits.length] ?? 0;
    setSystemTime(new Date(now));
    const expected = depth <= MAX_AUTHORITY_CHAIN ? person(owner.id, false) : ({ kind: "agent" } as const);
    const read = () => messageRoot(db, org.id, m.id);
    const { queries, result } = await countQueries(read);
    expect(result).toEqual(expected);
    expect(queries).toBeLessThanOrEqual(depth <= MAX_AUTHORITY_CHAIN + 1 ? 2 : 4);
  }
  enableCaches(false);
  for (const m of links.slice(-3)) {
    const depth = links.indexOf(m);
    const id = ids[depth];
    if (!id) throw Error("missing run");
    const { result, queries } = await countQueries(() => runChain(db, org.id, id));
    expect(queries).toBe(1);
    expect(result).toEqual(
      depth <= MAX_AUTHORITY_CHAIN
        ? {
            runIds: ids.slice(0, depth + 1).reverse(),
            agentIds: [agent.id],
            rootMessageId: null,
          }
        : null,
    );
    const cold = await countQueries(() => knownMessageRoot(db, org.id, m.id));
    expect(cold.result).toEqual(depth <= MAX_AUTHORITY_CHAIN ? person(owner.id, false) : null);
    expect(cold.queries).toBeLessThanOrEqual(4);
  }
  // The final background run consumes no additional message edge, and its brief
  // is never itself cached as a trigger visited by the recursive read.
  const [first, second] = links;
  if (!first || !second || !ids[0]) throw Error("missing chain");
  await db.update(schema.agentRuns).set({ background: true }).where(eq(schema.agentRuns.id, ids[0]));
  const routine: MessageRoot = { kind: "routine", briefMessageId: first.id };
  for (const cache of [false, true]) {
    enableCaches(cache);
    for (const [i, m] of links.slice(-2).entries()) {
      expect(await knownMessageRoot(db, org.id, m.id)).toEqual(i === 0 ? routine : null);
    }
    const cached = await countQueries(() => knownMessageRoot(db, org.id, second.id));
    expect(cached.result).toEqual(routine);
    if (cache) expect(cached.queries).toBe(0);
    expect(await knownMessageRoot(db, org.id, first.id)).toEqual(person(owner.id, false));
  }
}, 30000);

test("2edbb3d585 every spelling of a delegation preserves who steered each link", async () => {
  const { db, org, owner, general } = f;
  const peer = await addMember(db, org.id, "member", "peer");
  const parent = await start({});
  const other = await start({});
  const via = parent.toUpperCase();
  const invalid = { runId: "invalid" };
  const good = { runId: via };
  for (const meta of [
    { notice: { refs: good }, machineTask: { runId: other } },
    { notice: { refs: invalid }, machineTask: good, machineAccess: { runId: other } },
    { machineTask: invalid, machineAccess: good, usageWait: { runId: other } },
    { machineAccess: invalid, usageWait: good },
  ]) {
    const id = await start(meta, { parent: other });
    for (const entry of [id, id.toUpperCase()]) {
      const chain = await runChain(db, org.id, entry);
      if (!chain) throw Error("missing chain");
      for (const runId of [other, parent, id]) {
        const [message] = await db
          .insert(schema.messages)
          .values({
            orgId: org.id,
            channelId: general.id,
            authorType: "person",
            authorUserId: peer.id,
            body: "test",
            meta: { steeredRunIds: [runId] },
            createdAt: new Date(Date.now() + 60_000),
          })
          .returning();
        if (!message) throw Error("missing message");
        expect(await steeredByOthers(db, org.id, owner.id, chain.runIds)).toBe(runId !== other);
        await db.delete(schema.messages).where(eq(schema.messages.id, message.id));
      }
      expect(chain.runIds).toEqual([id, parent]);
    }
  }
});

test("delegation rejects an ambiguous trigger regardless of insertion order or cached header", async () => {
  const { db, org } = f;
  const id = await start({});
  const [m] = await db.select().from(schema.messages).where(eq(schema.messages.body, "test"));
  if (!m) throw Error("missing link");
  const child = await start({}, { parent: id });
  const grandchild = await start({}, { parent: child });
  const [leaf] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, grandchild));
  if (!leaf) throw Error("missing leaf");
  for (const cached of [false, true]) {
    enableCaches(cached);
    expect((await runChain(db, org.id, id))?.runIds).toEqual([id]);
    for (const delta of [-1000, 1000]) {
      const rollback = new Error("rollback");
      await expect(
        db.transaction(async (tx) => {
          await tx.insert(schema.messages).values({
            ...m,
            createdAt: new Date(+m.createdAt + delta),
            authorType: "person",
            authorUserId: f.owner.id,
          });
          expect(await runChain(tx, org.id, id)).toBeNull();
          for (const entry of [m.id, leaf.triggerMessageId])
            expect(await knownMessageRoot(tx, org.id, entry)).toBeNull();
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }
  }
});

test("a delegation uses one snapshot for the whole path and never continues past its workspace", async () => {
  const { db, org, owner, agent } = f;
  const root = await start({}, { background: true });
  const path = [root];
  for (let i = 0; i < 20; i++)
    path.unshift(await start(i % 2 ? { usageWait: { runId: path[0] } } : {}, { parent: path[0] }));
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const [i, id] of path.entries()) {
      const { result, queries } = await countQueries(() => runChain(db, org.id, id));
      expect(result).toEqual({ agentIds: [agent.id], runIds: path.slice(i), rootMessageId: null });
      expect(queries).toBe(1);
      expect(await runChain(db, crypto.randomUUID(), id)).toBeNull();
    }
  }
  expect(await runChain(db, org.id, owner.id)).toBeNull();
});

test("d7206067bc moved runs keep their original and current channels within the same steering window", async () => {
  const { db, org, owner, general } = f;
  const peer = await addMember(db, org.id, "member", "peer");
  const dest = await createChannel(db, owner.id, org.id, { name: "destination" });
  const outside = await createChannel(db, owner.id, org.id, { name: "outside" });
  const id = await start({});
  const [moved] = await db
    .update(schema.agentRuns)
    .set({ channelId: dest.id })
    .where(eq(schema.agentRuns.id, id))
    .returning();
  if (!moved) throw Error("missing run");
  for (const channelId of [dest.id, general.id, outside.id])
    for (const offset of [-1, 0, 1]) {
      const [row] = await db
        .insert(schema.messages)
        .values({
          orgId: org.id,
          channelId,
          authorType: "person",
          authorUserId: peer.id,
          body: "test",
          createdAt: new Date(+moved.createdAt + offset),
          meta: { steeredRunIds: [id] },
        })
        .returning();
      if (!row) throw Error("missing message");
      for (const actor of [peer, owner]) {
        const { queries, result } = await countQueries(() => steeredByOthers(db, org.id, actor.id, [id]));
        expect(result).toBe(actor === owner && channelId !== outside.id && offset >= 0);
        expect(queries).toBe(1);
      }
      await db.delete(schema.messages).where(eq(schema.messages.id, row.id));
    }
});

test("delegation follows routine posts only after direct links, retaining every distinct author in order", async () => {
  const { db, org, agent, owner } = f;
  const helper = await createAgent(
    db,
    owner.id,
    org.id,
    { name: "Ada", handle: "ada" },
    { model: "claude-sonnet-5-5" },
  );
  const background = await start({}, { background: true });
  const direct = await start({});
  const [routine] = await db
    .insert(schema.routines)
    .values({
      orgId: org.id,
      agentId: agent.id,
      name: "daily",
      target: {},
      triggerType: "schedule",
      prompt: "test",
    })
    .returning();
  if (!routine) throw Error("missing routine");
  const [post] = await db
    .insert(schema.routineRuns)
    .values({
      orgId: org.id,
      routineId: routine.id,
      at: new Date(),
      trigger: "manual",
      agentRunId: background,
    })
    .returning();
  if (!post) throw Error("missing post");
  for (const reminder of [undefined, null, 0, "", false, true, {}, "false"])
    for (const parent of [undefined, direct]) {
      const id = await start({ routine: { runId: post.id.toUpperCase() }, reminder }, { parent });
      const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id));
      if (!run) throw Error("missing run");
      await db
        .update(schema.messages)
        .set({ authorAgentId: helper.id })
        .where(eq(schema.messages.id, run.triggerMessageId));
      expect(await runChain(db, org.id, id)).toEqual({
        agentIds: [agent.id, helper.id],
        runIds: parent ? [id, parent] : reminder ? [id] : [id, background],
        rootMessageId: null,
      });
    }
});

test("parallel delegation checks share one snapshot per workspace and keep separate paths and arrays", async () => {
  const { db, org } = f;
  const root = await start({});
  const middle = await start({}, { parent: root });
  const end = await start({}, { parent: middle });
  const broken = await start({}, { parent: crypto.randomUUID() });
  const ids = [end, middle, root, broken, end.toUpperCase()];
  for (const enabled of [false, true]) {
    enableCaches(enabled);
    const read = (workspace: string) =>
      Promise.all(ids.map((id, i) => runChain(db, i % 2 ? workspace.toUpperCase() : workspace, id)));
    const {
      queries,
      result: [here, elsewhere],
    } = await countQueries(() => Promise.all([read(org.id), read(crypto.randomUUID())]));
    expect(here.map((chain) => chain?.runIds)).toEqual([
      [end, middle, root],
      [middle, root],
      [root],
      undefined,
      [end, middle, root],
    ]);
    expect(elsewhere).toEqual(ids.map(() => null));
    expect(here[0]?.runIds).not.toBe(here[4]?.runIds);
    expect(here[0]?.agentIds).not.toBe(here[4]?.agentIds);
    expect(queries).toBe(2);
  }
});

test("document and routine roots keep their stored ids under every UUID spelling", async () => {
  const { db, org, owner, general } = f;
  for (const background of [false, true]) {
    const id = crypto.randomUUID();
    await db.insert(schema.messages).values({
      id,
      orgId: org.id,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      origin: "app",
      body: "test",
      meta: { googleDoc: {}, background },
    });
    const expected = background
      ? { kind: "routine", briefMessageId: id }
      : { ...person(owner.id, false), docRequestId: id };
    for (const enabled of [false, true]) {
      enableCaches(enabled);
      const read = () =>
        Promise.all(
          [org.id, org.id.toUpperCase()].flatMap((workspace) =>
            [id.toUpperCase(), id].map((entry) => knownMessageRoot(db, workspace, entry)),
          ),
        );
      for (const queries of [1, enabled ? 0 : 1]) {
        const batch = await countQueries(read);
        expect(batch.result).toEqual(Array(4).fill(expected));
        expect(batch.queries).toBe(queries);
      }
    }
  }
});

test("cold paths respect the first terminal notice, even when it names a missing run", async () => {
  const { db, org, owner } = f;
  const missing = crypto.randomUUID();
  const cases = new Map<string, MessageRoot | null>();
  const agent = { kind: "agent" } as const;
  const report = { kind: "routine_report", backgroundRunId: missing } as const;
  // Expected roots with malformed and valid references, respectively.
  const table: [string, MessageRoot | null, MessageRoot | null][] = [
    ["routine_handoff", report, report],
    [
      "meeting_request",
      { kind: "meeting", sessionId: "", live: true },
      { kind: "meeting", sessionId: "live", live: true },
    ],
    ["wait_result", null, { kind: "meeting", sessionId: "live" }],
    ["team_incident", agent, null],
  ];
  for (const kind of ["github_event", "work_follow_up", "portal_watch", "review_decision"])
    table.push([kind, agent, person(owner.id, true)]);
  for (const [kind, malformed, validRoot] of table) {
    for (const valid of [false, true]) {
      const refs = {
        runId: missing,
        personId: valid ? owner.id : 42,
        relayed: "1",
        meetingSessionId: valid ? "live" : 1,
      };
      const meta = { notice: { kind, refs }, incidentRetry: valid };
      let parent = await start(meta);
      for (let i = 0; i < 5; i++)
        parent = await start(i % 2 ? { usageWait: { runId: parent.toUpperCase() } } : {}, { parent });
      const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, parent));
      if (!run) throw Error("missing run");
      cases.set(run.triggerMessageId, valid ? validRoot : malformed);
    }
  }
  for (const enabled of [false, true]) {
    enableCaches(enabled);
    const read = () => Promise.all([...cases.keys()].map((id) => knownMessageRoot(db, org.id, id)));
    const { queries, result } = await countQueries(read);
    expect(result).toEqual([...cases.values()]);
    expect(queries).toBeLessThanOrEqual(4);
  }
});
