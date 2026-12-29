import { afterEach, expect, test } from "bun:test";
import { userTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { openDm } from "../src/dms";
import {
  addLiveLines,
  channelLiveRoom,
  endLiveRoom,
  endLiveSession,
  endRoom,
  joinLiveRoom,
  keepLiveVoices,
  LIVE_ROOM_MAX_LINES,
  type LiveVoiceDeps,
  leaveLiveRoom,
  liveVoiceEngineOf,
  liveVoiceView,
  pickLiveHost,
  pingLiveRoom,
  relayLiveSignal,
  requireInRoom,
  setLiveFloor,
  startLiveSession,
} from "../src/live-voice";
import { addMember, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const rooms = schema.liveVoiceRooms;
async function fixture() {
  const { db, pubsub, keyWrapper, owner, org, general } = await setup();
  const at = new Date();
  const iso = at.toISOString(),
    user = owner.id,
    peer = crypto.randomUUID(),
    id = crypto.randomUUID();
  const d: LiveVoiceDeps = { db, pubsub, keyWrapper, keyWrappers: [keyWrapper], now: () => at };
  const people = [user, peer].map((userId) => ({ userId, joinedAt: iso, seenAt: iso, leftAt: null }));
  await db.insert(rooms).values({ id, orgId: org.id, channelId: general.id, people, hostUserId: user });
  const args = [d, user, org.id, id] as const;
  const line = (n: number) => ({ at: iso, who: { type: "person" as const, id: user }, text: `word-${n}.` });
  const put = (changes: Partial<typeof rooms.$inferSelect>) => db.update(rooms).set(changes).where(eq(rooms.id, id));
  const view = () => channelLiveRoom(d, user, org.id, general.id);
  const events: Record<string, unknown>[] = [];
  pubsub.subscribe(userTopic(org.id, peer), (e) => events.push(e as Record<string, unknown>));
  return { d, db, id, args, peer, people, user, orgId: org.id, channelId: general.id, iso, line, put, view, events };
}

test("c4cfbfd28d: captions are a suffix at every boundary, notes and the explicit room read keep all turns", async () => {
  const { d, args, view, line, put } = await fixture();
  let body = "";
  d.postMessage = async (_u, _o, _c, text) => {
    body = text;
    return { id: crypto.randomUUID() };
  };
  for (const n of [0, 1, 13, 14, 15, 29, 30, 31, 39, 40, 41, 151]) {
    const lines = Array.from({ length: n }, (_, i) => line(i));
    await put({ lines });
    expect((await view())?.lines).toEqual(lines.slice(-30));
    expect((await pingLiveRoom(...args)).lines).toEqual(lines.slice(-30));
    expect((await requireInRoom(...args)).lines).toEqual(lines);
  }
  expect((await endLiveRoom(...args))?.lines).toHaveLength(30);
  expect([...(body.match(/word-\d+\./g) ?? [])]).toEqual(Array.from({ length: 151 }, (_, i) => line(i).text));
});

test("cf825562a5: speech split across events keeps the beginning and the latest turns at the room limit", async () => {
  const { args, line, put, events } = await fixture();
  const n = LIVE_ROOM_MAX_LINES;
  await put({ lines: Array.from({ length: n }, (_, i) => line(i)) });
  const text = "📞".repeat(5300);
  await addLiveLines(...args, [{ ...line(n), text }]);
  const heard = events.filter((e) => e.type === "live.lines").flatMap((e) => e.lines as schema.LiveRoomLine[]);
  expect(events.length).toBeGreaterThan(1);
  expect(heard.map((l) => l.text).join("")).toBe(text);
  const { lines } = await requireInRoom(...args);
  expect(lines).toHaveLength(n);
  expect(lines.slice(-heard.length)).toEqual(heard);
  expect(lines[4999]).toEqual(line(4999));
  expect(lines[5000]).toEqual(line(5000 + heard.length));
});

test("signals and floor changes never fetch transcripts and never cross a membership boundary", async () => {
  const { args, peer, events, d, id, user, orgId } = await fixture();
  const sql = await statementsDuring(async () => {
    for (const candidate of [null, { sdp: "offer" }, { candidate: "ice" }]) {
      await relayLiveSignal(...args, peer, candidate);
      expect(events.at(-1)).toMatchObject({ type: "live.signal", roomId: id, from: user, data: candidate });
      await setLiveFloor(...args, null, "test");
      expect(events.at(-1)).toMatchObject({ type: "live.floor", by: user, roomId: id });
    }
  });
  const other = crypto.randomUUID();
  await expect(relayLiveSignal(d, other, orgId, id, peer, {})).rejects.toThrow();
  await expect(relayLiveSignal(d, user, other, id, peer, {})).rejects.toThrow();
  await expect(relayLiveSignal(...args, other, {})).rejects.toThrow();
  expect(events).toHaveLength(6);
  expect(sql).toHaveLength(6);
  expect(sql.join(" ")).not.toContain('"lines"');
});

test("22bb2e1a38: only a returning participant or host change triggers a ping announcement", async () => {
  const { args, d, people, peer, put, events, iso, orgId, id } = await fixture();
  for (const age of [0, 59999, 60000, 60001, 90000]) {
    await put({
      people: people.map((p, i) => (i ? p : { ...p, seenAt: new Date(Date.parse(iso) - age).toISOString() })),
    });
    events.length = 0;
    expect((await pingLiveRoom(...args)).people).toHaveLength(2);
    expect(events).toHaveLength(Number(age >= 60000));
    await pingLiveRoom(...args);
    expect(events).toHaveLength(Number(age >= 60000));
  }
  await leaveLiveRoom(d, peer, orgId, id);
  await expect(pingLiveRoom(d, peer, orgId, id)).rejects.toMatchObject({ code: "live_room.not_in" });
  expect(await endRoom(d, null, orgId, id, "empty")).toBeNull();
});

test("22bb2e1a38: the first available desktop takes over unless an eligible host remains", () => {
  for (let mask = 0; mask < 3 ** 6; mask++) {
    const present = Array.from({ length: 6 }, (_, i) => ({ userId: String(i), device: Math.floor(mask / 3 ** i) % 3 }))
      .filter((p) => p.device)
      .map((p) => ({ userId: p.userId, phone: p.device === 2 }));
    const desktop = present.filter((p) => !p.phone);
    const eligible = (desktop.length ? desktop : present).map((p) => p.userId);
    for (const host of [null, "0", "1", "2", "3", "4", "5"]) {
      expect(pickLiveHost(present, host)).toBe(host && eligible.includes(host) ? host : (eligible[0] ?? null));
    }
  }
});

const postgres = test.skipIf(!process.env.TEST_DATABASE_URL);
postgres(
  "4b07d6722b: a blocked ping, leave or join preserves the previous writer's participant and device",
  async () => {
    const { db, d, args, id, people, put, iso, channelId, user, orgId, view, peer } = await fixture();
    for (const action of ["ping", "leave", "join"]) {
      await put({ people, hostUserId: user });
      const fresh = { joinedAt: iso, seenAt: iso, leftAt: null, userId: crypto.randomUUID(), phone: true };
      let pending: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .update(rooms)
          .set({ people: [...people, fresh] })
          .where(eq(rooms.id, id));
        pending =
          action === "ping"
            ? pingLiveRoom(...args)
            : action === "leave"
              ? leaveLiveRoom(...args)
              : joinLiveRoom(d, user, orgId, channelId, { agentIds: [], phone: true });
        await waitForWriter(tx);
      });
      await pending;
      const room = await view();
      expect(room?.people.map((p) => p.userId)).toEqual([...(action === "leave" ? [] : [user]), peer, fresh.userId]);
      expect(room?.people.at(-1)?.phone).toBe(true);
      expect(room?.hostUserId).toBe(action === "ping" ? user : peer);
    }
  },
  40000,
);

