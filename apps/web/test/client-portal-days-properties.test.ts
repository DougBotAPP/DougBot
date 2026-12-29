import { expect, test } from "bun:test";
import { array, forAll, pick, record } from "@dougbot/ui/testing/property";
import { calendarDays, calendarPosts, noticeDays } from "../src/pages/client-portal/days";
import type { ClientNotice } from "../src/pages/client-portal/types";
import { dayKey, hourOf, longDay, shortWhen, WORDS } from "../src/pages/client-portal/words";

const dates = [
  "2026-03-08T06:59:00Z",
  "2026-03-08T03:01:00-04:00",
  "2026-11-01T01:30:00-04:00",
  "2026-11-01T01:30:00-05:00",
  "2028-02-29T23:59:59Z",
  "2026-12-31T23:59:00-03:00",
  "2027-01-01T02:59:00Z",
];
const local = (at: string) => new Date(at).toDateString();

test("the calendar groups by local date, takes actual publication first and keeps ties stable", () => {
  const row = record({
    publishedAt: pick([null, ...dates]),
    scheduledFor: pick([null, ...dates]),
    status: pick([
      "scheduled",
      "published",
      "approved",
      "seen",
      "sent",
      "adjusted",
      "adjusting",
      "adjust_requested",
    ] as const),
  });
  forAll(
    array(row, { max: 50 }),
    (rows) => {
      const posts = rows.map((p, id) => ({ ...p, id }));
      const groups = calendarPosts(posts);
      const instant = (p: (typeof posts)[number]) => p.publishedAt ?? p.scheduledFor ?? "";
      const expected = posts.filter((p) => instant(p) && ["approved", "scheduled", "published"].includes(p.status));
      expect([...groups.values()].flat()).toHaveLength(expected.length);
      for (const [key, list] of groups) {
        expect(key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        const same = expected.filter((p) => local(instant(p)) === local(`${key}T12:00:00`));
        expect(list.map((r) => r.post)).toEqual(same.sort((a, b) => Date.parse(instant(a)) - Date.parse(instant(b))));
      }
    },
    { runs: 500 },
  );
});

test("calendar keys and clock labels use the device timezone for each instant", () => {
  for (const at of dates) {
    const d = new Date(at);
    expect(local(`${dayKey(at)}T12:00:00`)).toBe(local(at));
    for (const locale of ["en", "pt-BR"] as const) {
      const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, opts).format(d);
      const hour = fmt({ hour: "2-digit", minute: "2-digit" });
      expect(hourOf(locale, at)).toBe(hour);
      expect(longDay(locale, at)).toBe(fmt({ weekday: "long", day: "numeric", month: "long" }));
      expect(shortWhen(locale, at)).toBe(`${fmt({ day: "numeric", month: "short" }).replace(".", "")} · ${hour}`);
    }
  }
});

test("yesterday is a civil day even after short or long Sundays, and years with matching headings stay separate", () => {
  for (const locale of ["en", "pt-BR"] as const) {
    const w = WORDS[locale];
    for (const now of [
      new Date(2026, 2, 9, 0, 15),
      new Date(2026, 10, 1, 23, 45),
      new Date(2027, 0, 1, 0, 15),
      new Date(2028, 2, 1),
    ]) {
      const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
      const times = [now, yesterday, new Date(2018, 0, 1, 12), new Date(2024, 0, 1, 12), now];
      const rows: ClientNotice[] = times.map((d, i) => ({
        kind: "new_post",
        at: d.toISOString(),
        read: i === 0,
        id: String(i),
        postId: "p",
        version: 1,
      }));
      for (const only of ["all", "unread"] as const) {
        const groups = noticeDays(rows, only, +now, locale, w);
        expect(groups).toHaveLength(4);
        expect(groups.find((g) => g.key === dayKey(+yesterday))?.label).toBe(w.yesterday);
        expect(groups.find((g) => g.label === w.today)?.list.map((n) => n.id)).toEqual(
          only === "all" ? ["0", "4"] : ["4"],
        );
        expect(
          groups
            .flatMap((g) => g.list)
            .map((n) => n.id)
            .sort(),
        ).toEqual(rows.filter((n) => only === "all" || !n.read).map((n) => n.id));
      }
    }
  }
});

test("calendar pages start on Monday and share exactly one week even when local offsets change", () => {
  for (const at of dates)
    for (const page of [-2, -1, 0, 1, 2]) {
      const now = Date.parse(at);
      const days = calendarDays(now, page);
      const next = calendarDays(now, page + 1);
      expect(new Set(days).size).toBe(35);
      expect(days.slice(-7)).toEqual(next.slice(0, 7));
      expect(days.indexOf(dayKey(now)) >= 7 && days.indexOf(dayKey(now)) < 14).toBe(page === 0);
      for (const [i, d] of days.entries()) expect(new Date(`${d}T12:00:00`).getDay()).toBe((i + 1) % 7);
    }
  expect(calendarPosts([{ publishedAt: "invalid", scheduledFor: null, status: "published" }]).size).toBe(0);
});
