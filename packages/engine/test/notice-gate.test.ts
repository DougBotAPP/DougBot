import { afterEach, describe, expect, test } from "bun:test";
import { apnsRequest, createFakePushSender, fcmMessage } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { deliverPush, notify, registerPushDevice } from "../src";
import { openPersonAgentDm } from "../src/dms";
import {
  type DecideInput,
  decideNotice,
  type GateInput,
  gateNotice,
  HELD_FOR_SUMMARY,
  keepCategory,
  lowerCategory,
  markDigested,
  noticeNotNow,
  noticeSaid,
  pendingDigest,
  pushTtlSeconds,
  quietNow,
  readGatePrefs,
  setGateSettings,
  sweepNoticeGate,
} from "../src/notice-gate";
import { askOnceOnOpen, GATE_ASK_META } from "../src/notice-gate-ask";
import { quietForPeople } from "../src/notification-producers";
import { type Fixture, setup } from "./fixtures";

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

/** The fixture's owner, in São Paulo, with the defaults (the fixture turns quiet hours off for every other test). */
async function inSaoPaulo() {
  f = await setup();
  await f.db
    .update(organizationMembers)
    .set({ timezone: ZONE, noticeGate: {} })
    .where(and(eq(organizationMembers.orgId, f.org.id), eq(organizationMembers.userId, f.owner.id)));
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

  test("the person's own reminder rings through the quiet hours", async () => {
    await quietAroundNow(true);
    const push = createFakePushSender();
    const [n] = await reply({ text: "Ligar para o contador", reminder: true });
    await deliverPush({ db: f.db, push }, n?.id ?? "");
    expect(push.sent).toHaveLength(1);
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

  test("a push the provider doesn't confirm marks its notice uncertain and is not sent again elsewhere", async () => {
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
    const [row] = await rowsOf();
    expect(row?.status).toBe("uncertain");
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

test("a message the gatekeeper kept for the summary notifies nobody", () => {
  expect(quietForPeople({ [HELD_FOR_SUMMARY]: true })).toBe(true);
  expect(quietForPeople({ routine: { id: "r" } })).toBe(false);
});
