import { afterEach, describe, expect, test } from "bun:test";
import {
  listenResumedTopic,
  MACHINE_PROTOCOL_VERSION,
  type PubSub,
  type RunnerFrame,
  type ServerFrame,
} from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { createMachineHub, MachineDroppedError, type MachineHub, MachineOfflineError } from "../src";
import { RPC_FALLBACK_POLL_STEPS_MS, RPC_LIVENESS_MS } from "../src/machine-hub";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";
import { until } from "./stream-fixtures";

let f: Fixture;
const hubs: MachineHub[] = [];

afterEach(async () => {
  while (hubs.length > 0) await hubs.pop()?.stop();
  await f?.close();
});

function delayedRunner(hub: MachineHub, delayMs: () => number, stdout = "ok") {
  const sent: ServerFrame[] = [];
  let onRequest: ((frame: Extract<ServerFrame, { type: "request" }>) => void) | null = null;
  const conn = hub.open({
    send(raw: string) {
      const frame = JSON.parse(raw) as ServerFrame;
      sent.push(frame);
      if (frame.type !== "request") return;
      if (onRequest) {
        onRequest(frame);
        return;
      }
      setTimeout(() => {
        const reply: RunnerFrame = {
          type: "result",
          id: frame.id,
          ok: true,
          data: { exitCode: 0, stdout, stderr: "" },
        };
        void hub.message(conn, JSON.stringify(reply));
      }, delayMs());
    },
    close() {},
  });
  return {
    conn,
    sent,
    setOnRequest(fn: ((frame: Extract<ServerFrame, { type: "request" }>) => void) | null) {
      onRequest = fn;
    },
    hello(token: string) {
      return hub.message(
        conn,
        JSON.stringify({
          type: "hello",
          token,
          hostname: "rpc-box",
          os: "linux",
          arch: "x64",
          version: "0.1.0",
          protocol: MACHINE_PROTOCOL_VERSION,
          workspace: "/tmp/ws",
          exec: true,
        }),
      );
    },
    disconnect() {
      return hub.close(conn, { code: 1006, reason: "dropped" });
    },
  };
}

