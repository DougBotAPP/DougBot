import { clipWhole } from "@dougbot/ui/clip";
import type { WidgetSpec } from "@dougbot/ui/widgets/spec";
import { FRAME } from "./meeting-media";

/**
 * What the assistant shows in a call when there is no picture to show (docs/adr/doug-0238-meeting-live-assistant.md):
 * a dashboard and a written file, drawn as one 1280×720 SVG. No browser and no network, so it works on every server
 * and nothing in a file can load or run anything.
 */

const INK = "#EAF2EC";
const MUTED = "#9DB0A3";
const LINE = "#26332B";
const GROUND = "#0B0F0D";
const CARD = "#131A16";
const GREEN = "#3DDC84";
const AMBER = "#F2B84B";
const FONT = "Onest, Helvetica, Arial, sans-serif";
const PAD = 48;

const esc = (text: string) =>
  text
    // Characters no XML may hold.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** How many letters of `size` fit in `width`, by Onest's average letter. */
const lettersIn = (width: number, size: number) => Math.max(1, Math.floor(width / (size * 0.54)));

/** `text` in at most `max` lines of `letters`, cut at words; the last ends in "…" when more was left. */
export function wrapWords(text: string, letters: number, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  for (const [i, raw] of words.entries()) {
    const word = clipWhole(raw, letters);
    const next = line ? `${line} ${word}` : word;
    if (next.length <= letters) {
      line = next;
      continue;
    }
    lines.push(line);
    line = word;
    if (lines.length === max) {
      lines[max - 1] = clipWhole(`${lines[max - 1]} ${words.slice(i).join(" ")}`, letters);
      return lines;
    }
  }
  if (line) lines.push(line);
  return lines;
}

interface TextLook {
  size: number;
  fill?: string;
  bold?: boolean;
  anchor?: "end" | "middle";
}
const text = (x: number, y: number, words: string, look: TextLook) =>
  `<text x="${x}" y="${y}" font-size="${look.size}" fill="${look.fill ?? INK}"${look.bold ? ' font-weight="700"' : ""}${
    look.anchor ? ` text-anchor="${look.anchor}"` : ""
  }>${esc(words)}</text>`;

const page = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${FRAME.width}" height="${FRAME.height}" viewBox="0 0 ${FRAME.width} ${
    FRAME.height
  }" font-family="${FONT}"><rect width="100%" height="100%" fill="${GROUND}"/>${body}</svg>`;

const heading = (title: string, under: string) =>
  `<rect x="${PAD}" y="44" width="6" height="40" rx="3" fill="${GREEN}"/>${text(
    PAD + 22,
    76,
    clipWhole(title, lettersIn(FRAME.width - PAD * 2 - 260, 34)),
    { size: 34, bold: true },
  )}${under ? text(FRAME.width - PAD, 74, clipWhole(under, 28), { size: 18, fill: MUTED, anchor: "end" }) : ""}`;

const NUMBER_FMT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
const number = (n: number) => NUMBER_FMT.format(n);

