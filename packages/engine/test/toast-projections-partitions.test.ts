import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createMemoryBlobStore, createMemoryPubSub } from "@dougbot/adapters";
import { and, type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import type { PGlite } from "@electric-sql/pglite";
import {
  activeCallsForAgent,
  addChannelMember,
  addLiveLines,
  closeDoneTurnThread,
  closeEmptyTurnThread,
  consultationsIn,
  createAgent,
  createAgentMailConnector,
  createChannel,
  createLocalKeyWrapper,
  createOrganization,
  endDeviceWaitCards,
  endLiveRoom,
  insertMessage,
  inviteToLiveRoom,
  labelJudgmentTruths,
  labelRoutingOutcomes,
  listAiAccounts,
  liveWork,
  OUTCOME_WINDOW_MS,
  openDeviceWaits,
  openTurnThread,
  panelSessions,
  pingLiveRoom,
  publicMarketplaceCatalog,
  publicMarketplaceItem,
  relayLiveSignal,
  setLiveFloor,
  sweepInstinctCheckIns,
} from "../src";
import { answersAgentsOnly, answersAgentsOnlyBatch } from "../src/consultations";
import { ownSignInPrint } from "../src/own-sign-in";
import {
  messageCreatedAtBounds,
  minUuidv7PartitionFloor,
  uuidv7PartitionFloor,
  uuidv7Timestamp,
} from "../src/partition-bounds";
import { addUser, everyoneWithout, SECRET } from "./fixtures";

/**
 * Deterministic parity, wire-bytes, SQL-count and 27-partition EXPLAIN verification for TOAST column projections,
 * batched lookups and monthly `messages` partition pruning (ADR 0009).
 */

setDefaultTimeout(60_000);

interface MeterResult<T> {
  result: T;
  sqlCount: number;
  wireBytes: number;
  statements: { sql: string; params: unknown[]; bytes: number }[];
}

function createMeter(pglite: PGlite) {
  let active: {
    sqlCount: number;
    wireBytes: number;
    statements: { sql: string; params: unknown[]; bytes: number }[];
  } | null = null;
  const origQuery = pglite.query.bind(pglite);
  const origTx = pglite.transaction.bind(pglite);

  const rowBytes = (res: { rows?: unknown[] }) => Buffer.byteLength(JSON.stringify(res?.rows ?? []), "utf8");

  pglite.query = (async (q: string, params?: unknown[], options?: unknown) => {
    const res = await origQuery(q, params, options as never);
    if (active) {
      const bytes = rowBytes(res);
      active.sqlCount++;
      active.wireBytes += bytes;
      active.statements.push({ sql: q, params: params ?? [], bytes });
    }
    return res;
  }) as typeof pglite.query;

  pglite.transaction = (async <T>(cb: (tx: never) => Promise<T>) =>
    origTx(async (tx) => {
      const origTxQuery = tx.query.bind(tx);
      const wrapped = Object.create(tx, {
        query: {
          value: async (q: string, params?: unknown[], options?: unknown) => {
            const res = await origTxQuery(q, params, options as never);
            if (active) {
              const bytes = rowBytes(res);
              active.sqlCount++;
              active.wireBytes += bytes;
              active.statements.push({ sql: q, params: params ?? [], bytes });
            }
            return res;
          },
        },
      });
      return cb(wrapped as never);
    })) as typeof pglite.transaction;

  return {
    async measure<T>(fn: () => Promise<T>): Promise<MeterResult<T>> {
      const state = {
        sqlCount: 0,
        wireBytes: 0,
        statements: [] as { sql: string; params: unknown[]; bytes: number }[],
      };
      active = state;
      try {
        const result = await fn();
        return { result, ...state };
      } finally {
        active = null;
      }
    },
    async explain(statement: string, params: unknown[]) {
      const res = await origQuery(`EXPLAIN (ANALYZE, BUFFERS) ${statement}`, params);
      const lines = res.rows.map((r) => String(Object.values(r as Record<string, unknown>)[0] ?? ""));
      let partScans = 0;
      for (const line of lines) {
        if (/\bmessages_(?:\d{4}_\d{2}|default)\b/.test(line) && !line.includes("(never executed)")) {
          if (/\b(?:Index|Seq|Bitmap|Tid)\b.*Scan/i.test(line)) partScans++;
        }
      }
      return { partScans, lines };
    },
  };
}

async function seed27Partitions(db: Database, orgId: string, channelId: string, userId: string) {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  for (let offset = -24; offset <= 2; offset++) {
    const start = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
    const end = new Date(Date.UTC(baseYear, baseMonth + offset + 1, 1));
    const name = `messages_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "messages" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      ),
    );
  }
  for (let offset = -24; offset <= -1; offset++) {
    const ts = new Date(Date.UTC(baseYear, baseMonth + offset, 15, 12, 0, 0));
    await db.insert(schema.messages).values({
      id: Bun.randomUUIDv7(),
      orgId,
      channelId,
      authorType: "person",
      authorUserId: userId,
      body: `Historical partition row ${offset}`,
      createdAt: ts,
    });
  }
  const [partCount] = rowsOf<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'messages'::regclass`),
  );
  return Number(partCount?.n ?? 0);
}

let closeDb: (() => Promise<void>) | undefined;
afterEach(async () => {
  const close = closeDb;
  closeDb = undefined;
  await close?.();
});

