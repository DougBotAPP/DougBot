import { afterEach, expect, test } from "bun:test";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  CACHE_TOPIC,
  caches,
  clearIssueNotifications,
  enableCaches,
  enqueuePushes,
  insertMessage,
  notificationCounts,
  notify,
  notifyMessage,
  REQUEST_PERMISSION_TOOL,
  registerPushDevice,
  resolveNotifications,
  setMyCover,
  shareCacheInvalidations,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

// `notify` writes every recipient's row in a few statements (`upsertMany`): what each person ends with, hears and
// gets on their phone must be what notifying them alone gives, and the statements must not grow with the recipients.

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });

async function person(name: string) {
  const u = await addMember(f.db, f.org.id, "member", name);
  await f.db
    .insert(schema.pushDevices)
    .values({ userId: u.id, token: `tok-${u.id}`, platform: "android", locale: "pt-BR" });
  return u.id;
}

const hear = (userId: string) => {
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => events.push(e));
  return events;
};

/** A row or an event without what differs between two groups written at different moments. */
function plain<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, v) =>
      ["id", "createdAt", "updatedAt", "readAt", "snoozedUntil", "groupKey", "threadId", "notificationId"].includes(key)
        ? undefined
        : v,
    ),
  ) as T;
}

test("notifying many at once gives each person what notifying them alone gives", async () => {
  f = await setup();
  const author = f.owner.id;
  const fresh = await person("bia"); // no row of the group yet
  const merging = await person("caio"); // an unread row of the group: merges
  const readIt = await person("dora"); // read the group's row: a new one opens
  const snoozed = await person("eva"); // an unread, snoozed row: merges, no event
  const blocker = await person("fabio"); // blocked the author: hears nothing
  await f.db.insert(schema.userBlocks).values({ orgId: f.org.id, blockerUserId: blocker, blockedUserId: author });
  const outsider = "user_not_a_member";
  const recipients = [author, fresh, merging, readIt, snoozed, blocker, outsider, f.agent.id];
  const people = [fresh, merging, readIt, snoozed, blocker];

  const input = (groupKey: string, kind: "thread_reply" | "mention", text: string) => ({
    orgId: f.org.id,
    kind,
    groupKey,
    actor: { type: "user" as const, id: author },
    source: { channelId: f.general.id, threadId: groupKey, label: "geral" },
    latest: { text },
  });
  // The same history in two groups: one notified all at once, the other one person at a time.
  for (const group of ["batch", "alone"]) {
    for (const u of [merging, readIt, snoozed])
      await notify(deps(), { ...input(group, "thread_reply", "antes"), userIds: [u] });
    await f.db
      .update(schema.notifications)
      .set({ readAt: new Date() })
      .where(and(eq(schema.notifications.groupKey, group), eq(schema.notifications.userId, readIt)));
    await f.db
      .update(schema.notifications)
      .set({ snoozedUntil: new Date(Date.now() + 3600_000) })
      .where(and(eq(schema.notifications.groupKey, group), eq(schema.notifications.userId, snoozed)));
  }
  await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, "push.send"));

  const run = async (group: string, oneByOne: boolean) => {
    const heard = new Map(people.map((u) => [u, hear(u)]));
    const views = [];
    for (const kind of ["thread_reply", "mention"] as const) {
      const one = { ...input(`${group}:${kind}`, kind, "depois") };
      const key = kind === "thread_reply" ? group : `${group}:${kind}`;
      if (oneByOne)
        for (const u of recipients) views.push(...(await notify(deps(), { ...one, groupKey: key, userIds: [u] })));
      else views.push(...(await notify(deps(), { ...one, groupKey: key, userIds: recipients })));
    }
    const rows = await f.db
      .select()
      .from(schema.notifications)
      .where(sql`${schema.notifications.groupKey} in (${group}, ${`${group}:mention`})`)
      .orderBy(schema.notifications.userId, schema.notifications.kind, schema.notifications.createdAt);
    const pushes = await f.db
      .select({ userId: schema.notifications.userId, kind: schema.notifications.kind })
      .from(schema.outbox)
      .innerJoin(
        schema.notifications,
        sql`${schema.notifications.id}::text = ${schema.outbox.payload}->>'notificationId'`,
      )
      .where(sql`${schema.notifications.groupKey} in (${group}, ${`${group}:mention`})`)
      .orderBy(schema.notifications.userId, schema.notifications.kind);
    const upserted = people.map((u) =>
      (heard.get(u) ?? []).filter((e) => e.type === "notification.upserted").map((e) => plain(e)),
    );
    // The badge each person was told last is their real count.
    for (const u of people) {
      const counts = (heard.get(u) ?? []).filter((e) => e.type === "notification.counts").at(-1);
      if (u === blocker) expect(counts).toBeUndefined();
      else expect(counts).toMatchObject(await notificationCounts(deps(), u, f.org.id));
    }
    return {
      views: views.map(plain).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      rows: rows.map((r) => ({ ...plain(r), read: r.readAt !== null, snoozed: r.snoozedUntil !== null })),
      pushes,
      upserted,
    };
  };

  const batch = await run("batch", false);
  const alone = await run("alone", true);
  expect(batch).toEqual(alone);
  // What that is, spelled out: who got what.
  const byUser = (u: string) => batch.rows.filter((r) => r.userId === u);
  expect(byUser(author)).toEqual([]);
  expect(byUser(blocker)).toEqual([]);
  expect(byUser(outsider)).toEqual([]);
  expect(byUser(f.agent.id)).toEqual([]);
  expect(byUser(fresh).map((r) => [r.kind, r.count])).toEqual([
    ["mention", 1],
    ["thread_reply", 1],
  ]);
  expect(byUser(merging).map((r) => [r.kind, r.count, r.latest])).toEqual([
    ["mention", 1, { text: "depois" }],
    ["thread_reply", 2, { text: "depois" }],
  ]);
  expect(byUser(readIt).map((r) => [r.kind, r.count, r.read])).toEqual([
    ["mention", 1, false],
    ["thread_reply", 1, true],
    ["thread_reply", 1, false],
  ]);
  expect(byUser(snoozed).map((r) => [r.kind, r.count, r.snoozed])).toEqual([
    ["mention", 1, false],
    ["thread_reply", 2, true],
  ]);
  // A snoozed row is written without telling the person; only the mentions ring a phone (a thread's reply is off there
  // by default).
  expect(batch.upserted[people.indexOf(snoozed)]).toHaveLength(1);
  expect(batch.pushes.map((p) => p.kind)).toEqual(["mention", "mention", "mention", "mention"]);
});