postgres(
  "an intervening departure or hangup blocks pending speech without a broadcast",
  async () => {
    const { args, db, id, people, events, line, put } = await fixture();
    for (const end of [false, true]) {
      await put({ status: "live", people });
      let pending: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .update(rooms)
          .set(end ? { status: "ended" } : { people: people.slice(1) })
          .where(eq(rooms.id, id));
        pending = addLiveLines(...args, [line(1)]).then(
          () => null,
          (e) => e.code,
        );
        await waitForWriter(tx);
      });
      expect(await pending).toBe(end ? "live_room.ended" : "live_room.not_in");
      expect(events).toHaveLength(0);
      expect((await db.select({ lines: rooms.lines }).from(rooms).where(eq(rooms.id, id)))[0]?.lines).toEqual([]);
    }
  },
  30000,
);

test("4c2dccaa16: a settings read samples each source once and keeps an owner's key ahead of automatic credits", async () => {
  const { db, d, orgId, user } = await fixture();
  const media = { balance: async () => ({ balance: 700 }), catalog: async () => null } as unknown as NonNullable<
    LiveVoiceDeps["house"]
  >["media"];
  for (const chosen of [null, "house", "gemini", "gpt-live"] as const) {
    await db
      .insert(schema.organizationSettings)
      .values({ orgId, liveVoiceEngine: chosen })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { liveVoiceEngine: chosen } });
    for (const served of [false, true])
      for (const key of [false, true]) {
        let checks = 0,
          keys = 0;
        d.house = {
          apiKey: "",
          open: () => {
            throw new Error("unexpected socket");
          },
          media,
          served: async () => (++checks === 1 ? served : !served),
        };
        d.sharedOpenAiKey = async () => (++keys === 1 && key ? { key: "fake", hint: "hint" } : null);
        const expected = served && (chosen === "house" || (chosen !== "gpt-live" && !key)) ? "house" : "gpt-live";
        const view = await liveVoiceView(d, user, orgId);
        expect(view.engine).toBe(expected);
        expect(view.gptLiveKey).toBe(key);
        expect(Boolean(view.house)).toBe(served);
        expect([checks, keys]).toEqual([1, 1]);
        checks = keys = 0;
        expect(await liveVoiceEngineOf(d, orgId)).toBe(expected);
      }
  }
});

