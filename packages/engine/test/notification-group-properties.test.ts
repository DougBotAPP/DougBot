import { afterEach, expect, test } from "bun:test";
import { createFakePushSender } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { createRoutine, deliverPush, renderPush } from "../src";
import {
  notifyRoutineFailed,
  notifyRoutineStalled,
  notifyRoutineWaitingPlan,
  resolveRoutineTrouble,
} from "../src/notification-producers";
import {
  markNotificationRead,
  notificationView,
  notify,
  REACTION_MERGE_MS,
  remindNotifications,
  resolveNotifications,
  wakeSnoozedNotifications,
} from "../src/notifications";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const n = schema.notifications;

test("45a6905afd each recipient merges only their own eligible row, preferring unread, then newest, then id", async () => {
  const { db, owner, org } = await setup();
  const orgId = org.id;
  const other = await addMember(db, orgId, "member");
  const now = new Date();
  const then = (age: number) => new Date(+now - age);
  const deps = { db, now: () => now };
  const cutoff = REACTION_MERGE_MS;
  for (const kind of [
    "thread_reply",
    "agent_reply",
    "reaction",
    "approval",
    "proposal_waiting",
    "routine_alert",
  ] as const) {
    for (const age of [cutoff - 1, cutoff, cutoff + 1]) {
      const groupKey = kind + age;
      const row = (userId: string, updatedAt: Date, readAt: Date | null, doneAt: Date | null = null) => ({
        userId,
        orgId,
        kind,
        groupKey,
        id: crypto.randomUUID(),
        updatedAt,
        readAt,
        doneAt,
        count: 5,
        source: { label: userId },
      });
      const unread = row(owner.id, then(cutoff * 3), null);
      const read = [row(other.id, then(age), now), row(other.id, then(age), now)];
      const winner = read
        .map((r) => r.id)
        .sort()
        .at(-1);
      const rows = [
        unread,
        row(owner.id, now, now),
        row(other.id, now, null, now),
        row(other.id, then(age + 5), now),
        ...read,
      ];
      await db.insert(n).values(rows);
      const reuse = kind === "reaction" ? age < cutoff : !kind.endsWith("_reply");
      const { result, queries } = await countQueries(() =>
        notify(deps, {
          orgId,
          kind,
          groupKey,
          userIds: [owner.id, other.id, owner.id],
          silent: true,
          source: {},
          latest: { text: "new" },
        }),
      );
      expect(queries).toBe(reuse ? 2 : 3);
      const stored = await db.select().from(n).where(eq(n.groupKey, groupKey));
      expect(stored).toHaveLength(rows.length + Number(!reuse));
      const changed = stored.filter((r) => r.latest.text === "new");
      expect(changed).toHaveLength(2);
      for (const saved of changed) {
        const id = saved.userId === owner.id ? unread.id : reuse ? winner : null;
        if (id) expect(saved.id).toBe(id);
        else expect(rows.some((r) => r.id === saved.id)).toBe(false);
        expect(saved.count).toBe(id ? 6 : 1);
        expect(saved.readAt).toBeNull();
        expect(result).toContainEqual(notificationView(saved));
      }
    }
  }
});

test("one recipient with duplicate ids checks access on every insert or merge, including after a block", async () => {
  const { db, owner, org } = await setup();
  const orgId = org.id;
  const { id: userId } = await addMember(db, orgId, "member");
  for (const kind of ["mention", "thread_reply", "agent_reply"] as const) {
    let count = 0;
    for (const blocked of [true, false, true, false, false]) {
      if (blocked) await db.insert(schema.userBlocks).values({ orgId, blockerUserId: userId, blockedUserId: owner.id });
      else await db.delete(schema.userBlocks);
      const accepted = !blocked && (kind !== "mention" || !count);
      const { queries, result } = await countQueries(() =>
        notify(
          { db },
          {
            orgId,
            kind,
            userIds: [userId, null, userId, owner.id],
            groupKey: kind,
            source: { label: "here" },
            silent: true,
            actor: { type: "user", id: owner.id },
          },
        ),
      );
      expect(queries).toBe(1 + Number(accepted && kind !== "mention"));
      count += Number(accepted);
      const stored = await db.select().from(n).where(eq(n.groupKey, kind));
      expect(stored.map((r) => r.count)).toEqual(count ? [count] : []);
      expect(result).toEqual(accepted ? stored.map(notificationView) : []);
    }
  }
});

test("f99f7b0a15 09cc800f09 daily push counts survive delivery and expire on a snooze wake", async () => {
  const { db, org, owner } = await setup();
  const userId = owner.id;
  const orgId = org.id;
  const now = new Date();
  const deps = { db, now: () => now };
  const groupKey = "waiting";
  await db.insert(schema.pushDevices).values({ userId, token: userId, platform: "ios", locale: "en" });
  const [notice] = await notify(deps, {
    orgId,
    userIds: [userId],
    kind: "agent_question",
    waiting: true,
    groupKey,
    source: {},
    latest: { text: "Which day?" },
  });
  if (!notice) throw new Error("Missing question");
  const title = async () => {
    const push = createFakePushSender();
    expect((await deliverPush({ db, push }, notice.id)).sent).toBe(1);
    return push.sent[0]?.title;
  };
  const initial = await title();
  for (const still of [1, 2, 13, 100]) {
    expect(await remindNotifications(deps, orgId, groupKey, { reminder: true, still }, String(still), [userId])).toBe(
      1,
    );
    expect(await title()).toBe(renderPush("pt-BR", { kind: "agent_question", waiting: true, still }).title);
    await db.update(n).set({ snoozedUntil: now }).where(eq(n.id, notice.id));
    expect(await wakeSnoozedNotifications(deps)).toBe(1);
    expect(await title()).toBe(initial);
  }
});

