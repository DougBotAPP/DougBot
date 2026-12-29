import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { routineAlertsOf } from "../src/hand-off";
import { notifyRoutineAlerts, notifyRoutinePaused, notifyRoutineStalled } from "../src/notification-producers";
import {
  cleanAlertCard,
  type RoutineAlertCard,
  replyRoutineAlert,
  resolveRoutineAlertRef,
} from "../src/routine-alerts";
import { setupEach } from "./fixtures";
import { channelRoutine, routineDeps } from "./routine-fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { notifications } = schema;

test("2f94b96cb4: bounded lists take the first valid entries and never inspect a discarded suffix", () => {
  for (let gaps = 0; gaps < 16; gaps++) {
    const prefix = Array(gaps).fill(null);
    const values = Array.from({ length: 12 }, (_, i) => i);
    for (const kind of ["access", "budget"]) {
      const numbers = kind === "budget";
      const expected = numbers ? values : values.slice(0, 6).map(String);
      const list = [...prefix, ...expected];
      Object.defineProperty(list, list.length, {
        get() {
          throw Error("read past the last displayed item");
        },
      });
      const card = cleanAlertCard({ kind, target: "a", current: "a", proposed: "b", scopes: list, series: list });
      expect(card?.kind === "budget" ? card.series : card?.kind === "access" ? card.scopes : null).toEqual(expected);
    }
  }
});

const cards: RoutineAlertCard[] = [
  { kind: "diff", before: { title: "a", detail: "1" }, after: { title: "b" } },
  { kind: "conversation", from: "X", draft: "b" },
  { kind: "budget", current: "1", proposed: "2", series: [0, 1] },
  { kind: "choices", options: [{ label: "a", recommended: true }] },
  { kind: "checklist", items: [{ label: "b", tag: "2" }] },
  { kind: "release", branch: "main", checks: [{ label: "a", tone: "ok" }] },
  { kind: "access", target: "a", scopes: ["b", "a"] },
  { kind: "media", items: [{ title: "a", when: "b" }] },
];

test("2f94b96cb4: JSONB field order never wakes a read or snoozed card, changed content does", async () => {
  const f = await setup();
  const routine = await channelRoutine(f);
  const input = { orgId: f.org.id, routineId: routine.id };
  const rows = () =>
    f.db.select().from(notifications).where(eq(notifications.kind, "routine_alert")).orderBy(notifications.groupKey);
  for (let offset = 0; offset < cards.length; offset += 4) {
    const alerts = cards.slice(offset, offset + 4).map((card) => ({
      key: card.kind,
      title: "A",
      card: { ...card, primaryAction: "ok" },
      executorAgentId: f.agent.id,
    }));
    const report = (batch = alerts) => notifyRoutineAlerts({ db: f.db }, { ...input, alerts: batch });
    expect((await report()).raised).toBe(alerts.length);
    await f.db.update(notifications).set({ readAt: new Date(), snoozedUntil: new Date(Date.now() + 3600000) });
    const before = await rows();
    const reordered = alerts.map((a) => ({
      ...a,
      card: Object.fromEntries(Object.entries(a.card).reverse()) as typeof a.card,
    }));
    expect(await report(reordered)).toEqual({ raised: 0, resolved: 0 });
    expect(await rows()).toEqual(before);
    expect((await report(alerts.map((a) => ({ ...a, card: { ...a.card, primaryAction: "go" } })))).raised).toBe(
      alerts.length,
    );
    const closed = await countQueries(() => report([]));
    expect(closed.queries).toBeLessThanOrEqual(3);
    expect((await rows()).every((r) => r.doneAt)).toBe(true);
  }
});

test("numeric signs on zero and absent optional fields round-trip, but series order matters", async () => {
  const f = await setup();
  const routine = await channelRoutine(f);
  const report = (series: number[]) =>
    notifyRoutineAlerts(
      { db: f.db },
      {
        orgId: f.org.id,
        routineId: routine.id,
        alerts: [
          { key: "budget", title: "A", card: { kind: "budget", current: "1", proposed: "2", series, note: undefined } },
        ],
      },
    );
  for (const n of [1, 2, 3]) {
    expect((await report([0, n])).raised).toBe(1);
    expect((await report([-0, n])).raised).toBe(0);
    expect((await report([n, 0])).raised).toBe(1);
  }
});

test("malformed executor ids cannot reach UUID lookups", () => {
  for (let n = 0; n < 36; n++) {
    const id = "-".repeat(n + 1) + "a".repeat(35 - n);
    expect(routineAlertsOf([{ key: "a", title: "A", executor_agent_id: id }])).toEqual({
      alerts: [{ key: "a", title: "A" }],
    });
  }
});

test("task numbers outside int4 are ignored before a database lookup", async () => {
  const f = await setup();
  for (const id of ["2147483648", "9".repeat(80), "9".repeat(400)]) {
    const { queries, result } = await countQueries(() =>
      resolveRoutineAlertRef(f.db, f.org.id, f.owner.id, { kind: "task", id }),
    );
    expect(result).toEqual({});
    expect(queries).toBe(0);
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a concurrent re-report survives a reply to the preceding card",
  async () => {
    const f = await setup();
    const routine = await channelRoutine(f);
    const deps = routineDeps(f);
    await notifyRoutineAlerts(deps, { orgId: f.org.id, routineId: routine.id, alerts: [{ key: "a", title: "old" }] });
    const [row] = await f.db.select().from(notifications).where(eq(notifications.kind, "routine_alert"));
    if (!row) throw Error("missing alert");
    const readAt = new Date("2026-12-01T10:00:00Z");
    let reply!: ReturnType<typeof replyRoutineAlert>;
    await f.db.transaction(async (tx) => {
      await tx
        .update(notifications)
        .set({ latest: { title: "new", card: cards[0] }, readAt })
        .where(eq(notifications.id, row.id));
      reply = replyRoutineAlert(deps, f.owner.id, f.org.id, row.id, { text: "ok" });
      await Promise.race([
        waitForWriter(tx),
        reply.then(() => {
          throw Error("expected reply to wait");
        }),
      ]);
    });
    const { notification } = await reply;
    expect(notification.latest).toMatchObject({ title: "new", card: cards[0], reply: { text: "ok" } });
    expect(notification.readAt).toBe(readAt.toISOString());
  },
  20000,
);

test("29840e636c: pauses carry their reason and outages notify once per episode despite retries", async () => {
  const f = await setup();
  const r = await channelRoutine(f);
  const base = { orgId: f.org.id, routineId: r.id };
  const machineId = crypto.randomUUID();
  const keys = Array.from({ length: 16 }, (_, i) => String((i * i + 3 * i) % 11));
  for (const key of keys) {
    await notifyRoutinePaused(
      { db: f.db },
      { ...base, key, name: r.name, agentId: f.agent.id, creatorUserId: f.owner.id, reason: key, text: "paused" },
    );
    await notifyRoutineStalled({ db: f.db }, { ...base, machineId, machineName: "computer", outageKey: key });
  }
  for (const kind of ["routine_paused", "routine_stalled"]) {
    const rows = await f.db.select().from(notifications).where(eq(notifications.kind, kind));
    expect(rows).toHaveLength(new Set(keys).size);
    for (const row of rows) {
      expect(row.userId).toBe(f.owner.id);
      expect(row.count).toBe(1);
      if (kind === "routine_paused") expect(row.latest.reason).toBe(row.groupKey.split(":").at(-1));
    }
  }
});
