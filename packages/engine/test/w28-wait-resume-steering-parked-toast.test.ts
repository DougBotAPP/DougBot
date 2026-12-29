import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  checkParkedRun,
  createAgent,
  createFakeJudge,
  createReleaseAsksToolSource,
  declineSecret,
  expireSecretRequests,
  insertMessage,
  parkedOnBlock,
  resumeRunWithResult,
  stopChecksSettled,
} from "../src";
import { afterSteered } from "../src/steering";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => {
  const fx: Fixture | undefined = f;
  f = undefined as unknown as Fixture;
  return fx?.close();
});

function must<T>(value: T | null | undefined, label = "expected value"): T {
  if (value == null) throw new Error(`Missing ${label}`);
  return value;
}

type RawQuery = (
  q: string,
  params?: unknown[],
  options?: unknown,
) => Promise<{ rows: unknown[]; fields?: { name: string }[] }>;
type RawClient = {
  query: RawQuery;
  transaction: <T>(cb: (tx: { query: RawQuery }) => Promise<T>) => Promise<T>;
};

interface RecordedQuery {
  sql: string;
  paramsJson: string;
  rowsJson: string;
}

/** Records every SQL statement, serialized params, and returned rows (including inside transactions). */
function spyQueries(db: unknown) {
  const client = (db as { $client: RawClient }).$client;
  const origQuery = client.query.bind(client);
  const origTx = client.transaction.bind(client);
  const queries: RecordedQuery[] = [];

  const wrap =
    (fn: RawQuery): RawQuery =>
    async (q, params, options) => {
      const res = await fn(q, params, options);
      queries.push({
        sql: q,
        paramsJson: params ? JSON.stringify(params) : "",
        rowsJson: JSON.stringify(res.rows ?? []),
      });
      return res;
    };

  client.query = wrap(origQuery);
  client.transaction = (cb) =>
    origTx((tx) => {
      const wrappedTx = Object.create(tx, {
        query: { value: wrap(tx.query.bind(tx)) },
      });
      return cb(wrappedTx);
    });

  return {
    queries,
    clear() {
      queries.length = 0;
    },
    restore() {
      client.query = origQuery;
      client.transaction = origTx;
    },
  };
}

/** Sentinel embedded in oversized `transcript.messages` (>2 KB compressed TOAST trigger). */
const TOAST_SENTINEL = "TOAST_TRANSCRIPT_MESSAGES_SENTINEL_DO_NOT_SHIP";

function makeToastMessages() {
  return Array.from({ length: 16 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `${TOAST_SENTINEL}-${i}-${Array.from({ length: 400 }, (__, j) => `tok${(i * 401 + j * 17) % 9973}`).join(" ")}`,
  }));
}

