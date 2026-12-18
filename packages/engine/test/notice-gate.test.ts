import { afterEach, describe, expect, test } from "bun:test";
import {
  apnsRequest,
  createFakePushSender,
  createFakeWhatsAppGateway,
  createMemoryPresence,
  fcmMessage,
  userTopic,
} from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import { parseBlockSpec } from "@dougbot/ui/blocks/spec";
import {
  createJobHandlers,
  createWhatsAppAccount,
  deliverPush,
  deliverSectorCards,
  drainOutbox,
  ensureRightHand,
  notify,
  openDm,
  postPersonMessage,
  registerPushDevice,
} from "../src";
import { createConversationArtifact } from "../src/artifacts";
import { WAITING_GROUP } from "../src/context/proposals";
import { openPersonAgentDm } from "../src/dms";
import { sweepInstinctCheckIns } from "../src/instinct-check-in";
import { insertMessage } from "../src/messages";
import {
  type DecideInput,
  decideNotice,
  type GateInput,
  gateNotice,
  HELD_FOR_SUMMARY,
  keepCategory,
  lowerCategory,
  markDigested,
  NOTICE_UNCERTAIN,
  noticeBannerShown,
  noticeNotNow,
  noticeSaid,
  OWN_REMINDER,
  pendingDigest,
  pushTtlSeconds,
  quietNow,
  readGatePrefs,
  SENDING_KEPT_MS,
  setGateSettings,
  setNoticePresence,
  sweepNoticeGate,
} from "../src/notice-gate";
import { askOnceOnOpen, GATE_ASK_META } from "../src/notice-gate-ask";
import { noticePrefsView, setNoticeGate } from "../src/notice-prefs";
import { quietForPeople, remindBrowserHandoffNotifications } from "../src/notification-producers";
import {
  decidedByPerson,
  markAllNotificationsRead,
  markNotificationDone,
  markNotificationRead,
  remindNotifications,
  rewriteNotification,
  snoozeNotification,
  wakeSnoozedNotifications,
} from "../src/notifications";
import { blockOpened, runBlockAct } from "../src/sector-cards/cards";
import { addMember, type Fixture, setup } from "./fixtures";

/** The notice gatekeeper (docs/adr/doug-0204-notice-gatekeeper.md). */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const { unaskedNotices, organizationMembers } = schema;

/** São Paulo (UTC-3): 22:00–08:00 there is 01:00–11:00 UTC. */
const ZONE = "America/Sao_Paulo";
const at = (iso: string) => new Date(`${iso}-03:00`);

/**
 * The fixture's owner, in São Paulo, with the defaults (the fixture turns quiet hours off for every other test), and a
 * phone, so what rings can reach them (§3).
 */
async function inSaoPaulo() {
  f = await setup();
  await f.db
    .update(organizationMembers)
    .set({ timezone: ZONE, noticeGate: {} })
    .where(and(eq(organizationMembers.orgId, f.org.id), eq(organizationMembers.userId, f.owner.id)));
  await registerPushDevice(f.db, f.owner.id, { token: "5a0d".repeat(16), platform: "ios", locale: "pt-BR" });
}

const gate = (over: Partial<GateInput> & { key: string; now: Date }) =>
  gateNotice(f.db, {
    orgId: f.org.id,
    userId: f.owner.id,
    source: "test",
    category: "check_in",
    wanted: "now",
    agentId: f.agent.id,
    channelId: f.general.id,
    summary: `about ${over.key}`,
    ...over,
  });

/** The `push.send` jobs a snooze's wake left, run as the worker runs them (`jobs.ts`). */
async function wakePushes(push: ReturnType<typeof createFakePushSender>, now?: Date) {
  const jobs = await f.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.kind, "push.send"), eq(schema.outbox.status, "pending")));
  for (const job of jobs.filter((j) => typeof j.payload.wake === "number")) {
    await deliverPush({ db: f.db, push, ...(now ? { now: () => now } : {}) }, String(job.payload.notificationId), {
      wake: job.payload.wake as number,
    });
    await f.db.delete(schema.outbox).where(eq(schema.outbox.id, job.id));
  }
}

const rowsOf = async () =>
  f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, f.owner.id)).orderBy(unaskedNotices.createdAt);

describe("the rule", () => {
  const base: DecideInput = {
    wanted: "now",
    rings: true,
    critical: false,
    quiet: false,
    dismissed: false,
    duplicate: false,
    lowered: false,
    expired: false,
    ringsToday: 0,
    perDay: 1,
    digestable: true,
  };
  const out = (over: Partial<DecideInput>) => {
    const d = decideNotice({ ...base, ...over });
    return `${d.outcome}:${d.reason}${d.held ? ":held" : ""}`;
  };

  test("says it now only when nothing stands in the way", () => {
    expect(out({})).toBe("now:ok");
    expect(out({ ringsToday: 1 })).toBe("digest:limit");
    expect(out({ ringsToday: 1, perDay: 2 })).toBe("now:ok");
    // What doesn't ring isn't counted.
    expect(out({ rings: false, ringsToday: 5 })).toBe("now:ok");
  });

  test("in doubt, or with no judge, never now", () => {
    expect(out({ wanted: null })).toBe("digest:unsure");
    expect(out({ wanted: null, critical: true })).toBe("digest:unsure");
  });

  test("the quiet hours keep it for a second look; only the critical rings through them", () => {
    expect(out({ quiet: true })).toBe("digest:quiet:held");
    expect(out({ quiet: true, critical: true })).toBe("now:critical");
    expect(out({ quiet: true, ringsToday: 9, critical: true })).toBe("now:critical");
  });

  test("what is no longer true, was dismissed or already said is silent, before anything else", () => {
    expect(out({ expired: true, critical: true })).toBe("silent:expired");
    expect(out({ dismissed: true, wanted: "approval" })).toBe("silent:dismissed");
    expect(out({ duplicate: true })).toBe("silent:duplicate");
  });

  test("a lowered category goes to the summary, a card included; what can't be summed up is silence", () => {
    expect(out({ lowered: true })).toBe("digest:lowered");
    expect(out({ lowered: true, wanted: "approval" })).toBe("digest:lowered");
    expect(out({ wanted: "approval", ringsToday: 9 })).toBe("approval:source");
    expect(out({ ringsToday: 1, digestable: false })).toBe("silent:limit");
  });
});

describe("a push's expiry", () => {
  test("ends before the next quiet hours and the notice's own validity, never past a day", () => {
    const prefs = { quietStart: 22 * 60, quietEnd: 8 * 60 };
    const now = at("2026-12-17T20:00:00");
    const quiet = quietNow(prefs, ZONE, now);
    expect(quiet.quiet).toBe(false);
    expect(pushTtlSeconds({ now, quiet })).toBe(2 * 3600);
    expect(pushTtlSeconds({ now, quiet, validUntil: at("2026-12-17T20:30:00") })).toBe(1800);
    const morning = at("2026-12-17T09:00:00");
    expect(pushTtlSeconds({ now: morning, quiet: quietNow(prefs, ZONE, morning) })).toBe(13 * 3600);
    const none = { quietStart: 0, quietEnd: 0 };
    expect(pushTtlSeconds({ now, quiet: quietNow(none, ZONE, now) })).toBe(86_400);
    expect(pushTtlSeconds({ now, quiet, validUntil: at("2026-12-17T19:00:00") })).toBe(0);
  });

  test("reaches APNs and FCM as their own expiry", () => {
    const m = { to: "t", platform: "ios" as const, title: "a", body: "b", data: {}, ttlSeconds: 600 };
    const now = 1_000_000_000_000;
    expect(apnsRequest(m, "app.dougbot", now).headers["apns-expiration"]).toBe(String(now / 1000 + 600));
    expect(apnsRequest({ ...m, ttlSeconds: 0 }, "app.dougbot", now).headers["apns-expiration"]).toBe("0");
    expect(fcmMessage({ ...m, platform: "android" }).message.android.ttl).toBe("600s");
  });
});

