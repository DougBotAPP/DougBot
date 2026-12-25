/** A moment on a zone's clock, by its numbers; null where the platform doesn't know the zone. */
function zoneClock(at: Date, zone: string) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const n = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
    // Some engines write midnight as 24 even with h23.
    const clock = { y: n("year"), m: n("month"), d: n("day"), h: n("hour") % 24, mi: n("minute") };
    return Object.values(clock).some(Number.isNaN) ? null : clock;
  } catch {
    return null;
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A moment as the day and time a zone's clock shows (`YYYY-MM-DD`, `HH:MM`); null for a zone the platform lacks. */
export function zoneWall(at: Date, zone: string): { day: string; time: string } | null {
  const c = zoneClock(at, zone);
  return c ? { day: `${c.y}-${pad2(c.m)}-${pad2(c.d)}`, time: `${pad2(c.h)}:${pad2(c.mi)}` } : null;
}

/**
 * A zone's day and time as a local `Date` carrying the same numbers: what a day list or a "today" built for this
 * device's clock reads to follow that zone's calendar instead. Never a moment to compare or send.
 */
export function zoneToday(now: Date, zone: string): Date {
  const c = zoneClock(now, zone);
  return c ? new Date(c.y, c.m - 1, c.d, c.h, c.mi) : now;
}

/** The moment a day and time on a zone's clock stand for; null when they aren't one or the zone is unknown. */
export function zoneInstant(day: string, time: string, zone: string): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  const wall = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]));
  const offset = (ms: number) => {
    const c = zoneClock(new Date(ms), zone);
    return c ? Date.UTC(c.y, c.m - 1, c.d, c.h, c.mi) - Math.floor(ms / 60_000) * 60_000 : null;
  };
  // Twice: the zone's offset at the first guess may not be its offset at the moment itself (a clock change between).
  const first = offset(wall);
  if (first === null) return null;
  const second = offset(wall - first);
  return second === null ? null : new Date(wall - second);
}