describe("wait-resume, secrets, steering and parked-asks avoid transcript TOAST transfers", () => {
  test("resumeRunWithResult patches pending.calls[idx].result and consulted in-place via jsonb_set without shipping transcript.messages", async () => {
    f = await setup();
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Check status",
    });
    const bigMessages = makeToastMessages();

    // Case 1: non-zero call index, existing consulted array, and NUL/lone-surrogate sanitization via pgSafeStringify.
    const run1 = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: f.general.id,
            threadRootId: trigger.id,
            triggerMessageId: trigger.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: {
              system: "System prompt kept intact",
              messages: bigMessages,
              pending: {
                calls: [
                  {
                    toolUseId: "tu-0",
                    name: "ask_agent",
                    waitId: "w-1",
                    result: { content: "already answered", isError: false },
                  },
                  { toolUseId: "tu-1", name: "ask_agent", waitId: "w-1" },
                ],
              },
              consulted: [{ agentId: f.agent.id, consultationId: "c-0", status: "answered" }],
            },
          })
          .returning({ id: schema.agentRuns.id })
      )[0],
    );

    const spy = spyQueries(f.db);
    try {
      const resumed = await resumeRunWithResult(f.db, {
        runId: run1.id,
        waitId: "w-1",
        result: { content: "clean\u0000text\uD800ok", isError: true },
        consulted: {
          agentId: f.agent.id,
          consultationId: "c-1",
          status: "answered",
          question: "q\u0000?",
          answer: "a\uD800!",
        },
      });
      expect(resumed).toEqual({ runId: run1.id });

      // Neither SELECT rows nor UPDATE params may ever transfer transcript.messages.
      for (const q of spy.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
        expect(q.paramsJson).not.toContain(TOAST_SENTINEL);
      }
      const updateQuery = spy.queries.find((q) => /update\s+"agent_runs"/i.test(q.sql));
      expect(updateQuery?.sql).toContain("jsonb_set");
    } finally {
      spy.restore();
    }

    // Verify full persisted transcript integrity.
    const stored1 = must((await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run1.id)))[0]);
    const t1 = stored1.transcript as {
      system: string;
      messages: unknown[];
      pending: { calls: { toolUseId: string; result?: { content: string; isError: boolean } }[] };
      consulted: {
        agentId: string;
        consultationId: string;
        status: string;
        question?: string;
        answer?: string | null;
      }[];
    };
    expect(t1.system).toBe("System prompt kept intact");
    expect(t1.messages).toHaveLength(bigMessages.length);
    expect(t1.pending.calls[0]?.result).toEqual({ content: "already answered", isError: false });
    expect(t1.pending.calls[1]?.result).toEqual({ content: "cleantextok", isError: true });
    expect(t1.consulted).toEqual([
      { agentId: f.agent.id, consultationId: "c-0", status: "answered" },
      { agentId: f.agent.id, consultationId: "c-1", status: "answered", question: "q?", answer: "a!" },
    ]);

    // Case 2: consulted is null/missing -> initializes to single-element array.
    const trigger2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Check status 2",
    });
    const run2 = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: f.general.id,
            threadRootId: trigger2.id,
            triggerMessageId: trigger2.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: {
              messages: bigMessages,
              pending: { calls: [{ toolUseId: "tu-2", name: "ask_agent", waitId: "w-2" }] },
              consulted: null,
            },
          })
          .returning({ id: schema.agentRuns.id })
      )[0],
    );

    await resumeRunWithResult(f.db, {
      runId: run2.id,
      waitId: "w-2",
      result: { content: "done" },
      consulted: { agentId: f.agent.id, consultationId: "c-2", status: "answered", answer: null },
    });
    const stored2 = must((await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run2.id)))[0]);
    expect((stored2.transcript as { consulted: unknown[] }).consulted).toEqual([
      { agentId: f.agent.id, consultationId: "c-2", status: "answered", answer: null },
    ]);

    // Case 3: null transcript returns null cleanly without throwing.
    const trigger3 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Check status 3",
    });
    const run3 = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: f.general.id,
            threadRootId: trigger3.id,
            triggerMessageId: trigger3.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: null,
          })
          .returning({ id: schema.agentRuns.id })
      )[0],
    );
    expect(await resumeRunWithResult(f.db, { runId: run3.id, waitId: "w-3", result: { content: "ok" } })).toBeNull();

    // Case 4: detached wait falls through to lateResult without shipping transcript.messages.
    const trigger4 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Check status 4",
    });
    const run4 = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: f.general.id,
            threadRootId: trigger4.id,
            triggerMessageId: trigger4.id,
            trigger: "mention",
            hop: 1,
            status: "done",
            transcript: {
              messages: bigMessages,
              detachedWaits: [{ waitId: "w-4", kind: "consultation", from: "@helper", at: new Date().toISOString() }],
            },
          })
          .returning({ id: schema.agentRuns.id })
      )[0],
    );

    const spy4 = spyQueries(f.db);
    try {
      const late = await resumeRunWithResult(f.db, {
        runId: run4.id,
        waitId: "w-4",
        result: { content: "Late answer arrived" },
        pubsub: f.pubsub,
      });
      expect(late?.runId).toBe(run4.id);
      expect(late?.notice?.body).toContain("Late answer arrived");
      for (const q of spy4.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
        expect(q.paramsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spy4.restore();
    }
  });

  test("secrets.tellLate projects only detachedWaits and never ships transcript.messages on decline or expiry", async () => {
    f = await setup();
    const bigMessages = makeToastMessages();

    const makeSecretCase = async (detached: boolean, expired: boolean) => {
      const reqId = Bun.randomUUIDv7();
      const trigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: f.owner.id },
        body: `Secret case ${reqId}`,
      });
      const run = must(
        (
          await f.db
            .insert(schema.agentRuns)
            .values({
              orgId: f.org.id,
              agentId: f.agent.id,
              channelId: f.general.id,
              threadRootId: trigger.id,
              triggerMessageId: trigger.id,
              trigger: "mention",
              hop: 1,
              status: "done",
              transcript: {
                messages: bigMessages,
                ...(detached
                  ? {
                      detachedWaits: [
                        {
                          waitId: reqId,
                          kind: "secret",
                          from: "Your request for API_KEY",
                          at: new Date().toISOString(),
                        },
                      ],
                    }
                  : {}),
              },
            })
            .returning({ id: schema.agentRuns.id })
        )[0],
      );
      await f.db.insert(schema.secretRequests).values({
        id: reqId,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: run.id,
        channelId: f.general.id,
        toolUseId: `tu-${reqId}`,
        requestedForUserId: f.owner.id,
        name: "API_KEY",
        purpose: "Call API",
        targetKind: "env",
        publicKey: "pub",
        status: "pending",
        expiresAt: new Date(Date.now() + (expired ? -60_000 : 3600_000)),
      });
      return { reqId, runId: run.id };
    };

    const detachedDecline = await makeSecretCase(true, false);
    const nonDetachedDecline = await makeSecretCase(false, false);
    const detachedExpire = await makeSecretCase(true, true);

    const spy = spyQueries(f.db);
    try {
      const declinedView = await declineSecret(
        { db: f.db, pubsub: f.pubsub },
        f.owner.id,
        f.org.id,
        detachedDecline.reqId,
      );
      expect(declinedView.status).toBe("declined");

      const nonDetachedView = await declineSecret(
        { db: f.db, pubsub: f.pubsub },
        f.owner.id,
        f.org.id,
        nonDetachedDecline.reqId,
      );
      expect(nonDetachedView.status).toBe("declined");

      const expiredCount = await expireSecretRequests({ db: f.db, pubsub: f.pubsub });
      expect(expiredCount).toBe(1);

      for (const q of spy.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
        expect(q.paramsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spy.restore();
    }

    // Detached decline & expire wrote their late wait_result notices, non-detached wrote none.
    const msgs = await f.db.select().from(schema.messages).where(eq(schema.messages.orgId, f.org.id));
    const notices = msgs.filter((m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "wait_result");
    const waitIds = notices.map((m) => (m.meta.notice as { refs?: { waitId?: string } }).refs?.waitId);
    expect(waitIds).toContain(detachedDecline.reqId);
    expect(waitIds).toContain(detachedExpire.reqId);
    expect(waitIds).not.toContain(nonDetachedDecline.reqId);
  });

  test("afterSteered omits transcript.messages, hoists quotedRunId across runs, and preserves waiting/outage/holds/taskOf parity", async () => {
    f = await setup();
    const bigMessages = makeToastMessages();
    const ch = must(
      (
        await f.db.insert(schema.channels).values({ orgId: f.org.id, name: "steer-toast", kind: "channel" }).returning()
      )[0],
    );

    // Empty runIds short-circuits with 0 SQL queries.
    const emptyMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch.id,
      author: { type: "person", userId: f.owner.id },
      body: "hello",
      meta: { replyTo: { messageId: Bun.randomUUIDv7() } },
    });
    const spy0 = spyQueries(f.db);
    try {
      await afterSteered(
        { db: f.db, pubsub: f.pubsub },
        { orgId: f.org.id, userId: f.owner.id, channelId: ch.id, message: emptyMsg, runIds: [], now: false },
      );
      expect(spy0.queries).toHaveLength(0);
    } finally {
      spy0.restore();
    }

    // 5 steered runs with replyTo: quotedRunId executes once (not 5x) and transcript.messages is never shipped.
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch.id,
      author: { type: "person", userId: f.owner.id },
      body: "Initial question",
    });
    const runIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const ag =
        i === 0
          ? f.agent
          : await createAgent(
              f.db,
              f.owner.id,
              f.org.id,
              { name: `Helper ${i}`, handle: `helper-${i}`, model: f.agent.model },
              { model: f.agent.model },
            );
      const r = must(
        (
          await f.db
            .insert(schema.agentRuns)
            .values({
              orgId: f.org.id,
              agentId: ag.id,
              channelId: ch.id,
              threadRootId: trigger.id,
              triggerMessageId: trigger.id,
              trigger: "mention",
              hop: 1,
              status: "running",
              transcript: { messages: bigMessages, request: `Task for agent ${i}` },
            })
            .returning({ id: schema.agentRuns.id })
        )[0],
      );
      runIds.push(r.id);
    }

    const followUp = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch.id,
      author: { type: "person", userId: f.owner.id },
      body: "One more detail",
      meta: { replyTo: { messageId: trigger.id } },
    });
    for (const id of runIds) {
      await f.db
        .update(schema.agentRuns)
        .set({ pendingMessageIds: [followUp.id] })
        .where(eq(schema.agentRuns.id, id));
    }

    const spy = spyQueries(f.db);
    try {
      await afterSteered(
        { db: f.db, pubsub: f.pubsub },
        { orgId: f.org.id, userId: f.owner.id, channelId: ch.id, message: followUp, runIds, now: false },
      );
      await stopChecksSettled();

      // quotedRunId queries `messages` for `agent_run_id` AT MOST ONCE across all 5 runs.
      const quotedMsgReads = spy.queries.filter((q) => /select\s+"agent_run_id"\s+from\s+"messages"/i.test(q.sql));
      expect(quotedMsgReads).toHaveLength(1);

      for (const q of spy.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
        expect(q.paramsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spy.restore();
    }

    // Waiting run parked on provider outage wakes via wakeParkedOnMessage, and shared-channel judge still receives transcript.request.
    const ch2 = must(
      (
        await f.db
          .insert(schema.channels)
          .values({ orgId: f.org.id, name: "steer-outage", kind: "channel" })
          .returning()
      )[0],
    );
    const tOutage = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch2.id,
      author: { type: "person", userId: f.owner.id },
      body: "Trigger body fallback",
    });
    const outageRun = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: ch2.id,
            threadRootId: tOutage.id,
            triggerMessageId: tOutage.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: {
              messages: bigMessages,
              request: "Specific request stored in transcript",
              outage: { since: Date.now() - 10_000, n: 1, waitId: "outage-w1" },
            },
          })
          .returning({ id: schema.agentRuns.id })
      )[0],
    );

    const nudge = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch2.id,
      author: { type: "person", userId: f.owner.id },
      body: "Try again now",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ pendingMessageIds: [nudge.id] })
      .where(eq(schema.agentRuns.id, outageRun.id));

    let seenTask: unknown = null;
    const judge = createFakeJudge((kind, _q, state) => {
      if (kind === "steer_elsewhere") {
        seenTask = state.task_in_progress;
        return { choice: "false", probabilities: { true: 0.05, false: 0.95 } };
      }
      return undefined;
    });

    const spyOutage = spyQueries(f.db);
    try {
      await afterSteered(
        { db: f.db, pubsub: f.pubsub, judge },
        {
          orgId: f.org.id,
          userId: f.owner.id,
          channelId: ch2.id,
          message: nudge,
          runIds: [outageRun.id],
          now: false,
        },
      );
      await stopChecksSettled();
      for (const q of spyOutage.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spyOutage.restore();
    }

    expect(String(seenTask)).toContain("Specific request stored in transcript");
    const jobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, "agent_run.execute")));
    expect(jobs.some((j) => (j.payload as { wait?: string }).wait === "outage-w1")).toBe(true);

    // Waiting run with pending secret call: holdsMessages reads projected `pending` and hands message on to a new run.
    const ch3 = must(
      (
        await f.db.insert(schema.channels).values({ orgId: f.org.id, name: "steer-held", kind: "channel" }).returning()
      )[0],
    );
    const tHeld = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch3.id,
      author: { type: "person", userId: f.owner.id },
      body: "Run deploy",
    });
    const heldRun = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: ch3.id,
            threadRootId: tHeld.id,
            triggerMessageId: tHeld.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: {
              messages: bigMessages,
              pending: {
                calls: [{ toolUseId: "tu-sec-hold", name: "request_secret", secretRequestId: Bun.randomUUIDv7() }],
              },
            },
          })
          .returning({ id: schema.agentRuns.id })
      )[0],
    );
    const unrelated = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: ch3.id,
      author: { type: "person", userId: f.owner.id },
      body: "Separate question while you wait on that secret",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ pendingMessageIds: [unrelated.id] })
      .where(eq(schema.agentRuns.id, heldRun.id));

    const spyHeld = spyQueries(f.db);
    try {
      await afterSteered(
        { db: f.db, pubsub: f.pubsub },
        {
          orgId: f.org.id,
          userId: f.owner.id,
          channelId: ch3.id,
          message: unrelated,
          runIds: [heldRun.id],
          now: false,
        },
      );
      await stopChecksSettled();
      for (const q of spyHeld.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spyHeld.restore();
    }
    const [handedOff] = await f.db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.channelId, ch3.id), eq(schema.agentRuns.triggerMessageId, unrelated.id)));
    expect(handedOff?.id).toBeDefined();
  });

  test("parked-asks (checkParkedRun, closeParked, closeAside, parkedOnBlock, release_waiting_agent) omit transcript.messages on hot paths and preserve closeAside carry", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "Bia");
    const caio = await addMember(f.db, f.org.id, "member", "Caio");
    const bigMessages = makeToastMessages();

    const ag1 = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Parked One", handle: "parked-one", model: f.agent.model },
      { model: f.agent.model },
    );
    const ag2 = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Parked Two", handle: "parked-two", model: f.agent.model },
      { model: f.agent.model },
    );

    const askTrigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "Can someone check production logs?",
    });
    const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();

    const parked1 = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: ag1.id,
            channelId: f.general.id,
            threadRootId: askTrigger.id,
            triggerMessageId: askTrigger.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: {
              system: "Parked One system prompt",
              messages: bigMessages,
              waitingForBrain: {
                kind: "claude_code",
                machineId: Bun.randomUUIDv7(),
                code: "plan_limit",
                waitId: "pw-1",
                resetsAt,
              },
            },
          })
          .returning()
      )[0],
    );

    const parked2 = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: ag2.id,
            channelId: f.general.id,
            threadRootId: askTrigger.id,
            triggerMessageId: askTrigger.id,
            trigger: "mention",
            hop: 1,
            status: "waiting_input",
            transcript: {
              system: "Parked Two system prompt",
              messages: bigMessages,
              waitingForBrain: {
                kind: "claude_code",
                machineId: Bun.randomUUIDv7(),
                code: "budget",
                waitId: "pw-2",
                resetsAt,
              },
            },
          })
          .returning()
      )[0],
    );

    const callerRun = must(
      (
        await f.db
          .insert(schema.agentRuns)
          .values({
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: f.general.id,
            threadRootId: askTrigger.id,
            triggerMessageId: askTrigger.id,
            trigger: "mention",
            hop: 1,
            status: "running",
            transcript: {
              system: "Caller system prompt",
              messages: bigMessages,
            },
          })
          .returning()
      )[0],
    );

    // 1. parkedOnBlock reads both parked runs with resetsAt wording and ZERO transcript.messages transferred.
    const spyBlock = spyQueries(f.db);
    try {
      const block = await parkedOnBlock(f.db, callerRun, {
        meta: { steeredRunIds: [parked1.id, parked2.id] },
        mentionedAgentIds: [ag1.id, ag2.id],
      });
      expect(block).toContain("Parked One (@parked-one)");
      expect(block).toContain("Parked Two (@parked-two)");
      expect(block).toContain("waiting for its plan's limit to reset");
      expect(block).toContain("waiting for its monthly budget to renew");
      for (const q of spyBlock.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spyBlock.restore();
    }

    // 2. release_waiting_agent (closeParked) never ships `me.transcript` OR parked run's `transcript.messages`
    //    (including through both `transitionRun(..., "state")` calls inside `closeParked`).
    const releaseSource = createReleaseAsksToolSource({ pubsub: f.pubsub });
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: callerRun.id,
      channelId: f.general.id,
      threadRootId: askTrigger.id,
      triggerMessageId: askTrigger.id,
      replyInThread: false,
    };
    const releaseTool = must((await releaseSource.tools(ctx))[0]);
    const spyRelease = spyQueries(f.db);
    try {
      const out = await releaseTool.execute({ agent: "@parked-one", reason: "Checked production logs" }, ctx);
      expect(out.content).toContain("Released: Parked One");
      for (const q of spyRelease.queries) {
        expect(q.rowsJson).not.toContain(TOAST_SENTINEL);
        expect(q.paramsJson).not.toContain(TOAST_SENTINEL);
      }
    } finally {
      spyRelease.restore();
    }
    const [p1After] = await f.db
      .select({ status: schema.agentRuns.status })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, parked1.id));
    expect(p1After?.status).toBe("done");

    // 3. checkParkedRun on an already-done run exits in 1 query with 0 rows and zero transcript transfer.
    const spyDone = spyQueries(f.db);
    const noopJudge = createFakeJudge(() => undefined);
    try {
      await checkParkedRun({ db: f.db, pubsub: f.pubsub, judge: noopJudge }, parked1.id);
      expect(spyDone.queries).toHaveLength(1);
      expect(spyDone.queries[0]?.rowsJson).toBe("[]");
    } finally {
      spyDone.restore();
    }

    // 4. checkParkedRun -> closeAside (joined ask by Caio handled while Bia's trigger stays open):
    //    loads full transcript ONLY on demand in closeAside and preserves system + messages in the new closed run.
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, callerRun.id));
    const joinedAsk = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: caio.id },
      body: "Also check staging metrics please",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ pendingMessageIds: [joinedAsk.id] })
      .where(eq(schema.agentRuns.id, parked2.id));
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: joinedAsk.id,
      author: { type: "person", userId: f.owner.id },
      body: "I checked staging metrics, all green.",
    });

    const asideJudge = createFakeJudge((kind, qid, state) => {
      if (kind !== "catch_up_triage") return undefined;
      const askers = state.askers as Record<string, { name: string }>;
      const askerName = askers[qid.slice(qid.indexOf("_") + 1)]?.name;
      if (qid.startsWith("status_")) {
        const status = askerName === "Caio" ? "solved" : "needs_agent";
        return {
          choice: status,
          probabilities: { needs_agent: 0.025, solved: 0.025, not_needed: 0.025, [status]: 0.95 },
        };
      }
      const people = state.participants as Record<string, { name: string }>;
      const ownerKey = Object.entries(people).find(([, p]) => p.name === f.owner.name)?.[0] ?? "nobody";
      const who = askerName === "Caio" ? ownerKey : "nobody";
      return { choice: who, probabilities: { [who]: 0.95 } };
    });

    await checkParkedRun({ db: f.db, pubsub: f.pubsub, judge: asideJudge }, parked2.id);

    // The split-out closed run for Caio's ask carries the full system + messages transcript for "Responder mesmo assim".
    const [asideRun] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.agentId, ag2.id), eq(schema.agentRuns.triggerMessageId, joinedAsk.id)));
    expect(asideRun?.status).toBe("done");
    const carried = asideRun?.transcript as { system?: string; messages?: { content: string }[] } | null;
    expect(carried?.system).toBe("Parked Two system prompt");
    expect(carried?.messages?.some((m) => String(m.content).includes(TOAST_SENTINEL))).toBe(true);
  });
});