describe("the day's interruptions", () => {
  test("one a day by default, as the person chose otherwise, counted on their own calendar day", async () => {
    await inSaoPaulo();
    expect((await gate({ key: "a", now: at("2026-12-17T09:00:00") })).outcome).toBe("now");
    const second = await gate({ key: "b", now: at("2026-12-17T10:00:00") });
    expect([second.outcome, second.reason]).toEqual(["digest", "limit"]);
    // A card that waits for the person doesn't ring: no interruption spent.
    expect((await gate({ key: "c", wanted: "approval", rings: false, now: at("2026-12-17T10:30:00") })).outcome).toBe(
      "approval",
    );
    await setGateSettings(f.db, f.org.id, f.owner.id, { perDay: 2 });
    expect((await gate({ key: "d", now: at("2026-12-17T11:00:00") })).outcome).toBe("now");
    expect((await gate({ key: "e", now: at("2026-12-17T12:00:00") })).reason).toBe("limit");
    // 21:00 in São Paulo is already the next day in UTC: still today's count.
    expect((await gate({ key: "f", now: at("2026-12-17T21:00:00") })).reason).toBe("limit");
    expect((await gate({ key: "g", now: at("2026-12-18T09:00:00") })).outcome).toBe("now");
    const rows = await rowsOf();
    expect(rows.map((r) => r.status)).toEqual([
      "delivered",
      "queued",
      "delivered",
      "delivered",
      "queued",
      "queued",
      "delivered",
    ]);
  });

  test("the same item is said once; Agora não silences that item only", async () => {
    await inSaoPaulo();
    await setGateSettings(f.db, f.org.id, f.owner.id, { perDay: 3 });
    const first = await gate({ key: "lead-1", now: at("2026-12-17T09:00:00") });
    await noticeSaid(f.db, first.id, { artifactIds: ["7d1c6a1e-0000-4000-8000-000000000001"] });
    expect((await gate({ key: "lead-1", now: at("2026-12-17T09:30:00") })).reason).toBe("duplicate");
    expect(
      await noticeNotNow(f.db, f.owner.id, f.org.id, "7d1c6a1e-0000-4000-8000-000000000001", at("2026-12-17T09:40:00")),
    ).toBe(true);
    // Days later, the same item is still silent; another of its kind is not.
    expect((await gate({ key: "lead-1", now: at("2026-12-20T09:00:00") })).reason).toBe("dismissed");
    expect((await gate({ key: "lead-2", now: at("2026-12-20T09:10:00") })).outcome).toBe("now");
  });

  test("Menos disso sends the category to the summary; Continuar avisando brings it back", async () => {
    await inSaoPaulo();
    await setGateSettings(f.db, f.org.id, f.owner.id, { perDay: 3 });
    await gate({
      key: "x",
      category: "learned_offer",
      wanted: "approval",
      rings: false,
      now: at("2026-12-17T09:00:00"),
    });
    await lowerCategory(f.db, f.owner.id, f.org.id, "learned_offer", at("2026-12-17T09:05:00"));
    const lowered = await gate({
      key: "y",
      category: "learned_offer",
      wanted: "approval",
      now: at("2026-12-17T10:00:00"),
    });
    expect([lowered.outcome, lowered.reason]).toEqual(["digest", "lowered"]);
    // Other categories are untouched.
    expect((await gate({ key: "z", now: at("2026-12-17T10:10:00") })).outcome).toBe("now");
    const [first] = await rowsOf();
    expect(first?.reaction).toBe("less");
    await keepCategory(f.db, f.owner.id, f.org.id, "learned_offer", at("2026-12-17T11:00:00"));
    expect(
      (await gate({ key: "w", category: "learned_offer", wanted: "approval", now: at("2026-12-17T11:10:00") })).outcome,
    ).toBe("approval");
  });
});

describe("the quiet hours", () => {
  test("hold what came in; at their end what stopped being true is dropped and the rest waits for the summary", async () => {
    await inSaoPaulo();
    const night = at("2026-12-17T23:30:00");
    const stale = await gate({ key: "meeting", now: night, validUntil: at("2026-12-18T07:00:00") });
    const kept = await gate({ key: "lead", now: night, validUntil: at("2026-12-18T20:00:00") });
    expect([stale.outcome, stale.held, kept.outcome, kept.held]).toEqual(["digest", true, "digest", true]);
    // Still quiet: nothing moves.
    expect(await sweepNoticeGate(f.db, at("2026-12-18T06:00:00"))).toEqual({ queued: 0, dropped: 0 });
    // Over: looked at once more, never sent on its own (no burst at 08:00).
    expect(await sweepNoticeGate(f.db, at("2026-12-18T08:15:00"))).toEqual({ queued: 1, dropped: 1 });
    const rows = await rowsOf();
    expect(rows.map((r) => [r.itemKey, r.status])).toEqual([
      ["meeting", "dropped"],
      ["lead", "queued"],
    ]);
    const digest = await pendingDigest(f.db, f.org.id, f.owner.id, at("2026-12-18T08:20:00"));
    expect(digest.lines).toEqual(["about lead"]);
    await markDigested(f.db, digest.ids, at("2026-12-18T08:20:00"));
    expect((await pendingDigest(f.db, f.org.id, f.owner.id, at("2026-12-18T08:21:00"))).lines).toEqual([]);
    // The quiet doesn't spend the day's interruption.
    expect((await gate({ key: "other", now: at("2026-12-18T09:00:00") })).outcome).toBe("now");
  });

  test("the person sets their own; the critical goes through them", async () => {
    await inSaoPaulo();
    const view = await setGateSettings(f.db, f.org.id, f.owner.id, {
      quietStart: "23:30",
      quietEnd: "06:45",
      perDay: 2,
    });
    expect(view).toEqual({ quietStart: "23:30", quietEnd: "06:45", perDay: 2 });
    expect((await gate({ key: "a", now: at("2026-12-17T23:00:00") })).outcome).toBe("now");
    expect((await gate({ key: "b", now: at("2026-12-17T23:45:00") })).reason).toBe("quiet");
    expect((await gate({ key: "c", critical: true, now: at("2026-12-18T01:00:00") })).outcome).toBe("now");
    // A wrong value changes nothing.
    await setGateSettings(f.db, f.org.id, f.owner.id, { quietStart: "25:00", perDay: 7 });
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).quietStart).toBe(23 * 60 + 30);
  });
});