test("a thread's reply costs the same statements for 3 followers as for 40, and two at once both count", async () => {
  f = await setup();
  const root = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: "Pauta",
  });
  const follow = async (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await person(`p${ids.length}_${n}`));
    await f.db
      .insert(schema.channelMembers)
      .values(ids.map((userId) => ({ orgId: f.org.id, channelId: f.general.id, userId })));
    await f.db.insert(schema.threadFollows).values(
      ids.map((userId) => ({
        orgId: f.org.id,
        channelId: f.general.id,
        rootMessageId: root.id,
        userId,
        following: true,
      })),
    );
    return ids;
  };
  const reply = () =>
    insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      author: { type: "person", userId: f.owner.id },
      body: "Anotado",
    });
  const cost = async () => {
    const first = (await statementsDuring(async () => notifyMessage(deps(), f.org.id, (await reply()).id))).length;
    const merge = (await statementsDuring(async () => notifyMessage(deps(), f.org.id, (await reply()).id))).length;
    return { first, merge };
  };
  const few = await follow(3);
  // A muted follower hears nothing, even where they follow.
  await f.db
    .update(schema.threadFollows)
    .set({ following: false })
    .where(and(eq(schema.threadFollows.rootMessageId, root.id), eq(schema.threadFollows.userId, few[0] as string)));
  const small = await cost();
  await f.db.delete(schema.notifications);
  await follow(37);
  const large = await cost();
  expect(large).toEqual(small);

  // Two replies notified at the same time: one row per follower, holding both.
  await f.db.delete(schema.notifications);
  const [a, b] = [await reply(), await reply()];
  await Promise.all([notifyMessage(deps(), f.org.id, a.id), notifyMessage(deps(), f.org.id, b.id)]);
  const rows = await f.db
    .select({ userId: schema.notifications.userId, count: schema.notifications.count })
    .from(schema.notifications)
    .where(eq(schema.notifications.groupKey, `thread:${root.id}`));
  expect(rows).toHaveLength(39);
  expect(rows.every((r) => r.count === 2)).toBe(true);
  expect(rows.some((r) => r.userId === few[0])).toBe(false);

  // Resolving notifications across many users also costs constant statements (grouped badge counts).
  const fewIds = few.slice(1);
  await resolveNotifications(deps(), f.org.id, { groupKey: `thread:${root.id}` });
  const makeGroup = async (key: string, users: string[]) => {
    await notify(deps(), {
      orgId: f.org.id,
      userIds: users,
      kind: "mention",
      groupKey: key,
      actor: { type: "user", id: f.owner.id },
      source: { channelId: f.general.id, label: "geral" },
      latest: { text: "oi" },
    });
  };
  await makeGroup("res-small", fewIds);
  const resSmall = (await statementsDuring(() => resolveNotifications(deps(), f.org.id, { groupKey: "res-small" })))
    .length;
  const allUsers = rows.map((r) => r.userId);
  await makeGroup("res-large", allUsers);
  const resLarge = (await statementsDuring(() => resolveNotifications(deps(), f.org.id, { groupKey: "res-large" })))
    .length;
  expect(resLarge).toBe(resSmall);
});