/** A widget's own data in a box; `null` data says it is still being made. */
function widget(spec: WidgetSpec | null, x: number, y: number, w: number, h: number): string {
  const bottom = y + h - 18;
  const note = (words: string | undefined) =>
    words ? text(x, bottom, clipWhole(words, lettersIn(w, 15)), { size: 15, fill: MUTED }) : "";
  switch (spec?.kind) {
    case "kpi": {
      const value = `${spec.prefix ? `${spec.prefix} ` : ""}${number(spec.value)}${spec.suffix ? ` ${spec.suffix}` : ""}`;
      const size = Math.min(56, Math.floor(w / (value.length * 0.58)));
      return `${text(x, y + 60, value, { size, bold: true })}${
        spec.delta ? text(x, y + 94, spec.delta.text, { size: 20, fill: spec.delta.up ? GREEN : AMBER }) : ""
      }${note(spec.note)}`;
    }
    case "goal":
      return `${text(x, y + 54, `${number(spec.pct)}%`, { size: 48, bold: true })}<rect x="${x}" y="${y + 74}" width="${w}" height="10" rx="5" fill="${LINE}"/><rect x="${x}" y="${
        y + 74
      }" width="${(w * Math.min(100, Math.max(0, spec.pct))) / 100}" height="10" rx="5" fill="${GREEN}"/>${text(
        x,
        y + 110,
        clipWhole(spec.line, lettersIn(w, 17)),
        { size: 17 },
      )}${note(spec.note)}`;
    case "bars":
    case "line": {
      const count = Math.min(spec.values.length, Math.max(3, Math.floor(w / 46)));
      const values = spec.kind === "line" ? spec.values.slice(-count) : spec.values.slice(0, count);
      const labels = spec.kind === "line" ? spec.labels.slice(-count) : spec.labels.slice(0, count);
      const top = Math.max(1e-9, ...values.map(Math.abs));
      const step = w / Math.max(1, values.length);
      const room = Math.max(20, h - 86);
      return `${values
        .map((v, i) => {
          const tall = Math.max(3, (Math.abs(v) / top) * room);
          const at = x + i * step + step / 2;
          const alert = spec.kind === "bars" && spec.alertIndex === i;
          return `<rect x="${at - step * 0.32}" y="${y + 22 + room - tall}" width="${step * 0.64}" height="${tall}" rx="4" fill="${
            alert ? AMBER : GREEN
          }"/>${text(at, y + 16 + room - tall, number(v), { size: 13, anchor: "middle" })}${text(
            at,
            y + 42 + room,
            clipWhole(labels[i] ?? "", lettersIn(step, 13)),
            { size: 13, fill: MUTED, anchor: "middle" },
          )}`;
        })
        .join("")}${note(spec.note ?? spec.unit)}`;
    }
    case "list":
      return spec.rows
        .slice(0, Math.floor((h - 10) / 28))
        .map((row, i) => {
          const meta = row.meta ? clipWhole(row.meta, 16) : "";
          const at = y + 26 + i * 28;
          return `${text(x, at, clipWhole(row.text, lettersIn(w - meta.length * 9 - 12, 17)), { size: 17 })}${
            meta ? text(x + w, at, meta, { size: 15, fill: row.tone === "warn" ? AMBER : MUTED, anchor: "end" }) : ""
          }`;
        })
        .join("");
    case "text": {
      const room = Math.floor((h - 10) / 24);
      const lines = spec.items.flatMap((item) => wrapWords(item, lettersIn(w, 17), 4)).slice(0, room);
      return lines.map((l, i) => text(x, y + 24 + i * 24, l, { size: 17 })).join("");
    }
    default:
      return text(x, y + 30, "Ainda sem dados", { size: 18, fill: MUTED });
  }
}

/** A dashboard as one screen: its title, when it was read, and its first widgets in a grid. */
export function dashboardCard(board: {
  title: string;
  at: string;
  widgets: { title: string; spec: WidgetSpec | null }[];
}): string {
  const shown = board.widgets.slice(0, 6);
  const gap = 20;
  const columns = shown.length <= 1 ? 1 : shown.length <= 4 ? 2 : 3;
  const rows = Math.max(1, Math.ceil(shown.length / columns));
  const top = 112;
  const w = (FRAME.width - PAD * 2 - gap * (columns - 1)) / columns;
  const h = (FRAME.height - top - 40 - gap * (rows - 1)) / rows;
  const cards = shown.map((one, i) => {
    const x = PAD + (i % columns) * (w + gap);
    const y = top + Math.floor(i / columns) * (h + gap);
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="${CARD}" stroke="${LINE}"/>${text(
      x + 24,
      y + 38,
      clipWhole(one.title, lettersIn(w - 48, 18)),
      { size: 18, fill: MUTED },
    )}${widget(one.spec, x + 24, y + 48, w - 48, h - 56)}`;
  });
  const empty =
    shown.length === 0 ? text(PAD, 170, "Este painel ainda não tem widgets.", { size: 24, fill: MUTED }) : "";
  return page(`${heading(board.title, board.at)}${cards.join("")}${empty}`);
}

/** A written file as one screen: its title and its first lines, a heading in bold and a list with its marks. */
export function documentCard(file: { title: string; kind: string; body: string }): string {
  const size = 22;
  const step = 34;
  const room = Math.floor((FRAME.height - 190) / step);
  const letters = lettersIn(FRAME.width - PAD * 2 - 72, size);
  const lines: { words: string; bold: boolean }[] = [];
  for (const raw of file.body.split("\n")) {
    if (lines.length >= room) break;
    const bold = /^#{1,6}\s/.test(raw);
    const words = raw
      .replace(/^#{1,6}\s+/, "")
      .replace(/^\s*[-*]\s+/, "• ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|`/g, "")
      .trim();
    if (!words) continue;
    for (const line of wrapWords(words, letters, room - lines.length)) lines.push({ words: line, bold });
  }
  const body = lines
    .slice(0, room)
    .map((l, i) => text(PAD + 36, 176 + i * step, l.words, { size, bold: l.bold, fill: l.bold ? GREEN : INK }))
    .join("");
  return page(
    `${heading(file.title, file.kind)}<rect x="${PAD}" y="112" width="${FRAME.width - PAD * 2}" height="${
      FRAME.height - 152
    }" rx="18" fill="${CARD}" stroke="${LINE}"/>${body}`,
  );
}
