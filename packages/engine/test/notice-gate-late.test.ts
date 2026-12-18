import { afterEach, describe, expect, test } from "bun:test";
import { createFakePushSender } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { createJobHandlers, drainOutbox, notify, registerPushDevice } from "../src";
import { WAITING_GROUP } from "../src/context/proposals";
import { gateNotice, setNoticePresence, sweepNoticeGate } from "../src/notice-gate";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * The gatekeeper's late push (doug-0204 §3). Pushes run as the worker runs them: `notify`
 * enqueues `push.send`, `drainOutbox` with the real job handlers delivers it.
 */

let f: Fixture;
afterEach(async () => {
  setNoticePresence(null);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const { organizationMembers, unaskedNotices } = schema;

/** A member in UTC with no quiet hours (the worker's push job reads the real clock), `perDay` interruptions a day. */
async function person(opts: { phone?: boolean; perDay?: number } = {}) {
  f = await setup();
  const p = await addMember(f.db, f.org.id, "admin");
  await f.db
    .update(organizationMembers)
    .set({ timezone: "UTC", noticeGate: { quietStart: 0, quietEnd: 0, perDay: opts.perDay ?? 1 } })
    .where(and(eq(organizationMembers.orgId, f.org.id), eq(organizationMembers.userId, p.id)));
  if (opts.phone !== false)
    await registerPushDevice(f.db, p.id, { token: "a11e".repeat(16), platform: "ios", locale: "pt-BR" });
  return p;
}

const checkIn = (userId: string, key: string, now = new Date()) =>
  gateNotice(f.db, {
    orgId: f.org.id,
    userId,
    source: "instinct_check_in",
    category: "check_in",
    key,
    wanted: "now",
    summary: "Posso seguir com a campanha?",
    agentId: f.agent.id,
    channelId: f.general.id,
    now,
  });

const _teamWatch = (userId: string, now?: Date) =>
  notify(
    { db: f.db, pubsub: f.pubsub, ...(now ? { now: () => now } : {}) },
    {
      orgId: f.org.id,
      userIds: [userId],
      kind: "team_watch",
      groupKey: `team_watch:stuck:${crypto.randomUUID()}`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source: { channelId: f.general.id },
      latest: { text: "Um agente parado" },
    },
  );

describe("a push that comes past SENDING_KEPT_MS", () => {
  test("still counts once it rings: the next notice of the day goes to the summary (perDay 1)", async () => {
    const p = await person({ perDay: 1 });
    const push = createFakePushSender();
    const handlers = createJobHandlers({ ...f.jobDeps, push });
    // The proposal is decided while the worker is behind (a deploy, a full outbox): its push job waits > 1 h.
    const earlier = new Date(Date.now() - 2 * 3600_000);
    await notify(
      { db: f.db, pubsub: f.pubsub, now: () => earlier },
      {
        orgId: f.org.id,
        userIds: [p.id],
        kind: "proposal_waiting",
        groupKey: WAITING_GROUP,
        waiting: true,
        actor: { type: "agent", id: f.agent.id },
        source: { proposalId: crypto.randomUUID() },
      },
    );
    const status = async () =>
      (await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, p.id))).map((r) => r.status);
    expect(await status()).toEqual(["sending"]);
    // The workers' tick runs first: "never went", the interruption is given back.
    await sweepNoticeGate(f.db, new Date());
    expect(await status()).toEqual(["unreached"]);
    // Then the push job runs and sends: the phone rang, so it is counted after all.
    await drainOutbox(f.db, handlers);
    expect(push.sent).toHaveLength(1);
    expect(await status()).toEqual(["delivered"]);
    // The day's one interruption is spent: the check-in after it waits for the summary.
    // (Asked on the day the proposal was decided, which a clock near midnight would otherwise cross.)
    const gate = await checkIn(p.id, crypto.randomUUID(), new Date(earlier.getTime() + 1000));
    expect(gate.outcome).toBe("digest");
  });
});