async function openHarness() {
  const { db, close, pglite } = await createTestDatabase();
  closeDb = close;
  if (!pglite) throw new Error("expected PGlite instance");
  const owner = await addUser(db, "owner");
  const bob = await addUser(db, "bob");
  const { organization: org, general } = await createOrganization(db, owner.id, { name: "Perf Workspace" });
  await db.insert(schema.organizationMembers).values({ orgId: org.id, userId: bob.id, role: "member" });
  await addChannelMember(db, owner.id, org.id, general.id, { userId: bob.id });
  const agentA = await createAgent(
    db,
    owner.id,
    org.id,
    { name: "Alpha", handle: "alpha", instructions: "X".repeat(6000) },
    { model: "claude-sonnet-5-5" },
  );
  const agentB = await createAgent(
    db,
    owner.id,
    org.id,
    { name: "Beta", handle: "beta", instructions: "Y".repeat(6000) },
    { model: "claude-sonnet-5-5" },
  );
  await addChannelMember(db, owner.id, org.id, general.id, { agentId: agentA.id });
  await addChannelMember(db, owner.id, org.id, general.id, { agentId: agentB.id });
  const meter = createMeter(pglite);
  return { db, pglite, meter, owner, bob, org, general, agentA, agentB, pubsub: createMemoryPubSub() };
}

describe("partition-bounds helper", () => {
  test("extracts UUIDv7 timestamps and returns null for non-UUIDv7 or out-of-range inputs", () => {
    const before = Date.now();
    const v7 = Bun.randomUUIDv7();
    const after = Date.now();
    const ts = uuidv7Timestamp(v7);
    expect(ts).not.toBeNull();
    expect(ts!.getTime()).toBeGreaterThanOrEqual(before - 10);
    expect(ts!.getTime()).toBeLessThanOrEqual(after + 10);

    const floor = uuidv7PartitionFloor(v7, 30_000);
    expect(floor!.getTime()).toBe(ts!.getTime() - 30_000);

    const bounds = messageCreatedAtBounds(v7, { beforeMs: 5_000, afterMs: 10_000 });
    expect(bounds).toEqual({ from: new Date(ts!.getTime() - 5_000), to: new Date(ts!.getTime() + 10_000) });

    // UUIDv4 and invalid strings fall back to null (unpruned scan)
    const v4 = crypto.randomUUID();
    expect(uuidv7Timestamp(v4)).toBeNull();
    expect(uuidv7PartitionFloor(v4)).toBeNull();
    expect(messageCreatedAtBounds(v4)).toBeNull();
    expect(uuidv7Timestamp("")).toBeNull();
    expect(uuidv7Timestamp("not-a-uuid")).toBeNull();
    expect(uuidv7Timestamp("00000000-0000-7000-8000-000000000000")).toBeNull(); // year 1970 out of range

    expect(minUuidv7PartitionFloor([v7, v4])).toBeNull();
    expect(minUuidv7PartitionFloor([])).toBeNull();
    expect(minUuidv7PartitionFloor([v7])).not.toBeNull();
  });
});

describe("live-voice TOAST projections and atomic pingLiveRoom", () => {
  test("slices 0, <30, 30 and >30 lines identically while cutting wire bytes and SQL count", async () => {
    const h = await openHarness();
    const now = new Date();
    const makeLines = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        at: new Date(now.getTime() - (n - i) * 1000).toISOString(),
        who: { type: "person" as const, id: h.owner.id },
        text: `Line #${i}: ${"speech ".repeat(25)}`,
      }));

    // Verify 0, 12, 30, and 400 lines exact slicing parity on pingLiveRoom
    for (const count of [0, 12, 30, 400]) {
      const lines = makeLines(count);
      const roomId = crypto.randomUUID();
      await h.db.insert(schema.liveVoiceRooms).values({
        id: roomId,
        orgId: h.org.id,
        channelId: h.general.id,
        hostUserId: h.owner.id,
        agentIds: [h.agentA.id],
        people: [
          { userId: h.owner.id, joinedAt: now.toISOString(), seenAt: now.toISOString(), leftAt: null, phone: true },
          { userId: h.bob.id, joinedAt: now.toISOString(), seenAt: now.toISOString(), leftAt: null },
        ],
        lines,
        status: "live",
        startedAt: now,
      });
      const keyWrapper = createLocalKeyWrapper(SECRET);
      const deps = {
        db: h.db,
        pubsub: h.pubsub,
        keyWrapper,
        keyWrappers: [keyWrapper],
        now: () => new Date(now.getTime() + 5_000),
      };
      const ping = await h.meter.measure(() => pingLiveRoom(deps, h.owner.id, h.org.id, roomId));
      // Host stayed bob? Wait: owner has phone: true and bob doesn't, so first ping hands host to bob (2 SQL);
      // second ping keeps bob as host (1 SQL).
      const ping2 = await h.meter.measure(() => pingLiveRoom(deps, h.owner.id, h.org.id, roomId));
      expect(ping2.sqlCount).toBe(1);
      expect(ping2.result.lines).toEqual(lines.slice(-30));
      expect(ping2.result.people.find((p) => p.userId === h.owner.id)?.phone).toBe(true);
      if (count === 400) {
        // 400 lines is ~90 KB; wire bytes must stay small (~8-12 KB for last 30 lines)
        expect(ping2.wireBytes).toBeLessThan(20_000);

        // Metadata-only operations never pull lines TOAST (< 3 KB wire)
        const sig = await h.meter.measure(() =>
          relayLiveSignal(deps, h.owner.id, h.org.id, roomId, h.bob.id, { ice: "cand" }),
        );
        expect(sig.wireBytes).toBeLessThan(3_000);

        const add = await h.meter.measure(() =>
          addLiveLines(deps, h.owner.id, h.org.id, roomId, [{ who: { type: "person", id: h.owner.id }, text: "Hi" }]),
        );
        expect(add.wireBytes).toBeLessThan(3_000);

        const floor = await h.meter.measure(() =>
          setLiveFloor(deps, h.owner.id, h.org.id, roomId, h.agentA.id, "manual"),
        );
        expect(floor.wireBytes).toBeLessThan(3_000);

        const active = await h.meter.measure(() => activeCallsForAgent(deps, h.org.id, h.agentA.id, h.general.id));
        expect(active.result).toHaveLength(1);
        expect(active.wireBytes).toBeLessThan(3_000);

        const inv = await h.meter.measure(() =>
          inviteToLiveRoom(deps, h.owner.id, h.org.id, roomId, { userIds: [h.bob.id] }),
        );
        expect(inv.result.invited).toEqual([h.bob.id]);
        expect(inv.wireBytes).toBeLessThan(5_000);

        // Error codes preserved: user who left gets live_room.not_in; ended room gets live_room.ended
        await expect(pingLiveRoom(deps, "user_stranger", h.org.id, roomId)).rejects.toMatchObject({
          code: "live_room.not_in",
        });

        let postedBody = "";
        const endDeps = {
          ...deps,
          postMessage: async (
            _u: string,
            _o: string,
            _c: string,
            body: string,
            _meta?: Record<string, unknown>,
            _attachments?: string[],
          ) => {
            postedBody = body;
            return { id: Bun.randomUUIDv7() };
          },
        };
        const ended = await endLiveRoom(endDeps, h.owner.id, h.org.id, roomId);
        expect(ended?.status).toBe("ended");
        // Full transcript (including line #0, not just tail 30) still reaches notes!
        expect(postedBody).toContain("Line #0:");
        await expect(pingLiveRoom(deps, h.owner.id, h.org.id, roomId)).rejects.toMatchObject({
          code: "live_room.ended",
        });
      }
      // End previous room before creating next in same channel
      await h.db.update(schema.liveVoiceRooms).set({ status: "ended" }).where(eq(schema.liveVoiceRooms.id, roomId));
    }
  });
});

