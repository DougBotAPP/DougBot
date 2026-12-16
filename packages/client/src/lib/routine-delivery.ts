import { ROUTINE_REPORT_SECTIONS, type RoutineReportParts } from "./routines";

type Section = (typeof ROUTINE_REPORT_SECTIONS)[number];

// Only a clock at the start of an item. Keep the agent's order, time notation and timezone.
function eventOf(item: string) {
  const match =
    /^((?:0?[1-9]|1[0-2])(?::[0-5]\d)?\s?[ap]m|(?:[01]?\d|2[0-3])(?::[0-5]\d|h(?:[0-5]\d)?))(?:\s*[-–—•|:]\s*|\s+)(\S.*)$/i.exec(
      item.trim(),
    );
  if (!match?.[1] || !match[2] || /^(?:de|of|[ap]m)\b/i.test(match[2])) return null;
  return { time: match[1], title: match[2] };
}

function agendaOf(parts: RoutineReportParts) {
  for (const key of ["next", "checked"] as const) {
    const events = parts[key].map(eventOf);
    if (events.length && events.every((event) => event !== null)) return { key, events };
  }
  return null;
}

const plain = (s: string) =>
  s
    .replace(/[*_`#>~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]$/, "")
    .toLowerCase();

/** ADR 0053. Only use facts already present on this delivery. Checked observations need not be
 * completed tasks, so a count of rows is never a completion percentage. */
export function routineDelivery(parts: RoutineReportParts, opening = "", files = false) {
  const agenda = agendaOf(parts);
  const kind = parts.blocked
    ? "alert"
    : files
      ? "piece"
      : parts.nothingNew
        ? "quiet"
        : parts.metrics.length
          ? "numbers"
          : parts.missing.length
            ? "followUp"
            : agenda
              ? "agenda"
              : "summary";

  const order: readonly Section[] =
    kind === "followUp"
      ? ["missing", "checked", "next"]
      : kind === "alert"
        ? ["next", "missing", "checked"]
        : ROUTINE_REPORT_SECTIONS;
  const speech = opening.replace(/[*_`#>~]/g, "");
  const said = new Set([speech, ...speech.split(/[.!?]\s+|\n+/)].map(plain));
  const take = (value: string | null) => {
    if (!value || said.has(plain(value))) return null;
    said.add(plain(value));
    return value;
  };
  const blocked = take(parts.blocked);
  const headline = opening && kind === "quiet" ? null : take(parts.headline);
  const timeline =
    kind === "agenda" && agenda
      ? {
          key: agenda.key,
          events: agenda.events.filter((_, i) => !said.has(plain(parts[agenda.key][i] ?? ""))),
        }
      : null;
  const sections = order.flatMap((key) => {
    if (key === timeline?.key || kind === "quiet") return [];
    const items = parts[key].filter((item) => !said.has(plain(item)));
    return items.length ? [{ key, items, hidden: Math.max(0, items.length - 3) }] : [];
  });
  return { kind, sections, timeline: timeline?.events.length ? timeline : null, headline, blocked };
}

/** A small mirrored stamp stays with the routine even when its delivery changes. */
export function routineStamp(id: string) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  let path = "";
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 5; x++) {
      const bit = y * 3 + Math.min(x, 4 - x);
      if ((hash >>> bit) & 1 || (x === 2 && y === 2)) path += `M${4 * x} ${4 * y}h3v3h-3z`;
    }
  return path;
}
