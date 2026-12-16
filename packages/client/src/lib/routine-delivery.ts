import type { ROUTINE_REPORT_SECTIONS, RoutineReportParts } from "./routines";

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

  const order: readonly Section[] = kind === "alert" ? ["next", "missing", "checked"] : ["missing", "next", "checked"];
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
    return items.length ? [{ key, items }] : [];
  });
  const hasOtherContent =
    sections.length > 1 || Boolean(timeline?.events.length || blocked || files || parts.metrics.length);
  const groups = sections.map(({ key, items }, index) => {
    // Stop at an item boundary. Long observations give way to the action or the timeline.
    const dense = items.reduce((length, item) => length + item.length, 0) > 180;
    const history = key === "checked" && (kind === "followUp" || ((dense || items.length > 3) && hasOtherContent));
    // What the person has to act on is never behind a press: the count over it says three, three are there.
    const asked = index === 0 && ((kind === "followUp" && key === "missing") || (kind === "alert" && key === "next"));
    const visible = history || (dense && index > 0) ? 0 : dense && !asked ? 1 : 3;
    return { key, items, hidden: Math.max(0, items.length - visible) };
  });
  return { kind, sections: groups, timeline: timeline?.events.length ? timeline : null, headline, blocked };
}

/** Emphasise an explicit subject, preserving every character, including the separator. */
export function reportSubject(line: string) {
  const match = /^(.{2,48}?)(?:\s+[–—-]\s+|:\s+)\S/.exec(line);
  return match?.[1] ?? "";
}

/** A rosette in a 40-unit square. Its silhouette, cut and finish depend only on the routine. */
export function routineStamp(id: string) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  const petals = 4 + ((hash >>> 8) % 7);
  const step = (Math.PI * 2) / petals;
  const point = (angle: number, r: number) =>
    [20 + Math.sin(angle) * r, 20 - Math.cos(angle) * r].map((n) => n.toFixed(2)).join(" ");
  let path = "";
  for (let i = 0; i < petals; i++) {
    const a = step * i;
    const base = point(a, 4);
    const tip = point(a, 17);
    const left = point(a - step * 0.52, 12);
    const right = point(a + step * 0.52, 12);
    switch (hash & 3) {
      case 0:
        path += `M${base}L${left} ${tip} ${right}Z`;
        break;
      case 1:
        path += `M${base}Q${point(a - step * 0.8, 17)} ${tip}Q${point(a + step * 0.8, 17)} ${base}Z`;
        break;
      case 2:
        path += `M${base}L${point(a - step * 0.32, 16)} ${point(a + step * 0.32, 16)}Z`;
        break;
      default:
        path += `M${base}Q${left} ${point(a + step * 0.4, 17)}L${point(a + step * 0.55, 9)}Z`;
    }
  }
  return { path, lime: Boolean(hash & 4) };
}

/** A static halftone on the metric's paper. No axes or implied series. */
export const metricTexture = Array.from({ length: 18 * 10 }, (_, i) => {
  const x = (i % 18) * 8 + 4,
    y = Math.floor(i / 18) * 8 + 4;
  const radius = 2.8 - Math.hypot(144 - x, 42 - y) / 40;
  if (radius < 0.45) return "";
  const r = Number(radius.toFixed(1));
  return `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
}).join("");