describe("marketplace public-catalog TOAST projection & PK lookup", () => {
  test("preserves exact catalog/item semantics including feed dedupe while cutting wire bytes", async () => {
    const h = await openHarness();
    const now = new Date();
    const bigPayload = {
      handle: "helper",
      role: "Researcher",
      instructions: "Instructions ".repeat(1500),
      appearance: { color: "#224466", eyes: "round", accessory: "glasses" },
      knowledge: [{ kind: "fact" as const, title: "K1", content: "Knowledge ".repeat(200) }],
      skills: [{ slug: "s1", name: "S1", description: "Desc", body: "Body ".repeat(300) }],
    };

    const feedSubmittedId = Bun.randomUUIDv7();
    const feedIndependentId = Bun.randomUUIDv7();
    const listingIds: string[] = [];

    for (let i = 0; i < 20; i++) {
      const id = Bun.randomUUIDv7();
      listingIds.push(id);
      await h.db.insert(schema.marketplaceListings).values({
        id,
        orgId: h.org.id,
        kind: "bot",
        slug: `pub-bot-${i}`,
        name: `Public Bot ${i}`,
        summary: `Bot summary ${i}`,
        description: "Desc ".repeat(100),
        category: "productivity",
        tags: ["tag"],
        visibility: "public",
        payload: bigPayload,
        authorName: "Author",
        installCount: i,
        feedSubmission:
          i === 0
            ? {
                id: crypto.randomUUID(),
                state: "approved",
                version: 1,
                itemId: feedSubmittedId,
                note: null,
                sentAt: now.toISOString(),
                checkedAt: now.toISOString(),
              }
            : null,
      });
    }
    // Org-private listing must NOT appear publicly
    const privateId = Bun.randomUUIDv7();
    await h.db.insert(schema.marketplaceListings).values({
      id: privateId,
      orgId: h.org.id,
      kind: "skill",
      slug: "private-skill",
      name: "Private Skill",
      visibility: "org",
      payload: { slug: "private-skill", description: "d", body: "b" },
    });
    // Two remote feed items: one duplicated by listing #0, one independent
    await h.db.insert(schema.marketplaceFeedRemote).values([
      {
        id: feedSubmittedId,
        kind: "bot",
        slug: "submitted-dup",
        name: "Submitted Dup",
        summary: "Dup",
        description: "Dup",
        category: "productivity",
        tags: [],
        authorName: "Author",
        payload: bigPayload,
        version: 1,
        releaseHash: "h1",
        publishedAt: now,
        unlisted: false,
      },
      {
        id: feedIndependentId,
        kind: "skill",
        slug: "remote-skill",
        name: "Remote Skill",
        summary: "Remote summary",
        description: "Remote desc",
        category: "productivity",
        tags: ["remote"],
        authorName: "DougBot",
        payload: { slug: "remote-skill", description: "Skill desc", body: "Skill body ".repeat(500) },
        version: 2,
        releaseHash: "h2",
        publishedAt: now,
        unlisted: false,
      },
    ]);

    const cat = await h.meter.measure(() => publicMarketplaceCatalog(h.db, "en"));
    // 20 listings * ~25 KB + 2 feed items = >500 KB TOAST; projected catalog stays tiny
    expect(cat.wireBytes).toBeLessThan(25_000);
    const ids = new Set(cat.result.items.map((i) => i.id));
    expect(ids.has(`listing-${listingIds[0]}`)).toBe(true);
    expect(ids.has(`listing-${privateId}`)).toBe(false);
    expect(ids.has(`feed-${feedSubmittedId}`)).toBe(false); // deduped by own listing
    expect(ids.has(`feed-${feedIndependentId}`)).toBe(true);
    const sampleCard = cat.result.items.find((i) => i.id === `listing-${listingIds[5]}`);
    expect(sampleCard?.bot).toEqual({
      handle: "helper",
      role: "Researcher",
      appearance: { color: "#224466", eyes: "round", accessory: "glasses" },
    });

    // Direct PK lookup on listing item
    const item = await h.meter.measure(() => publicMarketplaceItem(h.db, `listing-${listingIds[5]}`, "en"));
    expect(item.sqlCount).toBeLessThanOrEqual(2);
    expect(item.result?.id).toBe(`listing-${listingIds[5]}`);
    expect(item.result?.bot?.instructions).toBe(bigPayload.instructions);
    expect(item.result?.bot?.knowledgeCount).toBe(1);
    expect(item.result?.preview).toBe(false);

    // Deduped feed item returns null on direct lookup too; independent feed item resolves
    expect(await publicMarketplaceItem(h.db, `feed-${feedSubmittedId}`, "en")).toBeNull();
    const feedItem = await h.meter.measure(() => publicMarketplaceItem(h.db, `feed-${feedIndependentId}`, "en"));
    expect(feedItem.sqlCount).toBeLessThanOrEqual(3);
    expect(feedItem.result?.skill?.slug).toBe("remote-skill");
    expect(await publicMarketplaceItem(h.db, `listing-${privateId}`, "en")).toBeNull();
  });
});