test("grouped badge counts match per-person approval visibility (owner, admin, cover, required, permission)", async () => {
  f = await setup();
  const ana = await person("ana-owner");
  const bruno = await person("bruno-cover");
  const carla = await person("carla-required");
  const davi = await person("davi-member");
  await setMyCover(deps(), ana, f.org.id, { userId: bruno, mode: "always", risky: false, endsAt: null });

  const root = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: "Pedido",
  });
  const expiresAt = new Date(Date.now() + 3600_000);
  const [ownedApproval] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: root.id,
      toolUseId: "tu-owned",
      tool: "goal_upsert",
      scope: "",
      params: {},
      title: "Gravar meta",
      detail: "meta",
      why: "teste",
      actionHash: "h-owned",
      ownerUserId: ana,
      highRisk: false,
      expiresAt,
    })
    .returning();
  const [permApproval] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: root.id,
      toolUseId: "tu-perm",
      tool: REQUEST_PERMISSION_TOOL,
      scope: "",
      params: {},
      title: "Acesso",
      detail: "permissao",
      why: "teste",
      actionHash: "h-perm",
      ownerUserId: ana,
      highRisk: false,
      expiresAt,
    })
    .returning();
  const [requiredApproval] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: root.id,
      toolUseId: "tu-req",
      tool: "mail_send",
      scope: "",
      params: {},
      title: "Enviar email",
      detail: "email",
      why: "teste",
      actionHash: "h-req",
      ownerUserId: ana,
      highRisk: true,
      approvers: {
        required: true,
        userIds: [carla],
        label: "Carla",
        requestedBy: f.owner.id,
        requesterDecides: false,
      },
      expiresAt,
    })
    .returning();
  if (!ownedApproval || !permApproval || !requiredApproval) throw new Error("approvals not inserted");

  // Put all three approval rows on every person, including people who cannot decide them:
  // `stillDecides` inside `publishCountsOf` must filter each person's badge exactly like `notificationCounts`.
  const everyone = [f.owner.id, ana, bruno, carla, davi];
  const heard = new Map(everyone.map((u) => [u, hear(u)]));
  for (const [tag, row] of [
    ["owned", ownedApproval],
    ["perm", permApproval],
    ["req", requiredApproval],
  ] as const) {
    await notify(deps(), {
      orgId: f.org.id,
      userIds: everyone,
      kind: "approval",
      groupKey: `approval:${tag}:${row.id}`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source: { channelId: f.general.id, approvalId: row.id },
      latest: { title: row.title },
    });
  }
  // Expected visible counts:
  // - f.owner (org owner): owned + perm = 2 (NOT required, which is Carla-only)
  // - ana (ownerUserId): owned = 1 (NOT perm, NOT required)
  // - bruno (covers ana always, non-risky): owned (waiting) + the `approval_cover` notice from `setMyCover`
  // - carla (named in required): required = 1
  // - davi (plain member): 0
  const expected: Record<string, { unread: number; waiting: number }> = {
    [f.owner.id]: { unread: 2, waiting: 2 },
    [ana]: { unread: 1, waiting: 1 },
    [bruno]: { unread: 2, waiting: 1 },
    [carla]: { unread: 1, waiting: 1 },
    [davi]: { unread: 0, waiting: 0 },
  };
  for (const u of everyone) {
    const last = (heard.get(u) ?? []).filter((e) => e.type === "notification.counts").at(-1);
    const real = await notificationCounts(deps(), u, f.org.id);
    const want = expected[u];
    if (!want) throw new Error(`missing expected counts for ${u}`);
    expect(real).toEqual(want);
    expect(last).toMatchObject(real);
  }
});