describe("MachineHub.callRemote pub/sub wakeup and fallback polling", () => {
  test("wakes immediately via pub/sub with minimal DB queries instead of 500 ms busy-polling", async () => {
    f = await setup({ machines: true });
    const hubA = f.machineHub as MachineHub;
    // Production defaults (no rpcPollMs / rpcLivenessMs override).
    const hubB = createMachineHub({ db: f.db, pubsub: f.pubsub, replicaId: "replica-b" });
    hubs.push(hubB);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);

    let delay = 20;
    const runner = delayedRunner(hubA, () => delay, "rpc-ok");
    await runner.hello(paired.token);

    // Warm up pruneRows() once so subsequent query counts reflect only callRemote itself.
    await hubB.call(paired.machineId, { op: "exec", command: "warmup", timeoutSeconds: 30, stream: false });

    // Fast RPC (< 1 s): no redundant immediate SELECT and no fallback poll fires; wakes immediately on pub/sub.
    delay = 30;
    const fastStart = performance.now();
    const fast = await countQueries(() =>
      hubB.call(paired.machineId, { op: "exec", command: "fast", timeoutSeconds: 30, stream: false }),
    );
    const fastElapsed = performance.now() - fastStart;
    expect(fast.result).toMatchObject({ exitCode: 0, stdout: "rpc-ok" });
    // Fixed cost: getMachineById (1) + assertCanWork (1) + INSERT machine_rpc (1) + remote UPDATE running (1)
    // + remote UPDATE done (1) + 1 final SELECT machine_rpc (1) = 6 queries (0 redundant pre-wait SELECTs!).
    expect(fast.queries).toBe(6);
    expect(fastElapsed - delay).toBeLessThan(250);

    // Multi-second RPC (2.2 s): before this change 500 ms polling ran 5+ extra SELECTs (11+ queries total).
    // With stepped 1 s -> 3 s -> 10 s fallback, only the single 1 s fallback poll fires in 2.2 s -> 7 queries total.
    delay = 2200;
    const slowStart = performance.now();
    const slow = await countQueries(() =>
      hubB.call(paired.machineId, { op: "exec", command: "slow", timeoutSeconds: 30, stream: false }),
    );
    const slowElapsed = performance.now() - slowStart;
    expect(slow.result).toMatchObject({ exitCode: 0, stdout: "rpc-ok" });
    expect(slow.queries).toBeLessThanOrEqual(7);
    expect(slowElapsed - delay).toBeLessThan(250);
  }, 15_000);

  test("recovers cleanly via fallback poll when the pub/sub reply notification is lost (step 1 at 1 s and step 2 at +3 s)", async () => {
    f = await setup({ machines: true });
    const hubA = f.machineHub as MachineHub;
    const dropReplyPubSub: PubSub = {
      publish: (topic, event) => f.pubsub.publish(topic, event),
      subscribe: (topic, handler) => {
        if (topic.startsWith("machine-rpc-reply:")) return () => {};
        return f.pubsub.subscribe(topic, handler);
      },
    };
    const hubB = createMachineHub({ db: f.db, pubsub: dropReplyPubSub, replicaId: "replica-b-lost" });
    hubs.push(hubB);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);

    let delay = 20;
    const runner = delayedRunner(hubA, () => delay, "recovered-via-poll");
    await runner.hello(paired.token);

    // Reply arrives before step 1 (1 s) -> recovered at ~1 s.
    const started1 = performance.now();
    const res1 = await hubB.call(paired.machineId, {
      op: "exec",
      command: "lost-notify-fast",
      timeoutSeconds: 30,
      stream: false,
    });
    const elapsed1 = performance.now() - started1;
    expect(res1).toMatchObject({ exitCode: 0, stdout: "recovered-via-poll" });
    expect(elapsed1).toBeGreaterThanOrEqual(900);
    expect(elapsed1).toBeLessThan(2500);

    // Reply arrives after step 1 (1.2 s) -> recovered on step 2 (1 s + 3 s = 4 s, well under 5.5 s).
    delay = 1200;
    const started2 = performance.now();
    const res2 = await hubB.call(paired.machineId, {
      op: "exec",
      command: "lost-notify-step2",
      timeoutSeconds: 30,
      stream: false,
    });
    const elapsed2 = performance.now() - started2;
    expect(res2).toMatchObject({ exitCode: 0, stdout: "recovered-via-poll" });
    expect(elapsed2).toBeGreaterThanOrEqual(3800);
    expect(elapsed2).toBeLessThan(5500);
  }, 15_000);

  test("default stepped poll and liveness intervals keep >10x fewer polling SELECTs on 5-minute turns with <=10 s worst-case lag", () => {
    expect(RPC_FALLBACK_POLL_STEPS_MS).toEqual([1_000, 3_000, 10_000]);
    expect(RPC_LIVENESS_MS).toBe(10_000);

    const turnMs = 5 * 60_000;
    let t = 0;
    let step = 0;
    let fallbackPolls = 0;
    for (;;) {
      const delay = RPC_FALLBACK_POLL_STEPS_MS[Math.min(step, RPC_FALLBACK_POLL_STEPS_MS.length - 1)] ?? 10_000;
      t += delay;
      if (t >= turnMs) break;
      fallbackPolls++;
      step++;
    }
    const machineRpcSelects = fallbackPolls + 1; // +1 final readReply on pub/sub wakeup
    const livenessSelects = Math.floor((turnMs - 1) / RPC_LIVENESS_MS);
    const totalSelects = machineRpcSelects + livenessSelects;

    // Baseline (500 ms busy-poll + 5 s liveness): 602 machine_rpc + 60 machines = 662 polling SELECTs.
    expect(machineRpcSelects).toBe(32);
    expect(livenessSelects).toBe(29);
    expect(totalSelects).toBe(61);
    expect(602 / machineRpcSelects).toBeGreaterThan(18);
    expect(662 / totalSelects).toBeGreaterThan(10);
  });

  test("recovers immediately when pubsub.resumed signals LISTEN reconnect after a lost reply", async () => {
    f = await setup({ machines: true });
    const hubA = f.machineHub as MachineHub;
    const dropReplyPubSub: PubSub = {
      publish: (topic, event) => f.pubsub.publish(topic, event),
      subscribe: (topic, handler) => {
        if (topic.startsWith("machine-rpc-reply:")) return () => {};
        return f.pubsub.subscribe(topic, handler);
      },
    };
    const hubB = createMachineHub({ db: f.db, pubsub: dropReplyPubSub, replicaId: "replica-b-resumed" });
    hubs.push(hubB);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);

    const runner = delayedRunner(hubA, () => 20, "recovered-on-resumed");
    await runner.hello(paired.token);

    const started = performance.now();
    const pending = hubB.call(paired.machineId, { op: "exec", command: "resumed", timeoutSeconds: 30, stream: false });
    await Bun.sleep(100);
    await f.pubsub.publish(listenResumedTopic, { type: "pubsub.resumed" });
    const res = await pending;
    const elapsed = performance.now() - started;
    expect(res).toMatchObject({ exitCode: 0, stdout: "recovered-on-resumed" });
    expect(elapsed).toBeLessThan(600);
  }, 15_000);

  test("fails promptly on remote runner disconnect and on silent dead-replica liveness failure", async () => {
    f = await setup({ machines: true });
    const hubA = f.machineHub as MachineHub;
    const hubB = createMachineHub({
      db: f.db,
      pubsub: f.pubsub,
      replicaId: "replica-b-live",
      rpcLivenessMs: 50,
    });
    hubs.push(hubB);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);

    // 1. Live remote replica whose runner socket disconnects mid-RPC -> instant MachineDroppedError via pub/sub.
    const runner = delayedRunner(hubA, () => 60_000);
    runner.setOnRequest(() => {
      // Hold request open until disconnect.
    });
    await runner.hello(paired.token);
    const inFlight = hubB.call(paired.machineId, { op: "exec", command: "hang", timeoutSeconds: 60, stream: false });
    await until(() => runner.sent.some((s) => s.type === "request"), "request reached runner");
    const dropStart = performance.now();
    await runner.disconnect();
    await expect(inFlight).rejects.toBeInstanceOf(MachineDroppedError);
    expect(performance.now() - dropStart).toBeLessThan(500);

    // 2. Dead replica that never answers machine_rpc -> liveness check detects offline/moved machine promptly.
    await f.db
      .update(schema.machines)
      .set({
        online: true,
        connectedReplica: "dead-replica",
        lastSeenAt: new Date(),
        protocol: MACHINE_PROTOCOL_VERSION,
      })
      .where(eq(schema.machines.id, paired.machineId));
    const orphan = hubB.call(paired.machineId, { op: "exec", command: "orphan", timeoutSeconds: 60, stream: false });
    await until(
      async () => (await f.db.select().from(schema.machineRpc)).some((r) => r.status === "pending"),
      "orphan machine_rpc inserted",
    );
    const livenessStart = performance.now();
    await f.db
      .update(schema.machines)
      .set({ online: false, connectedReplica: null })
      .where(eq(schema.machines.id, paired.machineId));
    await expect(orphan).rejects.toBeInstanceOf(MachineOfflineError);
    expect(performance.now() - livenessStart).toBeLessThan(500);
  }, 15_000);
});