describe("person-usage-report liveWork batching & TOAST elimination", () => {
  test("resolves person, routine and steered runs in O(1) SQL without shipping transcript TOAST", async () => {
    const h = await openHarness();
    const bigTranscript = {
      messages: Array.from({ length: 40 }, () => ({ role: "user", content: "Long turn ".repeat(100) })),
    };

    // 18 person runs + 1 steered unattended run + 1 background routine run
    for (let i = 0; i < 18; i++) {
      const m = await insertMessage(h.db, {
        orgId: h.org.id,
        channelId: h.general.id,
        author: { type: "person", userId: i % 2 === 0 ? h.owner.id : h.bob.id },
        body: `@alpha task ${i}`,
      });
      await h.db.insert(schema.agentRuns).values({
        orgId: h.org.id,
        agentId: h.agentA.id,
        channelId: h.general.id,
        threadRootId: m.id,
        triggerMessageId: m.id,
        trigger: "mention",
        hop: 1,
        status: "running",
        transcript: bigTranscript,
      });
    }
    const agentMsg = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "agent", agentId: h.agentA.id, runId: null, hop: 1, stretchId: null },
      body: "Autonomous message",
    });
    await h.db.insert(schema.agentRuns).values({
      orgId: h.org.id,
      agentId: h.agentB.id,
      channelId: h.general.id,
      threadRootId: agentMsg.id,
      triggerMessageId: agentMsg.id,
      trigger: "mention",
      hop: 2,
      status: "running",
      transcript: { ...bigTranscript, steeredBy: h.bob.id },
    });
    const briefMsg = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "person", userId: h.owner.id },
      body: "Routine brief",
      meta: {
        routineBrief: {
          routineId: crypto.randomUUID(),
          routineRunId: crypto.randomUUID(),
          creatorUserId: h.owner.id,
          name: "Daily",
          deliverTo: { channelId: h.general.id, threadId: null },
        },
      },
    });
    await h.db.insert(schema.agentRuns).values({
      orgId: h.org.id,
      agentId: h.agentA.id,
      channelId: h.general.id,
      threadRootId: briefMsg.id,
      triggerMessageId: briefMsg.id,
      trigger: "mention",
      hop: 1,
      background: true,
      status: "running",
      transcript: bigTranscript,
    });

    const measured = await h.meter.measure(() => liveWork(h.db, h.org.id, h.owner.id));
    expect(measured.result).toHaveLength(20);
    expect(measured.sqlCount).toBeLessThanOrEqual(8);
    expect(measured.wireBytes).toBeLessThan(25_000);
    // Steered unattended run attributes to bob; background routine run marks routine: true
    expect(measured.result.some((w) => w.agentId === h.agentB.id && w.personId === h.bob.id && !w.routine)).toBe(true);
    expect(measured.result.some((w) => w.routine && w.personId === h.owner.id)).toBe(true);
  });
});