test("same-millisecond concurrent merges preserve every actor and count", async () => {
  f = await setup();
  const a1 = await person("a1");
  const a2 = await person("a2");
  const a3 = await person("a3");
  const target1 = await person("t1");
  const target2 = await person("t2");
  const fixed = new Date("2026-06-01T12:00:00.000Z");
  const fixedDeps = { db: f.db, pubsub: f.pubsub, now: () => fixed };

  await notify(fixedDeps, {
    orgId: f.org.id,
    userIds: [target1, target2],
    kind: "thread_reply",
    groupKey: "thread:same-ms",
    actor: { type: "user", id: f.owner.id },
    source: { channelId: f.general.id, threadId: "same-ms", label: "geral" },
    latest: { text: "m0" },
  });
  await Promise.all(
    [a1, a2, a3].map((actorId, i) =>
      notify(fixedDeps, {
        orgId: f.org.id,
        userIds: [target1, target2],
        kind: "thread_reply",
        groupKey: "thread:same-ms",
        actor: { type: "user", id: actorId },
        source: { channelId: f.general.id, threadId: "same-ms", label: "geral" },
        latest: { text: `m${i + 1}` },
      }),
    ),
  );
  const rows = await f.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.groupKey, "thread:same-ms"));
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.count).toBe(4);
    expect(row.actors.map((a) => a.id).sort()).toEqual([f.owner.id, a1, a2, a3].sort());
  }
});

test("chunking past 1000 recipients, duplicates, empty lists, and non-merging retry idempotency", async () => {
  f = await setup();
  // Empty and self-only lists do nothing.
  expect(
    await notify(deps(), {
      orgId: f.org.id,
      userIds: [null, undefined, "", f.owner.id],
      kind: "mention",
      groupKey: "mention:empty",
      actor: { type: "user", id: f.owner.id },
      source: { channelId: f.general.id },
    }),
  ).toEqual([]);

  // Seed 1050 members (crosses NOTIFY_BATCH = 1000) with push devices on half.
  const total = 1050;
  const ids = Array.from({ length: total }, (_, i) => `chunk_u_${i}`);
  for (let i = 0; i < total; i += 500) {
    const part = ids.slice(i, i + 500);
    await f.db.insert(schema.users).values(part.map((id) => ({ id, name: id, email: `${id}@example.com` })));
    await f.db
      .insert(schema.organizationMembers)
      .values(part.map((userId) => ({ orgId: f.org.id, userId, role: "member" as const })));
    await f.db
      .insert(schema.pushDevices)
      .values(
        part
          .filter((_, j) => (i + j) % 2 === 0)
          .map((userId) => ({ userId, token: `tok-${userId}`, platform: "android" as const, locale: "pt-BR" })),
      );
  }
  const input = {
    orgId: f.org.id,
    // Include duplicates and the actor to verify deduplication before batching.
    userIds: [...ids, ids[0], ids[10], f.owner.id],
    kind: "mention" as const,
    groupKey: "mention:chunk-1050",
    actor: { type: "user" as const, id: f.owner.id },
    source: { channelId: f.general.id, label: "geral" },
    latest: { text: "aviso geral" },
  };
  let views: Awaited<ReturnType<typeof notify>> = [];
  const stmts = await statementsDuring(async () => {
    views = await notify(deps(), input);
  });
  expect(views).toHaveLength(total);
  // 2 chunks (1000 + 50): ~12-16 statements total, nowhere near O(N).
  expect(stmts.length).toBeLessThan(25);
  const pushes = await f.db
    .select({ id: schema.outbox.id })
    .from(schema.outbox)
    .where(eq(schema.outbox.kind, "push.send"));
  expect(pushes).toHaveLength(total / 2);

  // Retrying the exact same non-merging notification is a full no-op (even after a user reads/completes theirs).
  await f.db
    .update(schema.notifications)
    .set({ readAt: new Date(), doneAt: new Date() })
    .where(
      and(eq(schema.notifications.groupKey, "mention:chunk-1050"), eq(schema.notifications.userId, ids[0] as string)),
    );
  const retryViews = await notify(deps(), input);
  expect(retryViews).toEqual([]);
  const pushesAfter = await f.db
    .select({ id: schema.outbox.id })
    .from(schema.outbox)
    .where(eq(schema.outbox.kind, "push.send"));
  expect(pushesAfter).toHaveLength(total / 2);
});