test("9470486f59: a human DM rejects agent calls before any offer or voice service is opened", async () => {
  const { db, owner, org, agent, pubsub, keyWrapper } = await setup();
  const other = await addMember(db, org.id, "member", "Bea");
  const dm = await openDm(db, owner.id, org.id, { userId: other.id });
  const deps = { db, pubsub, keyWrapper, keyWrappers: [keyWrapper] };
  for (const actor of [owner.id, other.id])
    for (const agentId of [agent.id, crypto.randomUUID()]) {
      for (const sdp of ["", "v=0"]) {
        await expect(
          startLiveSession(deps, actor, org.id, {
            kind: "agent",
            agentId,
            channelId: dm.id,
            sdp,
            transports: ["relay", "webrtc"],
          }),
        ).rejects.toMatchObject({ code: "live_voice.no_agent" });
      }
    }
  expect(await db.select().from(schema.liveVoiceSessions)).toHaveLength(0);
});

test("repeated agent IDs consume one voice choice and one write", async () => {
  const { db, org, agent, pubsub, keyWrapper } = await setup();
  const deps = { db, pubsub, keyWrapper, keyWrappers: [keyWrapper] };
  for (const copies of [1, 2, 17]) {
    await db.update(schema.agents).set({ voice: null }).where(eq(schema.agents.id, agent.id));
    const statements = await statementsDuring(() => keepLiveVoices(deps, org.id, Array(copies).fill(agent.id)));
    expect(statements.filter((s) => s.startsWith("update"))).toHaveLength(1);
  }
});

postgres(
  "a banner cannot end a refreshed room or displace its returning host",
  async () => {
    const { db, id, people, put, user, view } = await fixture();
    for (const all of [true, false]) {
      const stale = "2000-01-01T00:00:00.000Z";
      await put({ people: people.map((p, i) => (i && !all ? p : { ...p, seenAt: stale })) });
      let pending: ReturnType<typeof view> | undefined;
      await db.transaction(async (tx) => {
        await tx.update(rooms).set({ people }).where(eq(rooms.id, id));
        pending = view();
        await waitForWriter(tx);
      });
      expect(await pending).toMatchObject({ status: "live", hostUserId: user });
      expect((await view())?.people).toHaveLength(2);
    }
  },
  30000,
);

test("ce2f0a91c2: competing hangups after restart record each billable session once and charge each house session once", async () => {
  const { db, user, d, orgId, iso } = await fixture();
  const charges: string[] = [];
  d.house = {
    apiKey: "",
    open: () => {
      throw new Error("unexpected socket");
    },
    media: {} as NonNullable<LiveVoiceDeps["house"]>["media"],
    charge: async ({ id }) => {
      charges.push(id);
      return { credits: 3 };
    },
  };
  const sessions = schema.liveVoiceSessions;
  const expected: string[] = [];
  let records = 0;
  for (const engine of ["house", "gemini", "gpt-live"] as const)
    for (const started of [false, true])
      for (const copies of [1, 2, 5]) {
        const id = crypto.randomUUID();
        await db.insert(sessions).values({
          id,
          orgId,
          userId: user,
          voice: "test",
          engine,
          kind: "agent",
          paidBy: engine === "house" ? "wallet" : "own",
          providerSessionId: started ? "provider" : null,
          startedAt: new Date(Date.parse(iso) - (started ? 12000 : 0)),
        });
        await Promise.all(Array.from({ length: copies }, () => endLiveSession(d, user, orgId, id)));
        const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
        expect(row?.endReason).toBe("ended");
        expect(row?.seconds).toBe(started ? 12 : 0);
        if (started) records++;
        if (started && engine === "house") expected.push(id);
        expect(charges).toEqual(expected);
        const usage = await db.select().from(schema.usageRecords).where(eq(schema.usageRecords.orgId, orgId));
        expect(usage).toHaveLength(records);
        expect(usage.filter((r) => r.billedTo === "wallet" && r.provider === "empirio")).toHaveLength(expected.length);
        expect(usage.every((r) => r.costNanoUsd > 0 && r.personId === user)).toBe(true);
      }
});