describe("pushes", () => {
  /** Quiet hours around this very minute (UTC), or starting in two hours. */
  async function quietAroundNow(inside: boolean) {
    f = await setup();
    const m = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const shift = (n: number) => (m + n + 1440) % 1440;
    await f.db
      .update(organizationMembers)
      .set({
        timezone: "UTC",
        noticeGate: inside
          ? { quietStart: shift(-60), quietEnd: shift(60) }
          : { quietStart: shift(120), quietEnd: shift(180) },
      })
      .where(eq(organizationMembers.userId, f.owner.id));
    await registerPushDevice(f.db, f.owner.id, { token: "a0b1".repeat(16), platform: "ios", locale: "pt-BR" });
  }
  const reply = (latest: Record<string, unknown> = { text: "Pronto" }, source: Record<string, unknown> = {}) =>
    notify(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        userIds: [f.owner.id],
        kind: "agent_reply",
        groupKey: `agent_reply:${crypto.randomUUID()}`,
        actor: { type: "agent", id: f.agent.id },
        source: { channelId: f.general.id, ...source },
        latest,
      },
    );

  test("during the quiet hours a push is held, recorded, and never sent later", async () => {
    await quietAroundNow(true);
    const push = createFakePushSender();
    const [n] = await reply();
    const delivery = await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(delivery.quiet).toBe(true);
    expect(push.sent).toEqual([]);
    const rows = await rowsOf();
    expect(rows.map((r) => [r.category, r.status, r.itemKey])).toEqual([["held_push", "held", n?.id ?? ""]]);
    // Asked again (a retry), it is still one record.
    await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(await rowsOf()).toHaveLength(1);
  });

  /** A message in #general with this meta, as a reminder routine or the server would post it. */
  const posted = async (meta: Record<string, unknown>) => {
    const [m] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body: "Reminder: Ligar para o contador",
        meta,
      })
      .returning();
    return m?.id ?? "";
  };

  test("the person's own reminder rings through the quiet hours; what the server marks a reminder doesn't", async () => {
    await quietAroundNow(true);
    const push = createFakePushSender();
    const mine = await posted({ reminder: true, reminderText: "Ligar para o contador", [OWN_REMINDER]: f.owner.id });
    const [n] = await reply({ text: "Ligar para o contador" }, { messageId: mine });
    await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(push.sent).toHaveLength(1);
    // Even marked `reminder`, a message not set by the person for themselves (another's, or the server's) is held.
    const theirs = await posted({ reminder: true, [OWN_REMINDER]: "someone-else" });
    const [o] = await reply({ text: "Ligar", reminder: true }, { messageId: theirs });
    expect((await deliverPush({ db: f.db, push }, o?.id ?? "")).quiet).toBe(true);
    expect(push.sent).toHaveLength(1);
  });

  test("an agent's 'still needs you' nag is the server's, not the person's reminder: the quiet hours hold it", async () => {
    await quietAroundNow(true);
    const handoffId = crypto.randomUUID();
    const [n] = await notify(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        userIds: [f.owner.id],
        kind: "browser_handoff",
        groupKey: `browser_handoff:${handoffId}`,
        waiting: true,
        actor: { type: "agent", id: f.agent.id },
        source: { channelId: f.general.id },
        latest: { text: "Preciso de você no navegador" },
      },
    );
    await remindBrowserHandoffNotifications({ db: f.db, pubsub: f.pubsub }, f.org.id, handoffId);
    const push = createFakePushSender();
    expect((await deliverPush({ db: f.db, push }, n?.id ?? "")).quiet).toBe(true);
    expect(push.sent).toEqual([]);
  });

  test("the person's own 'Volto a avisar' keeps the quiet hours and rings as they end", async () => {
    await quietAroundNow(true);
    const [n] = await reply({ text: "Relatório pronto" });
    const id = n?.id ?? "";
    await f.db
      .update(schema.notifications)
      .set({ snoozedUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.notifications.id, id));
    // Due inside the quiet: it waits for their end, not silenced and not left to the summary.
    expect(await wakeSnoozedNotifications({ db: f.db, pubsub: f.pubsub })).toBe(0);
    const [waiting] = await f.db.select().from(schema.notifications).where(eq(schema.notifications.id, id));
    const end = waiting?.snoozedUntil?.getTime() ?? 0;
    expect(end).toBeGreaterThan(Date.now() + 55 * 60_000);
    expect(end).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
    // Only what the quiet held when it came in (its banner and its push); the snooze adds nothing for the summary.
    expect((await rowsOf()).map((r) => [r.category, r.itemKey, r.status])).toEqual([["held_push", id, "held"]]);
    // The quiet is over (here: turned off) and its time came: it wakes and rings.
    await f.db
      .update(organizationMembers)
      .set({ noticeGate: { quietStart: 0, quietEnd: 0 } })
      .where(eq(organizationMembers.userId, f.owner.id));
    await f.db
      .update(schema.notifications)
      .set({ snoozedUntil: new Date(Date.now() - 1000) })
      .where(eq(schema.notifications.id, id));
    expect(await wakeSnoozedNotifications({ db: f.db, pubsub: f.pubsub })).toBe(1);
    const push = createFakePushSender();
    await wakePushes(push);
    expect(push.sent).toHaveLength(1);
    // Said by its wake, it is no longer waiting for a summary.
    expect((await rowsOf()).map((r) => r.status)).toEqual(["delivered"]);
  });

  test("what rings through the quiet hours doesn't expire when they start", async () => {
    f = await setup();
    const m = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    await f.db
      .update(organizationMembers)
      .set({ timezone: "UTC", noticeGate: { quietStart: (m + 2) % 1440, quietEnd: (m + 120) % 1440 } })
      .where(eq(organizationMembers.userId, f.owner.id));
    await registerPushDevice(f.db, f.owner.id, { token: "f0e1".repeat(16), platform: "ios", locale: "pt-BR" });
    const [n] = await notify(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        userIds: [f.owner.id],
        kind: "device.in_use",
        groupKey: `device.in_use:${crypto.randomUUID()}`,
        actor: { type: "agent", id: f.agent.id },
        source: { channelId: f.general.id },
        latest: { text: "Usando seu computador" },
      },
    );
    const push = createFakePushSender();
    await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]?.ttlSeconds ?? 0).toBeGreaterThan(3600);
  });

  test("outside them, a push expires before they start", async () => {
    await quietAroundNow(false);
    const push = createFakePushSender();
    const [n] = await reply();
    await deliverPush({ db: f.db, push }, n?.id ?? "");
    const ttl = push.sent[0]?.ttlSeconds ?? 0;
    expect(ttl).toBeGreaterThan(2 * 3600 - 120);
    expect(ttl).toBeLessThanOrEqual(2 * 3600);
  });

  test("a push the provider doesn't confirm is uncertain and is not sent again elsewhere; its message stays said", async () => {
    f = await setup();
    const token = "c0d1".repeat(16);
    await registerPushDevice(f.db, f.owner.id, { token, platform: "ios", locale: "pt-BR" });
    const push = createFakePushSender({ failing: [token] });
    const messageId = crypto.randomUUID();
    const g = await gate({ key: "m", now: new Date() });
    await noticeSaid(f.db, g.id, { messageId });
    const [n] = await reply({ text: "Novidade" }, { messageId });
    const delivery = await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(delivery.uncertain).toBe(true);
    expect(push.sent).toEqual([]);
    // Said in the conversation, it was said all the same: it stays delivered (counted), its push marked uncertain.
    const [row] = await rowsOf();
    expect([row?.status, row?.refs.reach, row?.refs.pushUncertain]).toEqual(["delivered", "chat", true]);
  });

  test("a notification alone whose push no device confirms is uncertain, and gives the day's interruption back", async () => {
    f = await setup();
    await f.db
      .update(organizationMembers)
      .set({ timezone: "UTC", noticeGate: { quietStart: 0, quietEnd: 0 } })
      .where(eq(organizationMembers.userId, f.owner.id));
    const token = "c0d3".repeat(16);
    await registerPushDevice(f.db, f.owner.id, { token, platform: "ios", locale: "pt-BR" });
    const push = createFakePushSender({ failing: [token] });
    const [n] = await notify(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        userIds: [f.owner.id],
        kind: "proposal_waiting",
        groupKey: `proposals:${crypto.randomUUID()}`,
        waiting: true,
        actor: { type: "agent", id: f.agent.id },
        source: { proposalId: crypto.randomUUID() },
      },
    );
    // On its way, it holds the day's interruption.
    expect((await rowsOf()).map((r) => r.status)).toEqual(["sending"]);
    expect((await gate({ key: "while-sending", now: new Date() })).outcome).toBe("digest");
    const delivery = await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(delivery.uncertain).toBe(true);
    expect((await rowsOf()).map((r) => r.status)).toEqual(["uncertain", "queued"]);
    expect((await gate({ key: "after", now: new Date() })).outcome).toBe("now");
  });

  test("an uncertain notice is marked on the message it said, which stays as it was", async () => {
    f = await setup();
    const token = "c0d2".repeat(16);
    await registerPushDevice(f.db, f.owner.id, { token, platform: "ios", locale: "pt-BR" });
    const push = createFakePushSender({ failing: [token] });
    const messageId = await posted({});
    const g = await gate({ key: "m", now: new Date() });
    await noticeSaid(f.db, g.id, { messageId });
    const [n] = await reply({ text: "Novidade" }, { messageId });
    await deliverPush({ db: f.db, push }, n?.id ?? "");
    const [message] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    expect(message?.meta[NOTICE_UNCERTAIN]).toBe(true);
    expect(message?.body).toBe("Reminder: Ligar para o contador");
  });
});

describe("three in a row with no reaction", () => {
  test("the agent asks once, in the next conversation opened with it; unanswered for a day, the category goes to the summary", async () => {
    await inSaoPaulo();
    await setGateSettings(f.db, f.org.id, f.owner.id, { perDay: 3 });
    for (const [i, day] of ["2026-12-15", "2026-12-16", "2026-12-17"].entries()) {
      const g = await gate({ key: `k${i}`, now: at(`${day}T10:00:00`) });
      expect(g.outcome).toBe("now");
    }
    // The fourth looks at the three before it: nobody answered any.
    expect((await gate({ key: "k3", now: at("2026-12-18T10:00:00") })).outcome).toBe("now");
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).ask.check_in?.state).toBe("pending");
    // Another conversation asks nothing.
    expect(await askOnceOnOpen({ ...f.artifactDeps, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id)).toBeNull();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const asked = await askOnceOnOpen(
      { ...f.artifactDeps, pubsub: f.pubsub },
      f.owner.id,
      f.org.id,
      dm.id,
      at("2026-12-18T11:00:00"),
    );
    expect(asked).not.toBeNull();
    const [message] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, asked ?? ""));
    expect(message?.meta[GATE_ASK_META]).toEqual({ category: "check_in" });
    const acts = await f.db.select().from(schema.blockActions).where(eq(schema.blockActions.orgId, f.org.id));
    expect(acts.map((a) => a.kind).sort()).toEqual(["notice_keep", "notice_less"]);
    // Once.
    expect(
      await askOnceOnOpen(
        { ...f.artifactDeps, pubsub: f.pubsub },
        f.owner.id,
        f.org.id,
        dm.id,
        at("2026-12-18T11:05:00"),
      ),
    ).toBeNull();
    const later = await gate({ key: "k4", now: at("2026-12-19T11:30:00") });
    expect([later.outcome, later.reason]).toEqual(["digest", "lowered"]);
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).less).toEqual(["check_in"]);
  });

  test("a reply in the conversation counts as a reaction", async () => {
    await inSaoPaulo();
    await setGateSettings(f.db, f.org.id, f.owner.id, { perDay: 3 });
    for (const [i, day] of ["2026-12-15", "2026-12-16", "2026-12-17"].entries())
      await gate({ key: `k${i}`, now: at(`${day}T10:00:00`) });
    await f.db.insert(schema.messages).values({
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "valeu",
      createdAt: at("2026-12-17T10:30:00"),
    });
    await gate({ key: "k3", now: at("2026-12-18T10:00:00") });
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).ask.check_in).toBeUndefined();
  });
});

describe("the morning summary takes what the night held", () => {
  test("held at night and still true, it is in the first summary after the quiet, with no tick in between", async () => {
    await inSaoPaulo();
    const g = await gate({
      key: "lead",
      category: "sector_card",
      now: at("2026-12-17T23:30:00"),
      validUntil: at("2026-12-18T11:30:00"),
    });
    expect([g.outcome, g.held]).toEqual(["digest", true]);
    // Inside the quiet the summary waits; just after it, it says what was held.
    expect((await pendingDigest(f.db, f.org.id, f.owner.id, at("2026-12-18T07:59:00"))).lines).toEqual([]);
    const opening = await pendingDigest(f.db, f.org.id, f.owner.id, at("2026-12-18T08:00:30"));
    expect(opening.lines).toEqual(["about lead"]);
  });

  test("quiet hours that end after the first ronda: the summary at their end still has it", async () => {
    await inSaoPaulo();
    await setGateSettings(f.db, f.org.id, f.owner.id, { quietStart: "23:00", quietEnd: "09:00" });
    await gate({ key: "x", category: "ronda", now: at("2026-12-17T23:30:00"), validUntil: at("2026-12-18T23:30:00") });
    await sweepNoticeGate(f.db, at("2026-12-18T07:59:00"));
    expect((await pendingDigest(f.db, f.org.id, f.owner.id, at("2026-12-18T08:00:00"))).lines).toEqual([]);
    expect((await pendingDigest(f.db, f.org.id, f.owner.id, at("2026-12-18T09:01:00"))).lines).toEqual(["about x"]);
  });

  test("the tick goes through every person in order, a page at a time, however many are still quiet", async () => {
    await inSaoPaulo();
    const night = at("2026-12-17T23:30:00");
    // Three others whose quiet hours last nearly all day, so they are still quiet at the tick.
    const others = [];
    for (let i = 0; i < 3; i++) {
      const m = await addMember(f.db, f.org.id, "member");
      await f.db
        .update(organizationMembers)
        .set({ timezone: ZONE, noticeGate: { quietStart: 0, quietEnd: 23 * 60 + 59 } })
        .where(eq(organizationMembers.userId, m.id));
      others.push(m.id);
      await gate({ key: `o${i}`, userId: m.id, now: night, validUntil: at("2026-12-18T20:00:00") });
    }
    await gate({ key: "mine", now: night, validUntil: at("2026-12-18T20:00:00") });
    // Pages of one: the people still quiet don't keep the owner from being looked at.
    expect(await sweepNoticeGate(f.db, at("2026-12-18T08:15:00"), 1)).toEqual({ queued: 1, dropped: 0 });
    const [mine] = await rowsOf();
    expect(mine?.status).toBe("queued");
  });
});