/**
 * Deterministically pauses a single `selectDistinct` or `selectDistinctOn` query right after the database returns its
 * snapshot and before the caller processes it, letting tests interleave a concurrent write in the exact race window.
 */
function pauseOnceAfterRead(
  db: Fixture["db"],
  method: "selectDistinct" | "selectDistinctOn",
  between: () => Promise<void>,
): Fixture["db"] {
  let armed = true;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === method && armed) {
        return (...args: unknown[]) => {
          armed = false;
          const builder = (target[method] as (...a: unknown[]) => unknown)(...args) as {
            from: (...a: unknown[]) => { where: (...w: unknown[]) => unknown };
          };
          return {
            from(...fromArgs: unknown[]) {
              const q = builder.from(...fromArgs);
              const origWhere = q.where.bind(q);
              return new Proxy(q, {
                get(qt, qp, qr) {
                  if (qp === "where") {
                    return (...whereArgs: unknown[]) => {
                      const query = origWhere(...whereArgs) as PromiseLike<unknown> & {
                        orderBy?: (...o: unknown[]) => PromiseLike<unknown>;
                      };
                      const intercept = (inner: PromiseLike<unknown>) =>
                        (async () => {
                          const rows = await inner;
                          await between();
                          return rows;
                        })();
                      if (typeof query.orderBy === "function") {
                        const origOrderBy = query.orderBy.bind(query);
                        return new Proxy(query, {
                          get(wt, wp, wr) {
                            if (wp === "orderBy")
                              return (...orderArgs: unknown[]) => intercept(origOrderBy(...orderArgs));
                            if (wp === "then") {
                              return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
                                intercept(query).then(onFulfilled, onRejected);
                            }
                            return Reflect.get(wt, wp, wr);
                          },
                        });
                      }
                      return intercept(query);
                    };
                  }
                  return Reflect.get(qt, qp, qr);
                },
              });
            },
          };
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

test("concurrent registerPushDevice racing with enqueuePushes never caches a stale false", async () => {
  f = await setup();
  enableCaches(true);
  const newcomer = (await addMember(f.db, f.org.id, "member", "bia-race")).id;
  const remoteUser = (await addMember(f.db, f.org.id, "member", "caio-remote")).id;
  const noDevice = (await addMember(f.db, f.org.id, "member", "dora-none")).id;

  const seeded = await notify(deps(), {
    orgId: f.org.id,
    userIds: [newcomer, remoteUser, noDevice],
    kind: "mention",
    groupKey: "mention:race-1",
    actor: { type: "user", id: f.owner.id },
    source: { channelId: f.general.id, label: "geral" },
    latest: { text: "oi" },
  });
  expect(seeded).toHaveLength(3);
  caches.orgResources.clear();

  const rows = await f.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.groupKey, "mention:race-1"));
  const asks = rows.map((row) => ({ row, prefs: {} }));

  // Share cache invalidations over pubsub to verify cross-replica invalidation retires the batch load too.
  const stopSharing = shareCacheInvalidations(f.pubsub);
  try {
    const queryRead = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const racedDb = pauseOnceAfterRead(f.db, "selectDistinct", async () => {
      queryRead.resolve();
      await releaseRead.promise;
    });

    const batchPromise = enqueuePushes(racedDb, asks);
    await queryRead.promise;

    // 1) Local process registers newcomer's very first push device while selectDistinct's empty snapshot is in flight.
    expect(
      await registerPushDevice(f.db, newcomer, { token: "tok-newcomer-race", platform: "android", locale: "pt-BR" }),
    ).toBe(true);
    // 2) Another replica registers remoteUser's device and broadcasts its cache invalidation over pubsub.
    await f.db
      .insert(schema.pushDevices)
      .values({ userId: remoteUser, token: "tok-remote-race", platform: "android", locale: "pt-BR" });
    await f.pubsub.publish(CACHE_TOPIC, {
      type: "cache.invalidate",
      cache: "orgResources",
      op: "delete",
      key: `user:pushDevices:${remoteUser}`,
    });

    releaseRead.resolve();
    expect(await batchPromise).toBe(0);

    // Neither raced user may be poisoned with `false`; the bystander with no device is still cached as `false`.
    expect(caches.orgResources.get(`user:pushDevices:${newcomer}`)).toBeUndefined();
    expect(caches.orgResources.get(`user:pushDevices:${remoteUser}`)).toBeUndefined();
    expect(caches.orgResources.get(`user:pushDevices:${noDevice}`)).toBe(false);

    // The very next push enqueue immediately sees both newly registered devices and caches `true`.
    const second = await enqueuePushes(
      f.db,
      asks.map((a) => ({ ...a, dedupeKey: `push.send:${a.row.id}:after-register` })),
    );
    expect(second).toBe(2);
    expect(caches.orgResources.get(`user:pushDevices:${newcomer}`)).toBe(true);
    expect(caches.orgResources.get(`user:pushDevices:${remoteUser}`)).toBe(true);
    expect(caches.orgResources.get(`user:pushDevices:${noDevice}`)).toBe(false);
  } finally {
    stopSharing();
  }
});