describe("consultations answersAgentsOnlyBatch parity & batching", () => {
  test("matches single-run answersAgentsOnly for allowed, restricted, owner and routine chains in O(1) SQL", async () => {
    const h = await openHarness();
    // Revoke talk_to_agents from everyone so Bob cannot talk to agents he doesn't own, while Owner can
    await everyoneWithout(h.db, h.org.id, "talk_to_agents");
    const bobOwned = await createAgent(
      h.db,
      h.owner.id,
      h.org.id,
      { name: "BobOwn", handle: "bobown", ownerUserId: h.bob.id, instructions: "Z".repeat(6000) },
      { model: "claude-sonnet-5-5" },
    );

    const consultCh = await createChannel(h.db, h.owner.id, h.org.id, { name: "consults", visibility: "public" });
    const dmCh = await createChannel(h.db, h.owner.id, h.org.id, { name: "agents-room", visibility: "private" });

    // Owner asks -> Alpha asks Beta (owner can talk -> NOT hidden)
    const ownerAsk = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: consultCh.id,
      author: { type: "person", userId: h.owner.id },
      body: "@alpha check",
    });
    const [ownerAskerRun] = await h.db
      .insert(schema.agentRuns)
      .values({
        orgId: h.org.id,
        agentId: h.agentA.id,
        channelId: consultCh.id,
        threadRootId: ownerAsk.id,
        triggerMessageId: ownerAsk.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();

    // Bob asks -> BobOwn asks Beta (Bob cannot talk to Beta -> HIDDEN) AND Beta asks BobOwn (Bob owns BobOwn -> NOT hidden)
    const bobAsk = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: consultCh.id,
      author: { type: "person", userId: h.bob.id },
      body: "@bobown check",
    });
    const [bobAskerRun] = await h.db
      .insert(schema.agentRuns)
      .values({
        orgId: h.org.id,
        agentId: bobOwned.id,
        channelId: consultCh.id,
        threadRootId: bobAsk.id,
        triggerMessageId: bobAsk.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();

    const targetRunIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const fromBob = i < 10;
      const targetAgent = i === 9 ? bobOwned : h.agentB;
      const askerRun = fromBob ? bobAskerRun! : ownerAskerRun!;
      const askerAgent = fromBob ? bobOwned : h.agentA;
      const dmAsk = await insertMessage(h.db, {
        orgId: h.org.id,
        channelId: dmCh.id,
        author: { type: "agent", agentId: askerAgent.id, runId: askerRun.id, hop: 1 },
        body: `Consult ${i}`,
      });
      const [targetRun] = await h.db
        .insert(schema.agentRuns)
        .values({
          orgId: h.org.id,
          agentId: targetAgent.id,
          channelId: dmCh.id,
          threadRootId: dmAsk.id,
          triggerMessageId: dmAsk.id,
          trigger: "dm",
          hop: 2,
          status: "done",
        })
        .returning();
      targetRunIds.push(targetRun!.id);
      await h.db.insert(schema.agentConsultations).values({
        orgId: h.org.id,
        channelId: dmCh.id,
        askerAgentId: askerAgent.id,
        askerRunId: askerRun.id,
        targetAgentId: targetAgent.id,
        targetRunId: targetRun!.id,
        messageId: dmAsk.id,
        waitId: `c:${i}:${crypto.randomUUID()}`,
        chain: [askerAgent.id],
        status: "answered",
        question: `Q${i}`,
        answer: `A${i}`,
        answeredAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }

    // Exact parity vs single-run answersAgentsOnly
    const expected = new Set<string>();
    for (const id of targetRunIds) {
      if (await answersAgentsOnly(h.db, h.org.id, id)) expected.add(id);
    }
    const batch = await h.meter.measure(() => answersAgentsOnlyBatch(h.db, h.org.id, targetRunIds));
    expect(batch.result).toEqual(expected);
    expect(batch.result.size).toBe(9); // i=0..8 hidden (Bob -> Beta), i=9 NOT hidden (Bob -> BobOwn), i=10..19 NOT hidden (Owner -> Beta)
    expect(batch.sqlCount).toBeLessThanOrEqual(8);
    expect(batch.wireBytes).toBeLessThan(30_000);

    const hydrated = await h.meter.measure(() => consultationsIn(h.db, h.org.id, consultCh.id));
    expect(hydrated.result).toHaveLength(20);
    expect(hydrated.sqlCount).toBeLessThanOrEqual(12);
  });
});

describe("brain-settings listAiAccounts batching", () => {
  test("batches across 10 machines in <= 6 SQL while preserving ordering, usedBy and own sign-in matching", async () => {
    const h = await openHarness();
    const machineIds: string[] = [];
    const email = "owner-claude@example.com";
    for (let i = 0; i < 10; i++) {
      const [m] = await h.db
        .insert(schema.machines)
        .values({
          orgId: h.org.id,
          name: `Box ${i}`,
          pairedByUserId: h.owner.id,
          tokenHash: `tok_${i}_${crypto.randomUUID()}`,
          protocol: 90,
          executors:
            i === 0
              ? {
                  claude: { version: "2.1.0", loggedIn: true, plan: "max", account: ownSignInPrint(email) },
                  detectedAt: new Date().toISOString(),
                }
              : { claude: { version: "2.1.0", loggedIn: false }, detectedAt: new Date().toISOString() },
          createdAt: new Date(Date.now() - (10 - i) * 1000),
        })
        .returning();
      machineIds.push(m!.id);
      const accId = crypto.randomUUID();
      await h.db.insert(schema.machineAccounts).values([
        {
          id: accId,
          orgId: h.org.id,
          machineId: m!.id,
          kind: "claude_code",
          label: `Owner Claude ${i}`,
          email: i === 0 ? email : `owner+${i}@example.com`,
          status: "active",
          shared: true,
          createdBy: h.owner.id,
        },
        {
          id: crypto.randomUUID(),
          orgId: h.org.id,
          machineId: m!.id,
          kind: "claude_code",
          label: `Bob Claude ${i}`,
          email: `bob+${i}@example.com`,
          status: "active",
          createdBy: h.bob.id,
        },
      ]);
      if (i === 0) {
        await h.db.update(schema.agents).set({ brainAccountId: accId }).where(eq(schema.agents.id, h.agentA.id));
      }
    }

    const measured = await h.meter.measure(() => listAiAccounts({ db: h.db }, h.owner.id, h.org.id));
    expect(measured.sqlCount).toBeLessThanOrEqual(6);
    expect(measured.result.computers).toHaveLength(10);
    // Only owner's accounts, ordered by machine order
    expect(measured.result.accounts).toHaveLength(10);
    expect(measured.result.accounts.map((a) => a.machineId)).toEqual(machineIds);
    expect(measured.result.accounts[0]?.usedBy).toEqual(["Alpha"]);
    expect(measured.result.accounts[0]?.movable).toBe(true);
    // Own Claude sign-in on Box 0 matched to Owner Claude 0 without a separate query
    expect(measured.result.computers[0]?.own.claude_code?.account).toBe(measured.result.accounts[0]?.id);
  });
});

describe("instinct-check-in, agent-mailbox, device-waits & 27-partition pruning", () => {
  test("instinct check-in skips transcript TOAST and still delivers unanswered questions", async () => {
    const h = await openHarness();
    const checkInNow = new Date(Date.UTC(2026, 11, 26, 14, 0, 0));
    const finishedAt = new Date(checkInNow.getTime() - 15 * 3600_000);
    const bigTranscript = { messages: [{ role: "user", content: "Huge ".repeat(15_000) }] };

    for (let i = 0; i < 15; i++) {
      const trig = await insertMessage(h.db, {
        orgId: h.org.id,
        channelId: h.general.id,
        author: { type: "person", userId: h.owner.id },
        body: `Request ${i}`,
      });
      const reply = await insertMessage(h.db, {
        orgId: h.org.id,
        channelId: h.general.id,
        threadId: trig.id,
        author: { type: "agent", agentId: h.agentA.id, runId: null, hop: 1, stretchId: null },
        body: i === 0 ? "Should I send the proposal now?" : `Completed statement ${i}.`,
      });
      await h.db.insert(schema.agentRuns).values({
        orgId: h.org.id,
        agentId: h.agentA.id,
        channelId: h.general.id,
        threadRootId: trig.id,
        replyInThread: true,
        triggerMessageId: trig.id,
        replyMessageId: reply.id,
        trigger: "mention",
        hop: 1,
        status: "done",
        finishedAt,
        transcript: bigTranscript,
      });
    }

    const sweep = await h.meter.measure(() => sweepInstinctCheckIns({ db: h.db, pubsub: h.pubsub }, checkInNow));
    expect(sweep.result).toBe(1);
    // 15 * ~75 KB = >1.1 MB transcript TOAST never shipped over the wire
    expect(sweep.wireBytes).toBeLessThan(35_000);
  });

  test("agent-mailbox search projects summary columns without shipping email body TOAST", async () => {
    const h = await openHarness();
    const [mailAcc] = await h.db
      .insert(schema.mailAccounts)
      .values({
        orgId: h.org.id,
        agentId: h.agentA.id,
        provider: "agentmail",
        via: "agentmail",
        address: "alpha.perf@agents.example",
        label: "Alpha",
        status: "active",
      })
      .returning();

    const bigBody = "Email body paragraph content. ".repeat(1000);
    for (let i = 0; i < 25; i++) {
      await h.db.insert(schema.agentMailMessages).values({
        orgId: h.org.id,
        accountId: mailAcc!.id,
        deliveryId: `d-${i}`,
        folder: "inbox",
        fromAddress: `sender${i}@example.com`,
        fromName: `Sender ${i}`,
        to: [{ address: "alpha.perf@agents.example" }],
        subject: `Subject ${i}`,
        sentAt: new Date(Date.now() - i * 1000),
        text: i === 7 ? `${bigBody} NEEDLE_TOKEN` : bigBody,
        snippet: `Snippet ${i}`,
        attachments: i === 0 ? [{ index: 0, filename: "doc.pdf", contentType: "application/pdf", size: 123 }] : [],
        receivedAt: new Date(Date.now() - i * 1000),
      });
    }
    const conn = createAgentMailConnector({
      db: h.db,
      blobs: createMemoryBlobStore(),
      email: { id: "fake", delivers: false, send: async () => ({ id: "x" }) },
      domain: "agents.example",
    });
    const prov = await conn.open({ id: mailAcc!.id, orgId: h.org.id, address: mailAcc!.address } as never);
    const list = await h.meter.measure(() => prov.search({ folder: "inbox", limit: 25 }));
    expect(list.result).toHaveLength(25);
    expect(list.result[0]?.hasAttachments).toBe(true);
    expect(list.result[1]?.hasAttachments).toBe(false);
    // 25 * 30 KB = 750 KB body TOAST never shipped
    expect(list.wireBytes).toBeLessThan(12_000);
    // Text filter still matches inside `text` column in SQL
    const filtered = await prov.search({ folder: "inbox", text: "NEEDLE_TOKEN" });
    expect(filtered.map((m) => m.subject)).toEqual(["Subject 7"]);
  });

  test("27-partition EXPLAIN pruning across device-waits, turn-thread, panelSessions, jev-tuning and jev-outcomes + fallbacks", async () => {
    const h = await openHarness();
    const partCount = await seed27Partitions(h.db, h.org.id, h.general.id, h.owner.id);
    expect(partCount).toBeGreaterThanOrEqual(27);

    const now = new Date();
    const bigTranscript = { messages: [{ role: "user", content: "Transcript ".repeat(8000) }] };

    // 1) device-waits: openDeviceWaits skips transcript TOAST + cardOf prunes 27 partitions + backdated fallback works
    const machineId = crypto.randomUUID();
    const waitId = `device:${machineId}:-:${Bun.randomUUIDv7()}`;
    const trig = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "person", userId: h.owner.id },
      body: "Use my laptop",
    });
    const [devRun] = await h.db
      .insert(schema.agentRuns)
      .values({
        orgId: h.org.id,
        agentId: h.agentA.id,
        channelId: h.general.id,
        threadRootId: trig.id,
        triggerMessageId: trig.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_input",
        transcript: { ...bigTranscript, pending: { calls: [{ toolUseId: "tu1", name: "wait_for_device", waitId }] } },
      })
      .returning();
    await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "agent", agentId: h.agentA.id, runId: null, hop: 0, stretchId: null },
      body: "Waiting for laptop",
      meta: {
        deviceWait: {
          runId: devRun!.id,
          waitId,
          agentId: h.agentA.id,
          requesterUserId: h.owner.id,
          device: {
            kind: "computer",
            id: machineId,
            name: "Laptop",
            platform: null,
            hostId: machineId,
            hostName: "Laptop",
            ownerUserId: h.owner.id,
          },
          deviceName: "Laptop",
          hostName: "Laptop",
          reason: "offline",
          detail: null,
          lastSeenAt: null,
          holder: null,
          note: null,
          since: now.toISOString(),
          until: new Date(now.getTime() + 86400_000).toISOString(),
          state: "waiting",
        },
      },
    });
    const waits = await h.meter.measure(() => openDeviceWaits(h.db, h.org.id, { machineId }));
    expect(waits.result).toHaveLength(1);
    expect(waits.wireBytes).toBeLessThan(3_000);

    const cardEnd = await h.meter.measure(() =>
      endDeviceWaitCards({ db: h.db, pubsub: h.pubsub }, devRun!, [waitId], "moved_on"),
    );
    const cardSelect = cardEnd.statements.find(
      (s) => s.sql.includes("deviceWait") && s.sql.trim().toLowerCase().startsWith("select"),
    );
    expect(cardSelect).toBeDefined();
    const cardPlan = await h.meter.explain(cardSelect!.sql, cardSelect!.params);
    expect(cardPlan.partScans).toBeLessThanOrEqual(4);

    // Backdated card from 6 months ago still found via unpruned fallback!
    const oldWaitId = `device:${machineId}:-:${crypto.randomUUID()}`;
    const sixMonthsAgo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 10, 12, 0, 0));
    const [oldCardMsg] = await h.db
      .insert(schema.messages)
      .values({
        id: crypto.randomUUID(),
        orgId: h.org.id,
        channelId: h.general.id,
        authorType: "agent",
        authorAgentId: h.agentA.id,
        body: "Old card",
        createdAt: sixMonthsAgo,
        meta: {
          deviceWait: {
            runId: devRun!.id,
            waitId: oldWaitId,
            agentId: h.agentA.id,
            requesterUserId: h.owner.id,
            device: {
              kind: "computer",
              id: machineId,
              name: "Laptop",
              platform: null,
              hostId: machineId,
              hostName: "Laptop",
              ownerUserId: h.owner.id,
            },
            deviceName: "Laptop",
            hostName: "Laptop",
            reason: "offline",
            detail: null,
            lastSeenAt: null,
            holder: null,
            note: null,
            since: sixMonthsAgo.toISOString(),
            until: now.toISOString(),
            state: "waiting",
          },
        },
      })
      .returning();
    await endDeviceWaitCards({ db: h.db, pubsub: h.pubsub }, devRun!, [oldWaitId], "stopped");
    const [updatedOld] = await h.db
      .select({ meta: schema.messages.meta })
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, h.org.id), eq(schema.messages.id, oldCardMsg!.id)));
    expect((updatedOld?.meta.deviceWait as { state?: string } | undefined)?.state).toBe("stopped");

    // 2) turn-thread: UUIDv7 pruning + UUIDv4 unpruned fallback
    const ttAsk = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "person", userId: h.owner.id },
      body: "@alpha pull metrics",
    });
    const ttLine = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "agent", agentId: h.agentA.id, runId: null, hop: 1, stretchId: null },
      body: "Working on it",
    });
    const [ttRun] = await h.db
      .insert(schema.agentRuns)
      .values({
        orgId: h.org.id,
        agentId: h.agentA.id,
        channelId: h.general.id,
        threadRootId: ttAsk.id,
        triggerMessageId: ttAsk.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();

    const openM = await h.meter.measure(() => openTurnThread(h.db, ttRun!.id, ttLine.id));
    expect(openM.result).toBe(true);
    await h.db
      .update(schema.agentRuns)
      .set({ threadRootId: ttAsk.id, replyInThread: false })
      .where(eq(schema.agentRuns.id, ttRun!.id));
    const openPlan = await h.meter.explain(openM.statements[0]!.sql, openM.statements[0]!.params);
    expect(openPlan.partScans).toBeLessThanOrEqual(8);

    const closeEmptyM = await h.meter.measure(() => closeEmptyTurnThread(h.db, ttRun!.id));
    expect(closeEmptyM.result).toBe(true);
    await h.db
      .update(schema.agentRuns)
      .set({ threadRootId: ttLine.id, replyInThread: true })
      .where(eq(schema.agentRuns.id, ttRun!.id));
    const closeEmptyPlan = await h.meter.explain(closeEmptyM.statements[0]!.sql, closeEmptyM.statements[0]!.params);
    expect(closeEmptyPlan.partScans).toBeLessThanOrEqual(8);

    await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      threadId: ttLine.id,
      author: { type: "agent", agentId: h.agentA.id, runId: ttRun!.id, hop: 1 },
      body: "Done!",
    });
    await h.db
      .update(schema.agentRuns)
      .set({ threadRootId: ttLine.id, replyInThread: true, status: "done" })
      .where(eq(schema.agentRuns.id, ttRun!.id));
    const closeDoneM = await h.meter.measure(() => closeDoneTurnThread(h.db, h.pubsub, ttRun!.id));
    expect(closeDoneM.result).toEqual({ channelId: h.general.id, threadId: ttLine.id });
    await h.db.delete(schema.threads).where(eq(schema.threads.rootMessageId, ttLine.id));
    const closeDonePlan = await h.meter.explain(closeDoneM.statements[0]!.sql, closeDoneM.statements[0]!.params);
    expect(closeDonePlan.partScans).toBeLessThanOrEqual(8);

    // Non-UUIDv7 (UUIDv4) fallback on turn-thread works cleanly
    const v4AskId = crypto.randomUUID();
    const v4LineId = crypto.randomUUID();
    const v4RunId = crypto.randomUUID();
    await h.db.insert(schema.messages).values([
      {
        id: v4AskId,
        orgId: h.org.id,
        channelId: h.general.id,
        authorType: "person",
        authorUserId: h.owner.id,
        body: "v4 ask",
      },
      {
        id: v4LineId,
        orgId: h.org.id,
        channelId: h.general.id,
        authorType: "agent",
        authorAgentId: h.agentA.id,
        body: "v4 line",
      },
    ]);
    await h.db.insert(schema.agentRuns).values({
      id: v4RunId,
      orgId: h.org.id,
      agentId: h.agentA.id,
      channelId: h.general.id,
      threadRootId: v4AskId,
      triggerMessageId: v4AskId,
      trigger: "mention",
      hop: 1,
      status: "running",
    });
    expect(await openTurnThread(h.db, v4RunId, v4LineId)).toBe(true);
    expect(await closeEmptyTurnThread(h.db, v4RunId)).toBe(true);

    // 3) panelSessions: LATERAL pruning & exact state/order parity
    const s1 = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "person", userId: h.owner.id },
      body: "Older session with newer reply",
      meta: { panelSession: true, tabLink: "tab-1" },
    });
    const s2 = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "person", userId: h.owner.id },
      body: "Newer session waiting approval",
      meta: { panelSession: true, tabLink: "tab-2", openedBy: { agentId: h.agentA.id, runId: ttRun!.id } },
    });
    await h.db.insert(schema.messages).values({
      id: Bun.randomUUIDv7(),
      orgId: h.org.id,
      channelId: h.general.id,
      threadId: s1.id,
      authorType: "agent",
      authorAgentId: h.agentA.id,
      body: "Fresh reply",
      createdAt: new Date(now.getTime() + 60_000),
    });
    await h.db.insert(schema.agentRuns).values([
      {
        orgId: h.org.id,
        agentId: h.agentA.id,
        channelId: h.general.id,
        threadRootId: s1.id,
        triggerMessageId: s1.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      },
      {
        orgId: h.org.id,
        agentId: h.agentB.id,
        channelId: h.general.id,
        threadRootId: s2.id,
        triggerMessageId: s2.id,
        trigger: "mention",
        hop: 1,
        status: "waiting_approval",
      },
    ]);
    const ps = await h.meter.measure(() => panelSessions(h.db, { orgId: h.org.id, userId: h.owner.id }));
    expect(
      ps.result.map((r) => ({
        id: r.id,
        state: r.state,
        agentId: r.agentId,
        tabLink: r.tabLink,
        openedByAgentId: r.openedByAgentId,
      })),
    ).toEqual([
      { id: s1.id, state: "working", agentId: h.agentA.id, tabLink: "tab-1", openedByAgentId: null },
      { id: s2.id, state: "waiting", agentId: h.agentB.id, tabLink: "tab-2", openedByAgentId: h.agentA.id },
    ]);
    const psPlan = await h.meter.explain(ps.statements[0]!.sql, ps.statements[0]!.params);
    expect(psPlan.partScans).toBeLessThanOrEqual(12);

    // 4) jev-tuning & jev-outcomes: partition-pruned EXPLAIN + labeling parity
    const jevMsg = await insertMessage(h.db, {
      orgId: h.org.id,
      channelId: h.general.id,
      author: { type: "person", userId: h.owner.id },
      body: "Check status",
    });
    await h.db.insert(schema.jevJudgments).values({
      orgId: h.org.id,
      kind: "mention_needs_nothing",
      judge: "jev",
      ms: 15,
      answers: { q1: { t: "noul", p: 0.2, k: h.agentA.id } },
      subjectId: jevMsg.id,
    });
    await h.db.insert(schema.routingDecisions).values({
      orgId: h.org.id,
      channelId: h.general.id,
      messageId: jevMsg.id,
      strategy: "jev",
      candidates: [],
      selectedAgentIds: [],
    });
    const later = new Date(now.getTime() + OUTCOME_WINDOW_MS + 60_000);
    const jt = await h.meter.measure(() => labelJudgmentTruths(h.db, later));
    expect(jt.result).toBe(1);
    await h.db.execute(sql`UPDATE jev_judgments SET truth = NULL, truth_at = NULL`);
    const mentionSql = jt.statements.find((s) => s.sql.includes("mention_needs_nothing"))!;
    const jtPlan = await h.meter.explain(mentionSql.sql, mentionSql.params);
    expect(jtPlan.partScans).toBeLessThanOrEqual(12);

    const jo = await h.meter.measure(() => labelRoutingOutcomes(h.db, later));
    expect(jo.result).toBe(1);
    await h.db.execute(sql`UPDATE routing_decisions SET outcome = NULL, outcome_at = NULL`);
    const joPlan = await h.meter.explain(jo.statements[0]!.sql, jo.statements[0]!.params);
    expect(joPlan.partScans).toBeLessThanOrEqual(12);
  });
});