describe("what counts as a reaction", () => {
  /** Three cards said on three days, each a block of its own. */
  async function threeCards(react: (artifactId: string, day: string) => Promise<unknown>) {
    await inSaoPaulo();
    for (const [i, day] of ["2026-12-15", "2026-12-16", "2026-12-17"].entries()) {
      const a = await createConversationArtifact(
        f.artifactDeps,
        { type: "agent", agentId: f.agent.id, channelId: f.general.id, threadId: null },
        f.org.id,
        {
          title: `Proposta ${i}`,
          content: { kind: "block", spec: parseBlockSpec({ parts: [{ type: "note", text: "x" }] }) },
        },
      );
      const g = await gate({
        key: `p${i}`,
        category: "proposal",
        wanted: "approval",
        rings: false,
        now: at(`${day}T10:00:00`),
      });
      await noticeSaid(f.db, g.id, { artifactIds: [a.id] });
      await react(a.id, day);
    }
    await gate({ key: "p3", category: "proposal", wanted: "approval", rings: false, now: at("2026-12-18T10:00:00") });
    return (await readGatePrefs(f.db, f.org.id, f.owner.id)).ask.proposal;
  }

  test("pressing a card's own button (here: Aprovar) is a reaction", async () => {
    const ask = await threeCards((artifactId, day) =>
      f.db.insert(schema.blockActions).values({
        orgId: f.org.id,
        artifactId,
        act: "approve",
        kind: "propose_action",
        payload: {},
        forUserId: f.owner.id,
        doneAt: at(`${day}T10:05:00`),
        doneByUserId: f.owner.id,
      }),
    );
    expect(ask).toBeUndefined();
  });

  test("opening what a card points to is a reaction, recorded as `opened`", async () => {
    const ask = await threeCards((artifactId) =>
      blockOpened({ ...f.artifactDeps, pubsub: f.pubsub }, f.owner.id, f.org.id, artifactId),
    );
    expect(ask).toBeUndefined();
    expect((await rowsOf()).filter((r) => r.reaction === "opened")).toHaveLength(3);
  });

  test("with no reaction at all the question is queued", async () => {
    expect((await threeCards(async () => null))?.state).toBe("pending");
  });
});

describe("the one question", () => {
  async function pendingCheckIn() {
    await inSaoPaulo();
    await setGateSettings(f.db, f.org.id, f.owner.id, { perDay: 3 });
    for (const [i, day] of ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"].entries())
      await gate({ key: `k${i}`, now: at(`${day}T10:00:00`) });
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).ask.check_in?.state).toBe("pending");
  }
  const askedIn = async (channelId: string) =>
    (await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, channelId))).filter(
      (m) => m.meta[GATE_ASK_META],
    );

  test("two opens at once (web and phone) ask it once", async () => {
    await pendingCheckIn();
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const deps = { ...f.artifactDeps, pubsub: f.pubsub };
    const both = await Promise.all([
      askOnceOnOpen(deps, f.owner.id, f.org.id, dm.id, at("2026-12-18T11:00:00")),
      askOnceOnOpen(deps, f.owner.id, f.org.id, dm.id, at("2026-12-18T11:00:00")),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await askedIn(dm.id)).toHaveLength(1);
  });

  test("the agent's conversation unopened for days: the Doug asks instead; never asked at all, it ends in the summary", async () => {
    await pendingCheckIn();
    const deps = { ...f.artifactDeps, pubsub: f.pubsub };
    const { ensureRightHand } = await import("../src/right-hand");
    const hand = (await ensureRightHand(f.db, f.org.id)) as string;
    const dougDm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, hand);
    // A day later, the Doug's conversation is not the place yet.
    expect(await askOnceOnOpen(deps, f.owner.id, f.org.id, dougDm.id, at("2026-12-19T11:00:00"))).toBeNull();
    // Past two days with the agent's conversation never opened, the Doug asks, saying whose notices they are.
    const asked = await askOnceOnOpen(deps, f.owner.id, f.org.id, dougDm.id, at("2026-12-20T11:00:00"));
    expect(asked).not.toBeNull();
    const [message] = await askedIn(dougDm.id);
    expect(message?.meta[GATE_ASK_META]).toEqual({ category: "check_in" });
  });

  test("a question nobody could ask expires and the category goes to the summary", async () => {
    await pendingCheckIn();
    const late = await gate({ key: "late", now: at("2026-12-24T10:00:00") });
    expect([late.outcome, late.reason]).toEqual(["digest", "lowered"]);
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).ask.check_in?.state).toBe("done");
  });

  test("its buttons record `kept` and `less` on the notices it asked about", async () => {
    await pendingCheckIn();
    const deps = { ...f.artifactDeps, pubsub: f.pubsub };
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await askOnceOnOpen(deps, f.owner.id, f.org.id, dm.id, at("2026-12-18T11:00:00"));
    const [message] = await askedIn(dm.id);
    const artifactId = (message?.meta.artifacts as { id: string }[] | undefined)?.[0]?.id ?? "";
    await runBlockAct(deps, f.owner.id, f.org.id, artifactId, "keep");
    const reactions = (await rowsOf()).map((r) => r.reaction);
    expect(reactions.filter((r) => r === "kept")).toHaveLength(3);
    expect(reactions).not.toContain("not_now");
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).less).toEqual([]);
  });

  test("Menos disso on the question records `less`", async () => {
    await pendingCheckIn();
    const deps = { ...f.artifactDeps, pubsub: f.pubsub };
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await askOnceOnOpen(deps, f.owner.id, f.org.id, dm.id, at("2026-12-18T11:00:00"));
    const [message] = await askedIn(dm.id);
    const artifactId = (message?.meta.artifacts as { id: string }[] | undefined)?.[0]?.id ?? "";
    await runBlockAct(deps, f.owner.id, f.org.id, artifactId, "less");
    const reactions = (await rowsOf()).map((r) => r.reaction);
    expect(reactions.filter((r) => r === "less")).toHaveLength(3);
    expect(reactions).not.toContain("not_now");
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).less).toEqual(["check_in"]);
  });
});

describe("Menos disso can be undone", () => {
  test("the settings list what goes to the summary and bring a category back", async () => {
    await inSaoPaulo();
    await lowerCategory(f.db, f.owner.id, f.org.id, "sector_card", at("2026-12-17T09:00:00"));
    expect((await noticePrefsView(f.db, f.org.id, f.owner.id)).less).toEqual(["sector_card"]);
    await setNoticeGate(f.db, f.org.id, f.owner.id, { restore: "sector_card" });
    expect((await readGatePrefs(f.db, f.org.id, f.owner.id)).less).toEqual([]);
    expect((await noticePrefsView(f.db, f.org.id, f.owner.id)).less).toEqual([]);
    expect((await gate({ key: "c", category: "sector_card", now: at("2026-12-18T10:00:00") })).outcome).toBe("now");
  });
});

describe("unasked pushes go through the gatekeeper", () => {
  test("an agent's proposal waiting on an admin is one of the day's interruptions, recorded", async () => {
    f = await setup();
    const admin = await addMember(f.db, f.org.id, "admin");
    await f.db
      .update(organizationMembers)
      .set({ timezone: "UTC", noticeGate: { quietStart: 0, quietEnd: 0 } })
      .where(eq(organizationMembers.userId, admin.id));
    await registerPushDevice(f.db, admin.id, { token: "e0f1".repeat(16), platform: "ios", locale: "pt-BR" });
    const proposal = () =>
      notify(
        { db: f.db, pubsub: f.pubsub },
        {
          orgId: f.org.id,
          userIds: [admin.id],
          kind: "proposal_waiting",
          groupKey: `proposals:${crypto.randomUUID()}`,
          waiting: true,
          actor: { type: "agent", id: f.agent.id },
          source: { proposalId: crypto.randomUUID() },
        },
      );
    const push = createFakePushSender();
    const [first] = await proposal();
    await deliverPush({ db: f.db, push }, first?.id ?? "");
    expect(push.sent).toHaveLength(1);
    // Retried, it is the same notice: sent again, never counted twice.
    await deliverPush({ db: f.db, push }, first?.id ?? "");
    const [second] = await proposal();
    const held = await deliverPush({ db: f.db, push }, second?.id ?? "");
    expect(held.gated).toBe(true);
    expect(push.sent).toHaveLength(2);
    const rows = await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, admin.id));
    expect(rows.map((r) => [r.category, r.outcome])).toEqual([
      ["proposal", "now"],
      ["proposal", "digest"],
    ]);
  });
});

test("a message the gatekeeper kept for the summary notifies nobody", () => {
  expect(quietForPeople({ [HELD_FOR_SUMMARY]: true })).toBe(true);
  expect(quietForPeople({ routine: { id: "r" } })).toBe(false);
});

