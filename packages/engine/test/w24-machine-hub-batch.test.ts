import { afterEach, describe, expect, test } from "bun:test";
import { eq, inArray, schema } from "@dougbot/db";
import { createMachineHub, createStreamBroker, type MachineHub, type Stream, type StreamBroker } from "../src";
import { type Fixture, setup } from "./fixtures";
import { fakeRunner, pairMachine, RUNNER } from "./machine-fixtures";
import { fakeSocket, until } from "./stream-fixtures";

let f: Fixture | undefined;
const hubs: MachineHub[] = [];
const brokers: StreamBroker[] = [];

afterEach(async () => {
  for (const b of brokers.splice(0)) b.stop();
  for (const h of hubs.splice(0)) await h.stop();
  await f?.machineHub?.stop();
  const current = f;
  f = undefined;
  await current?.close();
});

async function withIntervalTracker<T>(fn: (count: () => number) => Promise<T>): Promise<T> {
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  const active = new Set<unknown>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = origSet(...args);
    active.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
    active.delete(id);
    return origClear(id);
  }) as typeof clearInterval;
  try {
    return await fn(() => active.size);
  } finally {
    globalThis.setInterval = origSet;
    globalThis.clearInterval = origClear;
  }
}

function countMachineUpdates(db: Fixture["db"]) {
  const counts = { total: 0, machines: 0 };
  const origUpdate = db.update.bind(db);
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "update") {
        return (table: unknown, ...rest: unknown[]) => {
          counts.total++;
          if (table === schema.machines) counts.machines++;
          return (origUpdate as (...a: unknown[]) => unknown)(table, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { db: proxy, counts };
}

describe("machine hub heartbeat batching and shared ping sweep", () => {
  test("20 connected runners use 1 ping sweep timer and batch plain pong last_seen_at writes into 1 UPDATE", async () => {
    const fix = await setup({ machines: true });
    f = fix;
    const { db: countedDb, counts } = countMachineUpdates(fix.db);

    await withIntervalTracker(async (activeTimers) => {
      const hub = createMachineHub({
        db: countedDb,
        pubsub: fix.pubsub,
        replicaId: "batch-replica",
        heartbeatMs: 60_000,
        lastSeenFlushMs: 80,
      });
      hubs.push(hub);

      const baseTimers = activeTimers();
      const ids: string[] = [];
      const runners: ReturnType<typeof fakeRunner>[] = [];
      for (let i = 0; i < 20; i++) {
        const paired = await pairMachine({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, {
          name: `Box ${i}`,
          ...RUNNER,
        });
        ids.push(paired.machineId);
        const runner = fakeRunner(hub);
        await runner.hello(paired.token);
        runners.push(runner);
      }

      // 20 connected runners share 1 ping sweep timer instead of 20 per-connection intervals.
      expect(activeTimers() - baseTimers).toBe(1);

      // Push last_seen_at back in DB and clear local throttle to simulate next heartbeat cycle.
      const staleAt = new Date(Date.now() - 120_000);
      await fix.db.update(schema.machines).set({ lastSeenAt: staleAt }).where(inArray(schema.machines.id, ids));
      for (const r of runners) r.conn.lastSeenWrite = 0;

      counts.machines = 0;
      const beforePongs = Date.now();
      for (const r of runners) await r.frame({ type: "pong", at: beforePongs });

      // Plain pongs queue into pendingLastSeen (0 immediate DB writes) and start the 1 shared flush timer.
      expect(counts.machines).toBe(0);
      expect(activeTimers() - baseTimers).toBe(2);

      // After 1 flush interval, all 20 machines are updated in ONE batched UPDATE query.
      await Bun.sleep(130);
      expect(counts.machines).toBe(1);

      const rows = await fix.db
        .select({ id: schema.machines.id, online: schema.machines.online, lastSeenAt: schema.machines.lastSeenAt })
        .from(schema.machines)
        .where(inArray(schema.machines.id, ids));
      expect(rows).toHaveLength(20);
      for (const row of rows) {
        expect(row.online).toBe(true);
        expect(row.lastSeenAt?.getTime() ?? 0).toBeGreaterThanOrEqual(beforePongs - 50);
      }

      // Disconnecting all runners stops both shared timers cleanly.
      for (const r of runners) await r.disconnect();
      expect(activeTimers() - baseTimers).toBe(0);
    });
  });

  test("pongs carrying telemetry flush immediately and stop() flushes queued plain heartbeats", async () => {
    const fix = await setup({ machines: true });
    f = fix;
    const { db: countedDb, counts } = countMachineUpdates(fix.db);

    await withIntervalTracker(async (activeTimers) => {
      const hub = createMachineHub({
        db: countedDb,
        pubsub: fix.pubsub,
        replicaId: "telemetry-replica",
        heartbeatMs: 60_000,
        lastSeenFlushMs: 60_000,
      });
      hubs.push(hub);

      const baseTimers = activeTimers();
      const pairedA = await pairMachine({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, {
        name: "Telemetry box",
        ...RUNNER,
      });
      const pairedB = await pairMachine({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, {
        name: "Plain box",
        ...RUNNER,
      });
      const runnerA = fakeRunner(hub);
      const runnerB = fakeRunner(hub);
      await runnerA.hello(pairedA.token);
      await runnerB.hello(pairedB.token);
      runnerA.conn.lastSeenWrite = 0;
      runnerB.conn.lastSeenWrite = 0;

      // Telemetry pong flushes immediately without waiting for the 60s flush timer.
      counts.machines = 0;
      const load = { loadAvg: 0.2, loadPeak: 0.4, memoryAvg: 0.5, memoryPeak: 0.6, hours: 0.1 };
      await runnerA.frame({ type: "pong", at: Date.now(), load });
      expect(counts.machines).toBe(1);
      const [rowA] = await fix.db.select().from(schema.machines).where(eq(schema.machines.id, pairedA.machineId));
      expect(rowA?.load).toMatchObject(load);

      // Plain pong queues without writing, then stop() flushes it and cleans up all hub timers.
      counts.machines = 0;
      await runnerB.frame({ type: "pong", at: Date.now() });
      expect(counts.machines).toBe(0);

      await hub.stop();
      // 1 batched flush UPDATE + 2 markOffline UPDATEs = 3 total machine updates during stop().
      expect(counts.machines).toBe(3);
      expect(activeTimers() - baseTimers).toBe(0);
    });
  });

  test("shared ping sweep pings responsive runners and drops silent ones while keeping 1 timer", async () => {
    const fix = await setup({ machines: true });
    f = fix;
    await withIntervalTracker(async (activeTimers) => {
      const hub = createMachineHub({
        db: fix.db,
        pubsub: fix.pubsub,
        replicaId: "ping-sweep-replica",
        heartbeatMs: 100,
      });
      hubs.push(hub);

      const baseTimers = activeTimers();
      const responsive: ReturnType<typeof fakeRunner>[] = [];
      for (let i = 0; i < 6; i++) {
        const paired = await pairMachine({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, {
          name: `Alive ${i}`,
          ...RUNNER,
        });
        const r = fakeRunner(hub, { pong: true });
        await r.hello(paired.token);
        responsive.push(r);
      }
      const silentPaired = await pairMachine({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, {
        name: "Silent box",
        ...RUNNER,
      });
      const silent = fakeRunner(hub, { dead: true });
      await silent.hello(silentPaired.token);

      expect(activeTimers() - baseTimers).toBe(1);

      await until(() => silent.closed() !== null, "silent runner dropped");
      expect(silent.closed()).toMatchObject({ code: 4408, reason: "no pong" });
      await until(
        () => responsive.every((r) => r.sent.some((frame) => frame.type === "ping")),
        "all responsive runners pinged",
      );
      expect(responsive.every((r) => r.closed() === null)).toBe(true);

      await hub.stop();
      expect(activeTimers() - baseTimers).toBe(0);
    });
  });
});

describe("stream broker consolidated ping sweep", () => {
  test("8 concurrent streams share 1 ping timer and clean it up when the last stream closes", async () => {
    const fix = await setup();
    f = fix;
    const machine = await pairMachine({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, {
      name: "Stream box",
    });

    await withIntervalTracker(async (activeTimers) => {
      let viewerPings = 0;
      let runnerPings = 0;
      const hub = {
        async call(_machineId: string, request: { op: string; streamId?: string }) {
          if (request.op !== "stream.open") throw new Error(`unexpected ${request.op}`);
          const sock = fakeSocket();
          sock.socket.ping = () => {
            runnerPings++;
          };
          const link = broker.accept(sock.socket);
          await broker.fromRunner(
            link,
            JSON.stringify({ type: "stream.hello", token: machine.token, streamId: request.streamId }),
          );
          return { opened: true };
        },
      };
      const broker = createStreamBroker({
        db: fix.db,
        hub: hub as unknown as Pick<MachineHub, "call">,
        authorize: async (input) => ({ machineId: machine.machineId, agent: { id: input.agentId, handle: "dev" } }),
        limits: { pingMs: 50 },
      });
      brokers.push(broker);

      const baseTimers = activeTimers();
      const opened: Stream[] = [];
      for (let i = 0; i < 8; i++) {
        const viewer = fakeSocket();
        viewer.socket.ping = () => {
          viewerPings++;
        };
        const stream = broker.open(viewer.socket, {
          userId: fix.owner.id,
          orgId: fix.org.id,
          agentId: `agent-${Math.floor(i / 4)}`,
          request: { kind: "desktop", mode: "watch" },
        });
        opened.push(stream);
      }
      await until(() => opened.every((s) => s.runner !== null), "all 8 streams ready");

      // 8 concurrent streams share 1 ping sweep timer (not 8).
      expect(activeTimers() - baseTimers).toBe(1);

      await Bun.sleep(80);
      expect(viewerPings).toBeGreaterThanOrEqual(8);
      expect(runnerPings).toBeGreaterThanOrEqual(8);

      for (const s of opened) broker.close(s);
      expect(activeTimers() - baseTimers).toBe(0);
    });
  });
});