test("enqueuePushes with caches enabled stays O(1) statements on 1000 recipients", async () => {
  f = await setup();
  enableCaches(true);
  const total = 1000;
  const ids = Array.from({ length: total }, (_, i) => `push_cache_u_${i}`);
  for (let i = 0; i < total; i += 500) {
    const part = ids.slice(i, i + 500);
    await f.db.insert(schema.users).values(part.map((id) => ({ id, name: id, email: `${id}@example.com` })));
    await f.db
      .insert(schema.organizationMembers)
      .values(part.map((userId) => ({ orgId: f.org.id, userId, role: "member" as const })));
    await f.db
      .insert(schema.pushDevices)
      .values(
        part
          .filter((_, j) => (i + j) % 2 === 0)
          .map((userId) => ({ userId, token: `tok-${userId}`, platform: "android" as const, locale: "pt-BR" })),
      );
  }
  await notify(deps(), {
    orgId: f.org.id,
    userIds: ids,
    kind: "mention",
    groupKey: "mention:push-1000",
    actor: { type: "user", id: f.owner.id },
    source: { channelId: f.general.id, label: "geral" },
    latest: { text: "alerta" },
  });
  await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  caches.orgResources.clear();

  const rows = await f.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.groupKey, "mention:push-1000"));
  const asks = rows.map((row) => ({ row, prefs: {} }));

  // Cold cache: 1 selectDistinct + 1 outbox insert = 2 statements.
  let coldCount = 0;
  const coldStmts = await statementsDuring(async () => {
    coldCount = await enqueuePushes(f.db, asks);
  });
  expect(coldCount).toBe(total / 2);
  expect(coldStmts).toHaveLength(2);

  // Warm cache: 0 selectDistinct + 1 outbox insert = 1 statement.
  let warmCount = 0;
  const warmStmts = await statementsDuring(async () => {
    warmCount = await enqueuePushes(
      f.db,
      asks.map((a) => ({ ...a, dedupeKey: `push.send:${a.row.id}:warm` })),
    );
  });
  expect(warmCount).toBe(total / 2);
  expect(warmStmts).toHaveLength(1);
});

