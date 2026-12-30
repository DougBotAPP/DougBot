import { looksLikeSecret } from "../context/items";
import { redactForReview } from "../context/memory-review-prompt";
import { singleValueFormat } from "../format";
import { plainTextMeta } from "../message-origin";
import { normalOf } from "../search-normalization";
import { SECRET_WORDS } from "../tool-detail";
import { comparesRecords } from "../tool-loading";

type Entry = {
  id: string;
  body: string;
  origin?: string | null;
  authorType: string;
  meta: Record<string, unknown> | null;
};

const IDENTIFIER = /^[a-z]{2,16}-[0-9]{3,12}$/i;
const HEADING = /^[\p{L}][\p{L}\p{M}\p{N} _-]{0,47}$/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects C0/C1 control characters except tab, LF and CR without copying body
const DISALLOWED_CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

// A field, quantity or direct comparison of named records. Keep the whole
// report for actions, open-ended analysis and questions about all the rows.
export function tableLookup<T extends Entry>(question: string, history: readonly T[], triggerId: string) {
  if (question.length > 240 || /[\r\n]/.test(question)) return;
  const raw = question.trim().replace(/^@[\w-]+\s+/, "");
  const text = normalOf(raw);
  const [ask, format, ...rest] = text.split("?").map((s) => s.trim());
  if (!ask || rest.length || (format && !singleValueFormat(format))) return;
  const parts =
    /^(?:qual (?:e )?(?:o |a )?|what(?: is|'s) (?:the )?|cual es (?:el |la )?)(.+) ([a-z]{2,16}-[0-9]{3,12})$/.exec(
      ask.replace(/^¿/, ""),
    );
  const amount =
    /^(?:quant[ao]s |how many |cuant[ao]s )(?<unit>[a-z]+)(?: (?:estao|are|estan) (?<field>[a-z]+))? (?:no|na|do|da|for|in|of|del|en) (?<kind>[a-z]+) (?<key>[a-z]{2,16}-\d{3,12})$/.exec(
      ask.replace(/^¿/, ""),
    );
  const quantity = amount?.groups;
  const comparison = comparesRecords(raw);
  if (!parts && !quantity && !comparison) return;
  const keys = raw.toLowerCase().match(/(?<![\p{L}\p{M}\p{N}_-])[a-z]{2,16}-\d{3,12}(?![\p{L}\p{M}\p{N}_-])/gu);
  const key = keys?.[0];
  if (!key || keys.length !== (comparison ? 2 : 1) || new Set(keys).size !== keys.length) return;
  if (
    !comparison &&
    (key !== (parts?.[2] ?? quantity?.key) || !raw.split("?")[0]?.trimEnd().toLowerCase().endsWith(` ${key}`))
  )
    return;
  // Another reference may correct the table. Preserve the ordinary rendering
  // instead of making one of two competing values more prominent.
  const reference = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${keys.join("|")})(?![\\p{L}\\p{N}_])`, "iu");
  let source: T | undefined;
  for (const m of history) {
    if (m.id === triggerId || !reference.test(m.body)) continue;
    if (source) return;
    source = m;
  }
  if (
    source?.authorType !== "person" ||
    source.origin !== "app" ||
    !plainTextMeta(source.meta) ||
    source.body.length < 1500 ||
    source.body.length > 100_000
  )
    return;
  const body = source.body;
  if (SECRET_WORDS.test(body) || /["<>\p{Cf}\p{Zl}\p{Zp}]|\r(?!\n)/u.test(body) || DISALLOWED_CTRL.test(body)) return;
  const lines = body.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length < 17) return;
  const selected = parts?.[1] ? oneRow(lines, parts[1], key) : keyedRows(lines, keys, quantity);
  if (!selected || looksLikeSecret(body) || redactForReview(body) !== body || redactForReview(selected) !== selected)
    return;
  return { source, body: selected };
}

// Independent records with the same labels on every line. A second ID in
// any cell may be a cross-reference or a correction, so retain the entire list.
function keyedRows(lines: string[], keys: string[], quantity?: { kind?: string; unit?: string; field?: string }) {
  const { kind, unit } = quantity ?? {};
  const field = quantity?.field?.replace(/eis$/, "el");
  const found = new Map<string, string>();
  const seen = new Set<string>();
  let shape: string | undefined;
  for (const line of lines) {
    if (!line || line.length > 300) return;
    const [head, ...cells] = line.split("|").map((s) => s.trim());
    const id = /^(?:([\p{L}]+) )?([a-z]{2,16}-\d{3,12})$/iu.exec(head ?? "");
    const key = id?.[2]?.toLowerCase();
    if (!key || !IDENTIFIER.test(key) || seen.has(key) || (kind && normalOf(id?.[1] ?? "") !== kind)) return;
    if (!cells.length || cells.length > 16) return;
    seen.add(key);
    const labels = [id?.[1] ?? ""];
    let fields = 0;
    let measures = 0;
    const names = new Set<string>();
    for (const cell of cells) {
      if (/[a-z]{2,16}-\d/i.test(cell)) return;
      const name = cell.split(":", 1)[0] ?? "";
      if (!HEADING.test(name)) return;
      const label = normalOf(name.trim());
      if (names.has(label)) return;
      names.add(label);
      if (name !== cell) {
        const value = cell.slice(name.length + 1).trim();
        if (!/^[\p{L}\p{M}\p{N} ,.%+-]+$/u.test(value)) return;
        if (unit && (!field || label === field)) {
          const amount = /^[+-]?\d+(?:[.,]\d+)?(?: ([a-z]+))?$/.exec(normalOf(value));
          if (amount && (amount[1] ?? label) === unit) measures++;
        }
        fields++;
        labels.push(`${name}:`);
      } else labels.push(cell);
    }
    const schema = labels.join("|");
    if (!fields || (unit && measures !== 1) || (shape !== undefined && shape !== schema)) return;
    shape = schema;
    if (keys.includes(key)) found.set(key, line);
  }
  if (found.size === keys.length)
    return `[Requested records from ${lines.length} rows. Use history_read for the full list.]\n${keys.map((k) => found.get(k)).join("\n")}`;
}

// A plain rectangular table with one unique key per record. Keep the header and
// source row verbatim, then label the requested cell so adjacent values stay distinct.
function oneRow(lines: string[], field: string, key: string) {
  const title = lines[0];
  if (!title || title.length > 180) return;
  const separators = ["\t", ";", ",", "|"].filter((s) => title.includes(s));
  const sep = separators[0];
  if (!sep || separators.length !== 1) return;
  const cells = (s: string) => s.split(sep).map((v) => v.trim());
  const labels = cells(title);
  if (labels.length < 2 || labels.length > 24 || !labels.every((s) => HEADING.test(s))) return;
  const names = labels.map(normalOf);
  if (new Set(names).size !== names.length) return;
  const joins = ["do", "da", "de", "para", "of", "for", "of the", "for the", "del", "de la"];
  const matches = names.flatMap((name, column) =>
    joins.some((j) => field === `${name} ${j}` || field === `${name} ${j} ${names[0]}`) ? [column] : [],
  );
  const column = matches[0];
  if (matches.length !== 1 || !column) return;
  const keys = new Set<string>();
  let row: string | undefined;
  let value: string | undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length > 1024) return;
    const values = cells(line);
    const id = values[0]?.toLowerCase();
    if (values.length !== labels.length || !id || !IDENTIFIER.test(id) || keys.has(id)) return;
    keys.add(id);
    // A cross-reference in a different column can carry a correction to this row.
    if (
      line
        .slice(line.indexOf(sep) + 1)
        .toLowerCase()
        .includes(key)
    )
      return;
    if (id === key) {
      row = line;
      value = values[column];
    }
  }
  if (!row || row.length > 240 || !value || value.length > 100) return;
  const label = `${labels[0]} ${row.split(sep)[0]?.trim()} → ${labels[column]}: ${value}`;
  return `[One matching row of ${keys.size}. Use history_read for the full table.]\n${title}\n${row}\n\n[Requested field] ${label}`;
}