describe("an unasked push and the person", () => {
  /** An admin in UTC with a phone; quiet hours off unless a test sets them. */
  async function admin() {
    f = await setup();
    const person = await addMember(f.db, f.org.id, "admin");
    await f.db
      .update(organizationMembers)
      .set({ timezone: "UTC", noticeGate: { quietStart: 0, quietEnd: 0 } })
      .where(eq(organizationMembers.userId, person.id));
    await registerPushDevice(f.db, person.id, { token: "e0f1".repeat(16), platform: "ios", locale: "pt-BR" });
    return person;
  }
  const day = (n: number, hh = 12) => new Date(Date.UTC(2026, 11, 10 + n, hh, 0, 0));
  const deps = (now: Date) => ({ db: f.db, pubsub: f.pubsub, now: () => now });
  const proposal = (userId: string, now: Date) =>
    notify(deps(now), {
      orgId: f.org.id,
      userIds: [userId],
      kind: "proposal_waiting",
      groupKey: `proposals:${crypto.randomUUID()}`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source: { proposalId: crypto.randomUUID() },
    });
  const alerts = (userId: string) => {
    const seen: { type: string; alert?: boolean }[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => seen.push(e as { type: string; alert?: boolean }));
    return () => seen.filter((e) => e.type === "notification.upserted").map((e) => e.alert);
  };

  test("'Volto a avisar' on one kept for the summary rings when it wakes, outside the day's limit, every time", async () => {
    const person = await admin();
    const push = createFakePushSender();
    const [first] = await proposal(person.id, day(0, 9));
    await deliverPush({ db: f.db, push, now: () => day(0, 9) }, first?.id ?? "");
    const [second] = await proposal(person.id, day(0, 10));
    expect((await deliverPush({ db: f.db, push, now: () => day(0, 10) }, second?.id ?? "")).gated).toBe(true);
    expect(push.sent).toHaveLength(1);
    // The person asks for it again tomorrow at 09:00: a notice they asked for, never yesterday's verdict.
    await snoozeNotification(deps(day(0, 11)), person.id, f.org.id, second?.id ?? "", day(1, 9));
    expect(await wakeSnoozedNotifications(deps(day(1, 9)))).toBe(1);
    await wakePushes(push, day(1, 9));
    expect(push.sent).toHaveLength(2);
    // It took none of the day's interruptions and went to no summary: a new proposal still rings today.
    const [third] = await proposal(person.id, day(1, 10));
    await deliverPush({ db: f.db, push, now: () => day(1, 10) }, third?.id ?? "");
    expect(push.sent).toHaveLength(3);
    const woke = await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, person.id));
    expect(woke.filter((r) => r.itemKey.includes(":woke:"))).toEqual([]);
    // A week later, snoozed and woken again: it rings again.
    await snoozeNotification(deps(day(7, 8)), person.id, f.org.id, second?.id ?? "", day(7, 9));
    await wakeSnoozedNotifications(deps(day(7, 9)));
    await wakePushes(push, day(7, 9));
    expect(push.sent).toHaveLength(4);
  });

  test("one the quiet hours held, snoozed to the afternoon, rings then even past the day's limit", async () => {
    const person = await admin();
    const push = createFakePushSender();
    await f.db
      .update(organizationMembers)
      .set({ noticeGate: { quietStart: 22 * 60, quietEnd: 8 * 60 } })
      .where(eq(organizationMembers.userId, person.id));
    const [n] = await proposal(person.id, day(0, 23));
    expect((await deliverPush({ db: f.db, push, now: () => day(0, 23) }, n?.id ?? "")).quiet).toBe(true);
    await snoozeNotification(deps(day(0, 23)), person.id, f.org.id, n?.id ?? "", day(1, 15));
    const [other] = await proposal(person.id, day(1, 9));
    await deliverPush({ db: f.db, push, now: () => day(1, 9) }, other?.id ?? "");
    expect(push.sent).toHaveLength(1);
    const seen = alerts(person.id);
    expect(await wakeSnoozedNotifications(deps(day(1, 15)))).toBe(1);
    await wakePushes(push, day(1, 15));
    expect(push.sent).toHaveLength(2);
    // Its banner and sound too.
    expect(seen()).toEqual([true]);
  });

  test("reading, finishing, snoozing or deciding what it said is a reaction: nothing is asked, nothing lowered", async () => {
    const person = await admin();
    const push = createFakePushSender();
    for (const d of [0, 1, 2]) {
      const [n] = await proposal(person.id, day(d, 9));
      await deliverPush({ db: f.db, push, now: () => day(d, 9) }, n?.id ?? "");
      await markNotificationDone(deps(day(d, 10)), person.id, f.org.id, n?.id ?? "", true);
    }
    const [fourth] = await proposal(person.id, day(3, 9));
    await deliverPush({ db: f.db, push, now: () => day(3, 9) }, fourth?.id ?? "");
    const prefs = await readGatePrefs(f.db, f.org.id, person.id);
    expect(prefs.ask.proposal).toBeUndefined();
    const [late] = await proposal(person.id, day(9, 9));
    expect((await deliverPush({ db: f.db, push, now: () => day(9, 9) }, late?.id ?? "")).gated).toBeUndefined();
    expect((await readGatePrefs(f.db, f.org.id, person.id)).less).toEqual([]);
    const rows = await f.db
      .select()
      .from(unaskedNotices)
      .where(eq(unaskedNotices.userId, person.id))
      .orderBy(unaskedNotices.createdAt);
    expect(rows.slice(0, 3).map((r) => r.reaction)).toEqual(["acted", "acted", "acted"]);
    // The other ways of dealing with it.
    await markNotificationRead(deps(day(9, 10)), person.id, f.org.id, late?.id ?? "", true);
    const [opened] = await f.db
      .select()
      .from(unaskedNotices)
      .where(sql`${unaskedNotices.refs} ->> 'notificationId' = ${late?.id ?? ""}`);
    expect(opened?.reaction).toBe("opened");
    const [snoozed] = await proposal(person.id, day(10, 9));
    await deliverPush({ db: f.db, push, now: () => day(10, 9) }, snoozed?.id ?? "");
    await snoozeNotification(deps(day(10, 10)), person.id, f.org.id, snoozed?.id ?? "", day(10, 15));
    const [decided] = await proposal(person.id, day(11, 9));
    await deliverPush({ db: f.db, push, now: () => day(11, 9) }, decided?.id ?? "");
    const [row] = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, decided?.id ?? ""));
    await decidedByPerson(deps(day(11, 10)), f.org.id, person.id, { groupKey: row?.groupKey ?? "" });
    const reactions = await f.db
      .select({ id: sql<string>`${unaskedNotices.refs} ->> 'notificationId'`, reaction: unaskedNotices.reaction })
      .from(unaskedNotices)
      .where(eq(unaskedNotices.userId, person.id));
    const of = (id: string | undefined) => reactions.find((r) => r.id === id)?.reaction;
    expect([of(snoozed?.id), of(decided?.id)]).toEqual(["acted", "acted"]);
  });

  test("the banner and the sound follow the push's verdict: held at night, kept past the day's limit", async () => {
    const person = await admin();
    const seen = alerts(person.id);
    // The first of the day rings everywhere; the second is past the day's one interruption: in the inbox, silent.
    await proposal(person.id, day(0, 9));
    await proposal(person.id, day(0, 10));
    expect(seen()).toEqual([true, false]);
    // One decision per version: the push finds it, never asks again.
    const rows = await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, person.id));
    expect(rows.map((r) => r.outcome).sort()).toEqual(["digest", "now"]);
    const push = createFakePushSender();
    const notes = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, person.id));
    for (const n of notes) await deliverPush({ db: f.db, push, now: () => day(0, 10) }, n.id);
    expect(push.sent).toHaveLength(1);
    expect(await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, person.id))).toHaveLength(2);
    // At night the quiet hours hold both the banner and the push, of any kind.
    await f.db
      .update(organizationMembers)
      .set({ noticeGate: { quietStart: 22 * 60, quietEnd: 8 * 60 } })
      .where(eq(organizationMembers.userId, person.id));
    const [night] = await proposal(person.id, day(1, 23));
    expect(seen().at(-1)).toBe(false);
    expect((await deliverPush({ db: f.db, push, now: () => day(1, 23) }, night?.id ?? "")).quiet).toBe(true);
    // Even if its push only runs once the quiet is over, that version stays held.
    expect((await deliverPush({ db: f.db, push, now: () => day(2, 9) }, night?.id ?? "")).quiet).toBe(true);
    expect(push.sent).toHaveLength(1);
  });

  test("a check-in kept for the summary waits for the next one, unless the person answers it first", async () => {
    f = await setup({ reply: () => ({ chunks: ["Achei o orçamento. Posso mandar para o cliente?"] }) });
    await f.db
      .update(organizationMembers)
      .set({ timezone: "UTC", noticeGate: {} })
      .where(eq(organizationMembers.userId, f.owner.id));
    await registerPushDevice(f.db, f.owner.id, { token: "c4ec".repeat(16), platform: "ios", locale: "pt-BR" });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev prepara o orçamento",
    });
    await drainOutbox(f.db, f.handlers);
    await f.db
      .update(schema.agentRuns)
      .set({ finishedAt: day(0, 20) })
      .where(eq(schema.agentRuns.orgId, f.org.id));
    await f.db
      .update(schema.messages)
      .set({ createdAt: day(0, 19) })
      .where(eq(schema.messages.orgId, f.org.id));
    // 09:00: a sector card took the day's one interruption; the check-in goes to the summary.
    const card = await gate({ key: "lead", category: "sector_card", now: day(1, 9) });
    expect(card.outcome).toBe("now");
    expect(await sweepInstinctCheckIns({ db: f.db, pubsub: f.pubsub }, day(1, 9))).toBe(0);
    const [kept] = await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.category, "check_in"));
    expect([kept?.outcome, kept?.validUntil]).toEqual(["digest", null]);
    // The next morning's summary, after the quiet hours, says it.
    await sweepNoticeGate(f.db, day(2, 8));
    const digest = await pendingDigest(f.db, f.org.id, f.owner.id, day(2, 8));
    expect(digest.lines).toContain("Achei o orçamento. Posso mandar para o cliente?");
    // Once someone else spoke in #general, a word of theirs there about something else is no answer: it is still there.
    const colleague = await addMember(f.db, f.org.id, "member");
    await f.db
      .insert(schema.channelMembers)
      .values({ orgId: f.org.id, channelId: f.general.id, userId: colleague.id })
      .onConflictDoNothing();
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, colleague.id, f.org.id, f.general.id, {
      body: "alguém quer café?",
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "bom dia, pessoal! alguém viu o carregador?",
    });
    expect((await pendingDigest(f.db, f.org.id, f.owner.id, new Date())).lines).toContain(
      "Achei o orçamento. Posso mandar para o cliente?",
    );
    // Answered in the question's thread before the summary: no longer true, dropped.
    expect(kept?.refs.threadId).toBeTruthy();
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "pode",
      threadId: kept?.refs.threadId ?? null,
    });
    const after = await pendingDigest(f.db, f.org.id, f.owner.id, new Date());
    expect(after.lines).not.toContain("Achei o orçamento. Posso mandar para o cliente?");
    const [dropped] = await f.db
      .select()
      .from(unaskedNotices)
      .where(eq(unaskedNotices.id, kept?.id ?? ""));
    expect(dropped?.status).toBe("dropped");
  });
});

