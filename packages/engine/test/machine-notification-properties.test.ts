import { afterEach, beforeEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { listNotifications, type NotificationLatest, notifyDeviceJoinRequest, resolveDeviceJoinRequest } from "../src";
import { type Fixture, setup } from "./fixtures";
import { fakeRunner, pairMachine, RUNNER } from "./machine-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup({ machines: true });
});
afterEach(async () => {
  await f.machineHub?.stop();
  await f.close();
});

test("e07684258e: every pending join keeps its own system and available network facts through retries", async () => {
  const { org, owner } = f;
  const pending = new Map<string, NotificationLatest>();
  for (const os of ["darwin", "linux", "windows"])
    for (const ip of ["", "192.0.2.1", "2001:db8::1"])
      for (const location of ["São Paulo", null]) {
        const id = crypto.randomUUID();
        const request = { name: "workstation", id };
        const to = { orgId: org.id, orgName: org.name, makerId: owner.id, facts: "workstation", os, ip, location };
        await notifyDeviceJoinRequest(f, request, to);
        await notifyDeviceJoinRequest(f, request, to);
        pending.set(id, {
          title: org.name,
          text: to.facts,
          os,
          ...(ip ? { ip } : {}),
          ...(location ? { location } : {}),
        });
      }
  for (const id of [...pending.keys()].reverse()) {
    const page = await listNotifications(f, owner.id, org.id, { filter: "waiting" });
    expect(page.counts.waiting).toBe(pending.size);
    expect(new Map(page.items.map((row) => [row.source.requestId, row.latest]))).toEqual(pending);
    await resolveDeviceJoinRequest(f, org.id, id);
    pending.delete(id);
  }
});

test("9c44fb5bca: only accepted reports cross the disk threshold, once until a reading below 80%", async () => {
  const { db, machineHub, org, owner } = f;
  if (!machineHub) throw Error("missing hub");
  const { token, machineId } = await pairMachine(f, owner.id, org.id, RUNNER);
  const runner = fakeRunner(machineHub);
  await runner.hello(token);
  let seq = 0;
  const report = (diskUse?: number) =>
    runner.frame({
      type: "pong",
      at: ++seq,
      load: { loadAvg: 0.1, loadPeak: 0.5, memoryAvg: 0.3, memoryPeak: 0.4, hours: 0.2, diskUse },
    });
  const warnings = async () =>
    (await db.select().from(schema.notifications).where(eq(schema.notifications.kind, "computer_disk_full"))).length;
  const setReplica = (connectedReplica: string) =>
    db.update(schema.machines).set({ connectedReplica }).where(eq(schema.machines.id, machineId));
  await setReplica("other");
  await report(0.99);
  expect(await warnings()).toBe(0);
  await setReplica("replica-a");
  let count = 0;
  for (const dip of [undefined, 0.7999, 0.8, 0.8499, 0.85, 1]) {
    expect((await countQueries(() => report(0.5))).queries).toBe(1);
    await Promise.all([report(0.85), report(0.91), report(0.86)]);
    await report(dip);
    await report();
    await report(0.95);
    count += dip !== undefined && dip < 0.8 ? 2 : 1;
    expect(await warnings()).toBe(count);
  }
}, 30000);