test("merging notify racing with resolveNotifications opens a fresh row instead of updating a done row", async () => {
  f = await setup();
  const u1 = await person("bia-done-race");
  const u2 = await person("caio-done-race");

  await notify(deps(), {
    orgId: f.org.id,
    userIds: [u1, u2],
    kind: "thread_reply",
    groupKey: "thread:done-race",
    actor: { type: "user", id: f.owner.id },
    source: { channelId: f.general.id, threadId: "done-race", label: "geral" },
    latest: { text: "primeira" },
  });

  // Pause right after upsertMany's selectDistinctOn reads both open rows, then resolve u1's row before the UPDATE runs.
  const racedDb = pauseOnceAfterRead(f.db, "selectDistinctOn", async () => {
    await resolveNotifications(deps(), f.org.id, { groupKey: "thread:done-race", userIds: [u1] });
  });
  await notify(
    { db: racedDb, pubsub: f.pubsub },
    {
      orgId: f.org.id,
      userIds: [u1, u2],
      kind: "thread_reply",
      groupKey: "thread:done-race",
      actor: { type: "user", id: f.owner.id },
      source: { channelId: f.general.id, threadId: "done-race", label: "geral" },
      latest: { text: "segunda" },
    },
  );

  // u1's resolved row stayed done with count 1 and a fresh open row was created; u2's open row merged to count 2.
  const u1Rows = await f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.groupKey, "thread:done-race"), eq(schema.notifications.userId, u1)));
  expect(u1Rows).toHaveLength(2);
  expect(u1Rows.filter((r) => r.doneAt !== null).map((r) => r.count)).toEqual([1]);
  expect(u1Rows.filter((r) => r.doneAt === null).map((r) => [r.count, r.latest])).toEqual([[1, { text: "segunda" }]]);

  const u2Rows = await f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.groupKey, "thread:done-race"), eq(schema.notifications.userId, u2)));
  expect(u2Rows).toHaveLength(1);
  expect(u2Rows[0]?.count).toBe(2);
  expect(u2Rows[0]?.doneAt).toBeNull();
});

test("resolveNotifications empty matchers and clearIssueNotifications grouped counts", async () => {
  f = await setup();
  // Empty arrays short-circuit without touching the database.
  const emptyStmts = await statementsDuring(async () => {
    expect(await resolveNotifications(deps(), f.org.id, { groupKey: [] })).toBe(0);
    expect(await resolveNotifications(deps(), f.org.id, { groupKey: "g", ids: [] })).toBe(0);
    expect(await resolveNotifications(deps(), f.org.id, { groupKey: "g", userIds: [] })).toBe(0);
    expect(await resolveNotifications(deps(), f.org.id, { place: { channelId: f.general.id, threadIds: [] } })).toBe(0);
  });
  expect(emptyStmts).toEqual([]);

  // clearIssueNotifications across many users clears all rows and emits zeroed counts in constant statements.
  const users: string[] = [];
  for (let i = 0; i < 6; i++) users.push(await person(`iss-${i}`));
  const heard = new Map(users.map((u) => [u, hear(u)]));
  const issueId = crypto.randomUUID();
  await notify(deps(), {
    orgId: f.org.id,
    userIds: users,
    kind: "issue_comment",
    groupKey: `issue:${issueId}`,
    actor: { type: "user", id: f.owner.id },
    source: { issueId, issueNumber: 1, label: "Bug" },
    latest: { text: "olhando" },
  });
  const clearStmts = await statementsDuring(() => clearIssueNotifications(deps(), f.org.id, [issueId]));
  // 1 delete + 1 grouped count query (with orgHasApprovals bypassed when caches are off) = 2 statements.
  expect(clearStmts).toHaveLength(2);
  for (const u of users) {
    const last = (heard.get(u) ?? []).filter((e) => e.type === "notification.counts").at(-1);
    expect(last).toMatchObject({ unread: 0, waiting: 0 });
  }
});