describe("each verdict is about what could reach the person, once", () => {
  /** A member in UTC, quiet from 22:00 to 08:00 where a test asks for it, with a phone unless told otherwise. */
  async function member(opts: { quiet?: boolean; phone?: boolean } = {}) {
    f = await setup();
    const person = await addMember(f.db, f.org.id, "admin");
    await f.db
      .update(organizationMembers)
      .set({
        timezone: "UTC",
        noticeGate: opts.quiet ? { quietStart: 22 * 60, quietEnd: 8 * 60 } : { quietStart: 0, quietEnd: 0 },
      })
      .where(eq(organizationMembers.userId, person.id));
    if (opts.phone !== false)
      await registerPushDevice(f.db, person.id, { token: "d00d".repeat(16), platform: "ios", locale: "pt-BR" });
    return person;
  }
  const day = (n: number, hh = 12, mm = 0) => new Date(Date.UTC(2026, 11, 10 + n, hh, mm, 0));
  const deps = (now: Date) => ({ db: f.db, pubsub: f.pubsub, now: () => now });
  const alerts = (userId: string) => {
    const seen: { type: string; alert?: boolean }[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => seen.push(e as { type: string; alert?: boolean }));
    return () => seen.filter((e) => e.type === "notification.upserted").map((e) => e.alert);
  };
  /** Every `push.send` job waiting, run as the worker runs it (`jobs.ts`), then gone. */
  async function runPushes(push: ReturnType<typeof createFakePushSender>, now: Date) {
    const jobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.kind, "push.send"), eq(schema.outbox.status, "pending")));
    for (const job of jobs) {
      const n = (k: string) => (typeof job.payload[k] === "number" ? (job.payload[k] as number) : null);
      await deliverPush({ db: f.db, push, now: () => now }, String(job.payload.notificationId), {
        held: job.payload.held === true,
        wake: n("wake"),
        remind: n("remind"),
        count: n("count"),
      });
      await f.db.delete(schema.outbox).where(eq(schema.outbox.id, job.id));
    }
  }
  const proposal = (userId: string, now: Date) =>
    notify(deps(now), {
      orgId: f.org.id,
      userIds: [userId],
      kind: "proposal_waiting",
      groupKey: `proposals:${crypto.randomUUID()}`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source: { proposalId: crypto.randomUUID() },
    });
  const noticesOf = (userId: string) =>
    f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, userId)).orderBy(unaskedNotices.createdAt);

  afterEach(() => setNoticePresence(null));

  test("a reminder is a moment of its own: the browser's 'still needs you' rings after a night that held it", async () => {
    const person = await member({ quiet: true });
    const push = createFakePushSender();
    const handoffId = crypto.randomUUID();
    await notify(deps(day(0, 7, 30)), {
      orgId: f.org.id,
      userIds: [person.id],
      kind: "browser_handoff",
      groupKey: `browser_handoff:${handoffId}`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source: { channelId: f.general.id },
      latest: { text: "Preciso de você no navegador" },
    });
    // 07:30, inside the quiet: held, never sent later.
    await runPushes(push, day(0, 7, 30));
    expect(push.sent).toEqual([]);
    // 09:00, the quiet over: the reminder rings, banner, sound and push alike.
    const seen = alerts(person.id);
    await remindBrowserHandoffNotifications(deps(day(0, 9)), f.org.id, handoffId);
    await runPushes(push, day(0, 9));
    expect(seen()).toEqual([true]);
    expect(push.sent).toHaveLength(1);
    // Days later, in the afternoon, it is still not the night's: its banner rings. One inside a later night is that
    // night's to hold.
    await remindBrowserHandoffNotifications(deps(day(3, 15)), f.org.id, handoffId);
    await remindBrowserHandoffNotifications(deps(day(3, 23)), f.org.id, handoffId);
    expect(seen()).toEqual([true, true, false]);
  });

  test("the day's 'Esperando você' reminder rings for an approval, a question or a secret born at night", async () => {
    for (const kind of ["approval", "agent_question", "secret_request"] as const) {
      const person = await member({ quiet: true });
      const push = createFakePushSender();
      const groupKey = `${kind}:${crypto.randomUUID()}`;
      await notify(deps(day(0, 23)), {
        orgId: f.org.id,
        userIds: [person.id],
        kind,
        groupKey,
        waiting: true,
        actor: { type: "agent", id: f.agent.id },
        source: { channelId: f.general.id },
        latest: { text: "Qual CNPJ uso na nota?" },
      });
      await runPushes(push, day(0, 23));
      expect(push.sent).toEqual([]);
      const seen = alerts(person.id);
      // The next afternoon, as team-watch reminds what still waits (`remindUnread`).
      await remindNotifications(deps(day(1, 15)), f.org.id, groupKey, { reminder: true }, "team_watch:d1", [person.id]);
      await runPushes(push, day(1, 15));
      expect([kind, seen()]).toEqual([kind, [true]]);
      expect([kind, push.sent.length]).toEqual([kind, 1]);
      await f.close();
    }
    f = await setup();
  });

  test("a notice made naming several at once is one verdict: its banner and its push agree, nothing in the summary", async () => {
    const person = await member();
    const seen = alerts(person.id);
    const push = createFakePushSender();
    const source = { channelId: f.general.id };
    const latest = { text: "2 agentes parados" };
    // As team-watch makes it now: the row with everyone it names, in one event.
    const [made] = await notify(deps(day(0, 10)), {
      orgId: f.org.id,
      userIds: [person.id],
      kind: "team_watch",
      groupKey: `team_watch:stuck:${crypto.randomUUID()}:1`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source,
      latest,
      count: 2,
    });
    expect(made?.count).toBe(2);
    await runPushes(push, day(0, 10));
    expect(seen()).toEqual([true]);
    expect(push.sent).toHaveLength(1);
    expect((await noticesOf(person.id)).map((r) => [r.outcome, r.status])).toEqual([["now", "delivered"]]);
    expect((await pendingDigest(f.db, f.org.id, person.id, day(1, 8))).lines).toEqual([]);
  });

  test("a row counted again right after its event: the push keeps the version its banner was decided for", async () => {
    const person = await member();
    const seen = alerts(person.id);
    const push = createFakePushSender();
    const source = { channelId: f.general.id };
    const latest = { text: "2 agentes parados" };
    const [made] = await notify(deps(day(0, 10)), {
      orgId: f.org.id,
      userIds: [person.id],
      kind: "team_watch",
      groupKey: `team_watch:stuck:${crypto.randomUUID()}:1`,
      waiting: true,
      actor: { type: "agent", id: f.agent.id },
      source,
      latest,
    });
    await rewriteNotification(deps(day(0, 10)), made?.id ?? "", { count: 2, source, latest });
    await runPushes(push, day(0, 10));
    expect(seen()[0]).toBe(true);
    expect(push.sent).toHaveLength(1);
    expect((await noticesOf(person.id)).map((r) => r.outcome)).toEqual(["now"]);
  });

  test("nothing that could reach the person, nothing spent: no device and the app closed", async () => {
    const person = await member({ phone: false });
    await proposal(person.id, day(0, 9));
    expect((await noticesOf(person.id)).map((r) => [r.category, r.outcome, r.status])).toEqual([
      ["proposal", "now", "unreached"],
    ]);
    // The day's interruption is still there for the agent's check-in.
    const checkIn = await gateNotice(f.db, {
      orgId: f.org.id,
      userId: person.id,
      source: "instinct_check_in",
      category: "check_in",
      key: "run-1",
      wanted: "now",
      summary: "Posso mandar o orçamento?",
      agentId: f.agent.id,
      channelId: f.general.id,
      now: day(0, 11),
    });
    expect([checkIn.outcome, checkIn.reason]).toEqual(["now", "ok"]);
    // Nor is what reached nobody one of three ignored: no question about proposals.
    for (const d of [1, 2, 3]) await proposal(person.id, day(d, 9));
    expect((await readGatePrefs(f.db, f.org.id, person.id)).ask.proposal).toBeUndefined();
  });

  test("the app open is a way in: its banner spends the day's interruption, with no device", async () => {
    const person = await member({ phone: false });
    const presence = createMemoryPresence();
    await presence.connect(f.org.id, person.id, "tab-1");
    setNoticePresence(presence);
    await proposal(person.id, day(0, 9));
    expect((await noticesOf(person.id)).map((r) => [r.status, r.refs.reach])).toEqual([["delivered", "app"]]);
    const checkIn = await gateNotice(f.db, {
      orgId: f.org.id,
      userId: person.id,
      source: "instinct_check_in",
      category: "check_in",
      key: "run-1",
      wanted: "now",
      summary: "Posso mandar o orçamento?",
      now: day(0, 11),
    });
    expect([checkIn.outcome, checkIn.reason]).toEqual(["digest", "limit"]);
  });

  test("clearing the inbox at once ('Marcar tudo como lido') is no reaction: the question comes", async () => {
    const person = await member();
    const push = createFakePushSender();
    for (const d of [0, 1, 2]) {
      await proposal(person.id, day(d, 9));
      await runPushes(push, day(d, 9));
    }
    expect(push.sent).toHaveLength(3);
    await markAllNotificationsRead(deps(day(2, 20)), person.id, f.org.id);
    expect((await noticesOf(person.id)).map((r) => r.reaction)).toEqual([null, null, null]);
    await proposal(person.id, day(3, 9));
    expect((await readGatePrefs(f.db, f.org.id, person.id)).ask.proposal?.state).toBe("pending");
  });

  test("resetting the workspace forgets what the gatekeeper learned there, and keeps the person's hours", async () => {
    const { requestReset, resetWorkspace } = await import("../src/workspace-reset");
    const person = await member({ quiet: true });
    for (const d of [0, 1, 2, 3])
      await gateNotice(f.db, {
        orgId: f.org.id,
        userId: person.id,
        source: "instinct_check_in",
        category: "check_in",
        key: `run-${d}`,
        wanted: "now",
        summary: `pergunta ${d}`,
        agentId: f.agent.id,
        now: day(d, 10),
      });
    await lowerCategory(f.db, person.id, f.org.id, "sector_card");
    const before = await readGatePrefs(f.db, f.org.id, person.id);
    expect([before.ask.check_in?.state, before.less]).toEqual(["pending", ["sector_card"]]);
    await requestReset(f.db, f.owner.id, f.org.id);
    expect(
      await resetWorkspace(
        { db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps, blobs: f.artifactDeps.blobs },
        f.org.id,
      ),
    ).toBe(true);
    const after = await readGatePrefs(f.db, f.org.id, person.id);
    expect([after.ask, after.less, after.quietStart, after.quietEnd]).toEqual([{}, [], 22 * 60, 8 * 60]);
    // Days later, nothing of the old workspace lowers its check-ins.
    await gateNotice(f.db, {
      orgId: f.org.id,
      userId: person.id,
      source: "instinct_check_in",
      category: "check_in",
      key: "fresh-run",
      wanted: "now",
      summary: "primeira pergunta depois de zerar",
      now: day(9, 10),
    });
    expect((await readGatePrefs(f.db, f.org.id, person.id)).less).toEqual([]);
  });

  test("a check-in kept for the summary leaves it only when answered: its thread, the agent's DM, or a mention", async () => {
    const person = await member();
    // The day's interruption is gone: every check-in after it waits for the summary.
    await gateNotice(f.db, {
      orgId: f.org.id,
      userId: person.id,
      source: "sector_cards",
      category: "sector_card",
      key: "lead",
      wanted: "now",
      now: day(0, 9),
    });
    const keep = async (key: string, hh: number) => {
      const kept = await gateNotice(f.db, {
        orgId: f.org.id,
        userId: person.id,
        source: "instinct_check_in",
        category: "check_in",
        key,
        wanted: "now",
        summary: `pergunta ${key}`,
        digestValidUntil: null,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadId: crypto.randomUUID(),
        now: day(0, hh),
      });
      expect(kept.outcome).toBe("digest");
      const [row] = await f.db.select().from(unaskedNotices).where(eq(unaskedNotices.id, kept.id));
      return row;
    };
    const say = (
      hh: number,
      channelId: string,
      body: string,
      extra: { threadId?: string; mentionedAgentIds?: string[] } = {},
    ) =>
      f.db.insert(schema.messages).values({
        orgId: f.org.id,
        channelId,
        authorType: "person",
        authorUserId: person.id,
        body,
        createdAt: day(0, hh),
        ...extra,
      });
    const waiting = async () => (await pendingDigest(f.db, f.org.id, person.id, day(0, 23))).lines.sort();
    const thread = await keep("thread", 10);
    // In #general, about something else entirely: no answer.
    await say(11, f.general.id, "bom dia, pessoal! alguém viu o carregador?");
    expect(await waiting()).toEqual(["pergunta thread"]);
    // In the question's thread: answered.
    await say(12, f.general.id, "pode mandar", { threadId: thread?.refs.threadId });
    expect(await waiting()).toEqual([]);
    // Mentioning the agent where it asked: answered.
    await keep("mention", 13);
    await say(14, f.general.id, "@dev pode mandar", { mentionedAgentIds: [f.agent.id] });
    expect(await waiting()).toEqual([]);
    // In the conversation with the agent: answered.
    await keep("dm", 15);
    await say(16, f.general.id, "almoço às 13h?");
    expect(await waiting()).toEqual(["pergunta dm"]);
    const room = await openPersonAgentDm(f.db, f.org.id, person.id, f.agent.id);
    await say(17, room.id, "sobre aquilo: pode sim");
    expect(await waiting()).toEqual([]);
  });
});

