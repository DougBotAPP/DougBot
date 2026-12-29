import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, schema } from "@dougbot/db";
import {
  clearCaches,
  enableCaches,
  handOffsBlock,
  portalZone,
  routineTimeLine,
  routineTimezone,
  updateMyProfile,
  updateOrgSettings,
  zoneOf,
} from "../src";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));

test("01c0916f58: explicit, personal, workspace and UTC time zones keep their precedence", async () => {
  const { db, org, owner } = await setup();
  const { organizationSettings: settings } = schema;
  for (const workspace of [null, "America/Sao_Paulo", "Asia/Kathmandu"]) {
    if (workspace)
      await db
        .insert(settings)
        .values({ orgId: org.id, timezone: workspace })
        .onConflictDoUpdate({ target: settings.orgId, set: { timezone: workspace } });
    else await db.delete(settings).where(eq(settings.orgId, org.id));
    for (const personal of [null, "Pacific/Kiritimati", "Europe/Paris"]) {
      await updateMyProfile(db, owner.id, org.id, { timezone: personal });
      const expected = personal ?? workspace ?? "UTC";
      for (const who of [null, owner.id, "not-member"]) {
        const zone = who === owner.id ? expected : (workspace ?? "UTC");
        expect(await zoneOf(db, org.id, who)).toBe(zone);
        expect(await portalZone(db, org.id, who)).toBe(zone);
      }
      expect(await routineTimezone(db, owner.id, org.id)).toBe(expected);
      expect(await routineTimezone(db, owner.id, org.id, "America/Chicago")).toBe("America/Chicago");
    }
  }
  await expect(routineTimezone(db, owner.id, org.id, "No/Such_Zone")).rejects.toThrow("Unknown time zone");
  await expect(routineTimezone(db, "not-member", org.id)).rejects.toThrow();
});

test("board and routine timezone reads cost one query after the membership check", async () => {
  const { db, org, owner } = await setup();
  for (const timezone of ["Asia/Tokyo", null]) {
    await updateMyProfile(db, owner.id, org.id, { timezone });
    const portal = await countQueries(() => portalZone(db, org.id, owner.id));
    const routine = await countQueries(() => routineTimezone(db, owner.id, org.id));
    expect(portal.result).toBe(routine.result);
    expect([portal.queries, routine.queries]).toEqual([1, 2]);
  }
});

test("context reads in transactions see pending zone changes but never publish a rollback", async () => {
  const { db, org, owner } = await setup();
  await updateMyProfile(db, owner.id, org.id, { timezone: "Europe/Paris" });
  const m = schema.organizationMembers;
  enableCaches();
  for (const warm of [false, true]) {
    clearCaches();
    if (warm) expect(await zoneOf(db, org.id, owner.id)).toBe("Europe/Paris");
    let seen: string | undefined;
    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(m)
          .set({ timezone: "Asia/Tokyo" })
          .where(and(eq(m.orgId, org.id), eq(m.userId, owner.id)));
        seen = await zoneOf(tx, org.id, owner.id);
        throw Error("rollback zone");
      }),
    ).rejects.toThrow("rollback zone");
    expect([seen, await zoneOf(db, org.id, owner.id)]).toEqual(["Asia/Tokyo", "Europe/Paris"]);
  }
});

test("workspace UUID spelling never creates a stale personal zone after an edit", async () => {
  const { db, org, owner } = await setup();
  enableCaches();
  for (const timezone of ["Asia/Tokyo", "Europe/London", "Pacific/Auckland"]) {
    await updateMyProfile(db, owner.id, org.id, { timezone });
    for (const orgId of [org.id, org.id.toUpperCase()]) expect(await zoneOf(db, orgId, owner.id)).toBe(timezone);
  }
});

test("editing workspace defaults refreshes all inherited zones but preserves personal overrides", async () => {
  const { db, org, owner } = await setup();
  enableCaches();
  await updateMyProfile(db, owner.id, org.id, { timezone: "Europe/London" });
  for (const [id, timezone] of [
    [org.id, "Asia/Tokyo"],
    [org.id.toUpperCase(), "America/Lima"],
    [org.id, "Asia/Seoul"],
  ] as const) {
    await updateOrgSettings(db, owner.id, id, { timezone });
    for (const orgId of [org.id, org.id.toUpperCase()]) {
      expect(await zoneOf(db, orgId, null)).toBe(timezone);
      expect(await zoneOf(db, orgId, "not-member")).toBe(timezone);
      expect(await zoneOf(db, orgId, owner.id)).toBe("Europe/London");
    }
  }
});

test("ce237a6525 715f354d4e: omit a date only on the same local calendar day, including the year", () => {
  const now = new Date("2026-01-01T04:00:00Z");
  for (const zone of ["UTC", "Pacific/Kiritimati", "America/New_York", "Asia/Kathmandu", "America/Sao_Paulo"]) {
    const date = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const stamp = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      day: "numeric",
      month: "short",
    });
    const prior = new Date("2015-01-01T04:00:00Z");
    for (const at of [prior, ...[-24, -12, -4, -1, 0, 1, 6, 24].map((h) => new Date(+now + h * 3600000))]) {
      const expected = (date.format(at) === date.format(now) ? "" : `${stamp.format(at)}, `) + time.format(at);
      const line = routineTimeLine({ trigger: "event", dueAt: at.toISOString() }, zone, at, now);
      expect(line).toContain(`fired it at ${expected}, running at ${time.format(now)} (${zone})`);
      expect(line).toEndWith(`last run at ${expected}.`);
      const text = handOffsBlock(
        [
          {
            id: "ask",
            kind: "note",
            status: "answered",
            question: "?",
            answer: "OK",
            handle: "qa",
            createdAt: at,
            answeredAt: now,
            reportedAt: null,
            target: null,
          },
        ],
        zone,
        now,
      );
      expect(text).toContain(`since ${expected}: done at ${time.format(now)}`);
    }
  }
});

test("unknown routine time zones use the same UTC clock and label as the rest of the run", () => {
  const now = new Date("2026-12-29T04:15:00Z");
  const brief = { trigger: "manual" as const, dueAt: now.toISOString() };
  for (const zone of ["Invalid/Zone", "Bad/Zone", "UTC"])
    expect(routineTimeLine(brief, zone, now, now)).toBe(routineTimeLine(brief, "UTC", now, now));
});