test("13ee0e2ee5 a plan, computer and run each ring once per outage and remain settled on late retries", async () => {
  const f = await setup();
  const { db, org, owner, general, agent } = f;
  const orgId = org.id;
  const { id: routineId } = await createRoutine(f, owner.id, orgId, {
    name: "Deploys",
    agentId: agent.id,
    prompt: "Check deploys.",
    target: { type: "channel", channelId: general.id },
    trigger: { type: "schedule", phrase: "todo dia às 8h" },
  });
  const machineId = crypto.randomUUID();
  const send = async (outageKey: string) => {
    const common = { orgId, routineId, outageKey };
    await notifyRoutineWaitingPlan({ db }, common);
    await notifyRoutineFailed({ db }, { ...common, streakKey: outageKey });
    await notifyRoutineStalled({ db }, { ...common, machineId, machineName: "Mac" });
  };
  for (const [i, key] of ["start", "second", "third"].entries()) {
    await send(key);
    const rows = await db.select().from(n);
    const open = rows.filter((r) => !r.doneAt);
    expect(open.map((r) => r.kind).sort()).toEqual(["routine_failed", "routine_stalled", "routine_waiting_plan"]);
    for (const r of open) await markNotificationRead({ db }, owner.id, orgId, r.id, true);
    await send(key);
    expect((await countQueries(() => resolveRoutineTrouble({ db }, orgId, routineId))).queries).toBe(1);
    await send(key);
    const settled = await db.select().from(n);
    expect(settled).toHaveLength((i + 1) * 3);
    expect(settled.every((r) => r.doneAt && r.readAt && r.count === 1)).toBe(true);
  }
});

test("resolution matches the union of literal prefixes and never widens an empty selection", async () => {
  const { db, org, owner } = await setup();
  const orgId = org.id;
  const keys = ["a_b:", "a_b:1", "axb:1", "x%:1", "x:1", "q\\:1", "q:1", "a_b", "za_b:1"];
  const reader = await addMember(db, orgId, "member");
  const userIds = [owner.id];
  const rows = await db
    .insert(n)
    .values(
      [owner.id, reader.id].flatMap((userId) => keys.map((groupKey) => ({ orgId, userId, kind: "mention", groupKey }))),
    )
    .returning();
  for (const groupKeyPrefix of [[], [""], ["a_b:", ""], ["q\\:"], ["a_b:", "a_b:1", "x%:"], ["x%:", "x%:", "q\\:"]]) {
    await db.update(n).set({ doneAt: null });
    const wanted = rows.filter(
      (r) =>
        r.userId === owner.id && !groupKeyPrefix.includes("") && groupKeyPrefix.some((k) => r.groupKey.startsWith(k)),
    );
    expect(await resolveNotifications({ db }, orgId, { groupKeyPrefix, userIds })).toBe(wanted.length);
    const saved = await db.select().from(n);
    expect(
      saved
        .filter((r) => r.doneAt)
        .map((r) => r.id)
        .sort(),
    ).toEqual(wanted.map((r) => r.id).sort());
  }
});

test("shared previews preserve each recipient's own names, counts and prior reply", async () => {
  const { db, org, owner } = await setup();
  const orgId = org.id;
  const { id } = await addMember(db, orgId, "member");
  const userIds = [owner.id, id];
  const reply = {
    text: "Yes",
    at: new Date().toISOString(),
    channelId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
  };
  for (const kind of ["routine_alert", "app_created", "join_request", "thread_reply"] as const) {
    const groupKey = kind;
    const input = { orgId, kind, groupKey, silent: true, source: {} };
    const before = {
      routine_alert: { reply },
      app_created: { created: { agent: 2 } },
      join_request: { names: ["first"] },
      thread_reply: { text: "earlier" },
    };
    const next = {
      routine_alert: { text: "new" },
      app_created: { created: { agent: 1 } },
      join_request: { names: ["second", "third"] },
      thread_reply: { text: "new" },
    };
    const merged = {
      routine_alert: { ...next.routine_alert, reply },
      app_created: { created: { agent: 3 } },
      join_request: { names: ["first", "second"] },
      thread_reply: next.thread_reply,
    };
    await notify({ db }, { ...input, userIds: [owner.id], latest: before[kind] });
    await notify({ db }, { ...input, userIds: [id], latest: { text: "plain" } });
    for (const latest of [next[kind], undefined]) {
      const result = await notify({ db }, { ...input, userIds, latest });
      const stored = await db.select().from(n).where(eq(n.groupKey, groupKey));
      expect(stored).toHaveLength(2);
      for (const row of stored) {
        expect(row.latest).toEqual(row.userId === owner.id ? merged[kind] : next[kind]);
        expect(result).toContainEqual(notificationView(row));
      }
    }
  }
});