describe("what counts as said: a message in the conversation, a banner shown, a push a device took", () => {
  afterEach(() => setNoticePresence(null));

  /** A member in UTC with no quiet hours (the worker's push job reads the real clock), `perDay` interruptions a day. */
  async function person(opts: { phone?: boolean; perDay?: 1 | 2 | 3 } = {}) {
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
  const alerts = (userId: string) => {
    const seen: { type: string; alert?: boolean }[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => seen.push(e as { type: string; alert?: boolean }));
    return () => seen.filter((e) => e.type === "notification.upserted").map((e) => e.alert);
  };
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
  const proposal = (userId: string, at = new Date()) =>
    notify(
      { db: f.db, pubsub: f.pubsub, now: () => at },
      {
        orgId: f.org.id,
        userIds: [userId],
        kind: "proposal_waiting",
        groupKey: WAITING_GROUP,
        waiting: true,
        actor: { type: "agent", id: f.agent.id },
        source: { proposalId: crypto.randomUUID() },
      },
    );
  const noticesOf = (userId: string) =>
    f.db.select().from(unaskedNotices).where(eq(unaskedNotices.userId, userId)).orderBy(unaskedNotices.createdAt);

  test("a proposal merged into the open row pushes nothing: with the app closed it reaches nobody, spends nothing", async () => {
    const p = await person({ perDay: 2 });
    const push = createFakePushSender();
    const handlers = createJobHandlers({ ...f.jobDeps, push });
    await proposal(p.id);
    await drainOutbox(f.db, handlers);
    expect(push.sent).toHaveLength(1);
    // The second merges into the same open row: no push goes out for it, and no app is open to show its banner.
    await proposal(p.id);
    await drainOutbox(f.db, handlers);
    expect(push.sent).toHaveLength(1);
    expect((await noticesOf(p.id)).map((r) => [r.outcome, r.status, r.refs.reach ?? null])).toEqual([
      ["now", "delivered", "device"],
      ["now", "unreached", null],
    ]);
    // One thing rang: the agent's check-in after it still has the day's second interruption.
    const gate = await checkIn(p.id, crypto.randomUUID());
    expect([gate.outcome, gate.reason]).toEqual(["now", "ok"]);
  });

  test("merged proposals that never rang are not three ignored: no question about proposals", async () => {
    const p = await person({ perDay: 3 });
    const push = createFakePushSender();
    const handlers = createJobHandlers({ ...f.jobDeps, push });
    const today = new Date();
    const tomorrow = new Date(today.getTime() + 24 * 3600_000);
    for (const at of [today, today, today, tomorrow]) {
      await proposal(p.id, at);
      await drainOutbox(f.db, handlers);
    }
    expect(push.sent).toHaveLength(1);
    expect((await readGatePrefs(f.db, f.org.id, p.id)).ask.proposal).toBeUndefined();
  });

  test("with no device and the app closed, what is said in the conversation still counts: one now, the rest summed up", async () => {
    const p = await person({ phone: false });
    const outcomes: string[] = [];
    for (const category of ["check_in", "check_in", "sector_card", "learned_offer"] as const) {
      const gate = await gateNotice(f.db, {
        orgId: f.org.id,
        userId: p.id,
        source: "test",
        category,
        key: crypto.randomUUID(),
        wanted: "now",
        summary: `algo ${outcomes.length}`,
        agentId: f.agent.id,
        channelId: f.general.id,
      });
      outcomes.push(gate.outcome);
    }
    expect(outcomes).toEqual(["now", "digest", "digest", "digest"]);
    // Recorded as what it was: a message in the conversation, not a device.
    const said = (await noticesOf(p.id)).filter((r) => r.outcome === "now");
    expect(said.map((r) => [r.status, r.refs.reach])).toEqual([["delivered", "chat"]]);
    expect((await pendingDigest(f.db, f.org.id, p.id)).lines.sort()).toEqual(["algo 1", "algo 2", "algo 3"]);
  });

  test("the app open on another replica: the socket that shows the banner counts it, and the limit holds", async () => {
    const p = await person({ phone: false });
    const replicaA = createMemoryPresence();
    const replicaB = createMemoryPresence();
    await replicaA.connect(f.org.id, p.id, "ws-1"); // the person's socket is on A
    setNoticePresence(replicaB); // the job that notifies runs on B, whose presence doesn't see it
    // Replica A's socket, as `realtime/ws.ts` serves it: a banner it shows tells the gatekeeper.
    const told: Promise<void>[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, p.id), (e) => {
      const event = e as { type: string; alert?: boolean; noticeId?: string };
      if (event.type === "notification.upserted" && event.alert === true && event.noticeId)
        told.push(noticeBannerShown(f.db, f.org.id, p.id, event.noticeId));
    });
    const seen = alerts(p.id);
    for (let i = 0; i < 3; i++) {
      await notify(
        { db: f.db, pubsub: f.pubsub },
        {
          orgId: f.org.id,
          userIds: [p.id],
          kind: "team_watch",
          groupKey: `team_watch:stuck:${crypto.randomUUID()}`,
          waiting: true,
          actor: { type: "agent", id: f.agent.id },
          source: { channelId: f.general.id },
          latest: { text: `Um agente parado ${i}` },
        },
      );
      await Promise.all(told);
    }
    expect(seen()).toEqual([true, false, false]);
    expect((await noticesOf(p.id)).map((r) => [r.status, r.refs.reach ?? null])).toEqual([
      ["delivered", "app"],
      ["queued", null],
      ["queued", null],
    ]);
  });

  test("a check-in asked at the top of a channel: the person's next word at the top, nobody in between, answers it", async () => {
    const p = await person();
    await f.db
      .insert(schema.channelMembers)
      .values({ orgId: f.org.id, channelId: f.general.id, userId: p.id })
      .onConflictDoNothing();
    const night = new Date(Date.UTC(2026, 11, 16, 23, 0));
    const morning = new Date(Date.UTC(2026, 11, 18, 9, 0));
    await f.db
      .update(organizationMembers)
      .set({ noticeGate: { quietStart: 22 * 60, quietEnd: 8 * 60 } })
      .where(and(eq(organizationMembers.orgId, f.org.id), eq(organizationMembers.userId, p.id)));
    const ask = async (body: string, withQuestionId: boolean) => {
      const question = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: null,
        author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
        body,
      });
      const kept = await gateNotice(f.db, {
        orgId: f.org.id,
        userId: p.id,
        source: "instinct_check_in",
        category: "check_in",
        key: crypto.randomUUID(),
        wanted: "now",
        summary: body,
        digestValidUntil: null,
        agentId: f.agent.id,
        channelId: f.general.id,
        // As the check-in sweep says it: the question's own replies, and the question (older rows: the thread alone).
        threadId: question.id,
        ...(withQuestionId ? { questionId: question.id } : {}),
        now: night,
      });
      expect(kept.outcome).toBe("digest");
    };
    const say = (userId: string, body: string) =>
      postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, f.org.id, f.general.id, { body });
    const waiting = async () => (await pendingDigest(f.db, f.org.id, p.id, morning)).lines;
    await ask("Posso subir a campanha amanhã?", true);
    // Answered where the conversation is, at the top of the channel, as people do in a channel.
    await say(p.id, "Pode sim, sobe amanhã cedo.");
    expect(await waiting()).toEqual([]);
    await ask("Mando o relatório para o cliente?", false);
    await say(p.id, "Manda.");
    expect(await waiting()).toEqual([]);
    // Someone else spoke first: the person's word after that is not taken as the answer.
    await ask("Reagendo a reunião de sexta?", true);
    await say(f.owner.id, "Bom dia, gente!");
    await say(p.id, "Bom dia!");
    expect(await waiting()).toEqual(["Reagendo a reunião de sexta?"]);
  });

  test("a group conversation with the agent is no one-to-one: a word there about something else is no answer", async () => {
    const p = await person();
    const [group] = await f.db
      .insert(schema.channels)
      .values({
        orgId: f.org.id,
        name: `dm-group-${crypto.randomUUID().slice(0, 8)}`,
        visibility: "private",
        kind: "dm",
      })
      .returning();
    await f.db.insert(schema.channelMembers).values([
      { orgId: f.org.id, channelId: group?.id ?? "", userId: p.id },
      { orgId: f.org.id, channelId: group?.id ?? "", userId: f.owner.id },
      { orgId: f.org.id, channelId: group?.id ?? "", agentId: f.agent.id },
    ]);
    const now = new Date();
    // The day's interruption went to something else: the check-in waits for the summary.
    await checkIn(p.id, "first", now);
    await gateNotice(f.db, {
      orgId: f.org.id,
      userId: p.id,
      source: "instinct_check_in",
      category: "check_in",
      key: "kept",
      wanted: "now",
      summary: "Fecho o pedido?",
      digestValidUntil: null,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadId: crypto.randomUUID(),
      now,
    });
    const later = new Date(now.getTime() + 60_000);
    const say = (channelId: string, body: string) =>
      f.db
        .insert(schema.messages)
        .values({ orgId: f.org.id, channelId, authorType: "person", authorUserId: p.id, body, createdAt: later });
    await say(group?.id ?? "", "alguém viu a planilha?");
    expect((await pendingDigest(f.db, f.org.id, p.id, later)).lines).toEqual(["Fecho o pedido?"]);
    const room = await openPersonAgentDm(f.db, f.org.id, p.id, f.agent.id);
    await say(room.id, "pode fechar");
    expect((await pendingDigest(f.db, f.org.id, p.id, later)).lines).toEqual([]);
  });

  test("a sector card in the conversation counts as said, phone or not: it spends the day's interruption", async () => {
    f = await setup();
    const NOW = new Date("2026-11-19T11:00:00Z");
    await f.db
      .update(organizationMembers)
      .set({ timezone: "UTC", noticeGate: { quietStart: 0, quietEnd: 0 } })
      .where(and(eq(organizationMembers.orgId, f.org.id), eq(organizationMembers.userId, f.owner.id)));
    const hand = (await ensureRightHand(f.db, f.org.id)) as string;
    const account = await createWhatsAppAccount(
      {
        db: f.db,
        gateway: createFakeWhatsAppGateway(),
        keyWrappers: [f.keyWrapper],
        pubsub: f.pubsub,
        hookBase: "http://agentes:3000",
      },
      f.owner.id,
      f.org.id,
      { label: "Comercial" },
    );
    await f.db.insert(schema.whatsappChats).values({
      orgId: f.org.id,
      accountId: account.id,
      jid: "5511988887777@s.whatsapp.net",
      name: "Cliente",
      lastAt: new Date(NOW.getTime() - 10 * 60_000),
      lastText: "Quanto custa?",
      unread: 4,
    });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: hand });
    const deps = { ...f.artifactDeps, pubsub: f.pubsub, now: () => NOW, calendar: null };
    const said = await deliverSectorCards(deps, {
      orgId: f.org.id,
      agentId: hand,
      personId: f.owner.id,
      channelId: dm.id,
      opening: false,
      since: new Date(NOW.getTime() - 3_600_000),
    });
    expect(said).toEqual(["whatsapp"]);
    const push = createFakePushSender();
    await drainOutbox(f.db, createJobHandlers({ ...f.jobDeps, push }));
    const [card] = await f.db
      .select()
      .from(unaskedNotices)
      .where(and(eq(unaskedNotices.userId, f.owner.id), eq(unaskedNotices.category, "sector_card")));
    expect([card?.outcome, card?.status, card?.refs.reach]).toEqual(["now", "delivered", "chat"]);
    const gate = await checkIn(f.owner.id, crypto.randomUUID(), NOW);
    expect([gate.outcome, gate.reason]).toEqual(["digest", "limit"]);
  });

  test("a push that goes nowhere after all gives the interruption back; one left on its way is settled by the sweep", async () => {
    const p = await person();
    await proposal(p.id);
    // On its way to the phone, it holds the day's interruption.
    expect((await noticesOf(p.id)).map((r) => r.status)).toEqual(["sending"]);
    expect((await checkIn(p.id, "while-sending")).outcome).toBe("digest");
    // No sender on this server: the push job sends nothing, the notice reached nobody and holds nothing.
    await drainOutbox(f.db, f.handlers);
    expect((await noticesOf(p.id)).map((r) => [r.category, r.status])).toEqual([
      ["proposal", "unreached"],
      ["check_in", "queued"],
    ]);
    // A push whose job never ran: once it has been on its way too long, the sweep settles it.
    const at = new Date();
    await notify(
      { db: f.db, pubsub: f.pubsub, now: () => at },
      {
        orgId: f.org.id,
        userIds: [p.id],
        kind: "team_watch",
        groupKey: `team_watch:stuck:${crypto.randomUUID()}`,
        waiting: true,
        actor: { type: "agent", id: f.agent.id },
        source: { channelId: f.general.id },
        latest: { text: "Um agente parado" },
      },
    );
    await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
    const watch = async () => (await noticesOf(p.id)).find((r) => r.category === "team_watch")?.status;
    expect(await watch()).toBe("sending");
    await sweepNoticeGate(f.db, new Date(at.getTime() + SENDING_KEPT_MS - 60_000));
    expect(await watch()).toBe("sending");
    await sweepNoticeGate(f.db, new Date(at.getTime() + SENDING_KEPT_MS + 60_000));
    expect(await watch()).toBe("unreached");
  });
});
