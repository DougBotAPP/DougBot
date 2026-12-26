const MAX_ZONE_FORMATS = 64;
const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormat(zone: string): Intl.DateTimeFormat | null {
  let fmt = zoneFormats.get(zone);
  if (fmt !== undefined) return fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    fmt = null;
  }
  if (zoneFormats.size >= MAX_ZONE_FORMATS) {
    const oldest = zoneFormats.keys().next().value;
    if (oldest !== undefined) zoneFormats.delete(oldest);
  }
  zoneFormats.set(zone, fmt);
  return fmt;
}

/** A moment on a zone's clock, by its numbers; null where the platform doesn't know the zone. */
function zoneClock(at: Date | number, zone: string) {
  const fmt = zoneFormat(zone);
  if (!fmt) return null;
  try {
    const parts = fmt.formatToParts(at);
    let y = Number.NaN;
    let m = Number.NaN;
    let d = Number.NaN;
    let h = Number.NaN;
    let mi = Number.NaN;
    for (const p of parts) {
      switch (p.type) {
        case "year":
          y = Number(p.value);
          break;
        case "month":
          m = Number(p.value);
          break;
        case "day":
          d = Number(p.value);
          break;
        case "hour":
          // Some engines write midnight as 24 even with h23.
          h = Number(p.value) % 24;
          break;
        case "minute":
          mi = Number(p.value);
          break;
      }
    }
    return Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d) || Number.isNaN(h) || Number.isNaN(mi)
      ? null
      : { y, m, d, h, mi };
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
    const c = zoneClock(ms, zone);
    return c ? Date.UTC(c.y, c.m - 1, c.d, c.h, c.mi) - Math.floor(ms / 60_000) * 60_000 : null;
  };
  // Twice: the zone's offset at the first guess may not be its offset at the moment itself (a clock change between).
  const first = offset(wall);
  if (first === null) return null;
  const second = offset(wall - first);
  return second === null ? null : new Date(wall - second);
}
