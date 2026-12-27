import { isDeepStrictEqual } from "node:util";
import { redactCredentials, SECRET_WORDS, scrubSignIns } from "../tool-detail";
import { fieldOrder, type RecordSelection, type SelectedFields, selectedView } from "./record-selection";

const CODE = /^[a-z]{2,16}-[0-9]{3,12}$/i;

/** One record in a short question. This only selects a reference within a page
 * already returned by a read. Never use these words as arguments to an app. */
export function requestedRecord(text: string) {
  if (
    text.length > 320 ||
    !text.includes("?") ||
    /[\r\n`<>]|https?:\/\//i.test(text) ||
    SECRET_WORDS.test(text) ||
    /\b(?:todos?|todas?|exceto|menos|entre|soma|somar|totais|total|all|sum|except|excluding|between|compare)\b/i.test(
      text,
    )
  )
    return;
  const keys = text.match(/(?<![\p{L}\p{M}\p{N}_-])[a-z]{2,16}-[0-9]{3,12}(?![\p{L}\p{M}\p{N}_-])/giu);
  return keys?.length === 1 && keys[0] && CODE.test(keys[0]) ? keys[0] : undefined;
}

/** A labeled copy of the scalar fields. Separate paths keep e.g. billing.city
 * and delivery.city distinct. The entire table remains in its original order. */
function rowFields(header: Record<string, unknown>, row: Record<string, unknown>, key: string, paths?: string[]) {
  const fields: Record<string, unknown> = Object.create(null);
  function visit(data: Record<string, unknown>, prefix = "", depth = 0): boolean {
    if (depth > 4) return false;
    for (const [k, v] of Object.entries(data)) {
      if (!/^[\p{L}][\p{L}\p{N}_ -]{0,47}$/u.test(k)) return false;
      const path = prefix + k;
      paths?.push(path);
      if (record(v)) {
        if (!visit(v, `${path}.`, depth + 1)) return false;
      } else if (v !== null && !Array.isArray(v)) {
        if (typeof v === "string" && (v.length > 100 || /[\p{C}<>`]/u.test(v))) return false;
        fields[path] = v;
      }
    }
    return true;
  }
  if (!visit({ ...header, ...row })) return;
  const value = JSON.stringify(fields);
  if (
    value.length > 1000 ||
    SECRET_WORDS.test(value) ||
    scrubSignIns(redactCredentials(value), "").text !== value ||
    !Object.values(fields).includes(key)
  )
    return;
  return fields;
}

// Bound parsing separately from the result cap. A connector can return an arbitrarily large string.
const MAX_SOURCE_CHARS = 500_000;

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function uniformRows(items: unknown[]) {
  const first = items[0];
  if (!record(first)) return null;
  const fields = Object.keys(first);
  if (!fields.length || fields.length > 128) return null;
  const rows: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!record(item) || Object.keys(item).length !== fields.length || !fields.every((k) => Object.hasOwn(item, k)))
      return null;
    rows.push(item);
  }
  return { first, fields, rows };
}

// A projection only needs the selected row. Avoid building the full table
// and comparing every nested object just to discard the other rows.
function selectedPage(page: unknown, selection: SelectedFields) {
  if (!record(page) || page.next !== null || Object.keys(page).length !== 2) return;
  const name = Object.keys(page).find((key) => /^(?:results|rows|records|items|data)$/.test(key));
  if (!name) return;
  const items = page[name];
  if (!Array.isArray(items) || items.length < 4) return;
  const uniform = uniformRows(items);
  if (!uniform) return;
  const row = uniform.rows.find((r) => uniform.fields.some((k) => r[k] === selection.key));
  if (!row) return;
  const paths: string[] = [];
  const fields = rowFields({}, row, selection.key, paths);
  const view = fields && selectedView(selection, fields, paths, items.length);
  if (view)
    return {
      text: JSON.stringify({ ...page, [name]: view }),
      pair: "commaSeparatedValues" in view ? view.commaSeparatedValues : undefined,
    };
}

/** Repeated field names go into a header. A field present with the same value in every row goes there once.
 * Keep row order, nulls and value types. A missing field and a field containing null are different. */
function table(items: unknown[], key?: string) {
  if (items.length < 4) return items;
  const uniform = uniformRows(items);
  if (!uniform) return items;
  const { first, fields, rows } = uniform;
  // Project and workspace details are often objects on every record. A JSON
  // parser creates a separate copy per row. Compare every leaf before lifting
  // a value, including object keys, explicit nulls and the order of array items.
  const common: string[] = [];
  const columns: string[] = [];
  for (const k of fields) {
    const value = first[k];
    let allSame = true;
    if (value !== null && typeof value === "object") {
      for (let i = 1; i < rows.length; i++) {
        if (!isDeepStrictEqual(rows[i]?.[k], value)) {
          allSame = false;
          break;
        }
      }
    } else {
      for (let i = 1; i < rows.length; i++) {
        if (rows[i]?.[k] !== value) {
          allSame = false;
          break;
        }
      }
    }
    if (allSame) common.push(k);
    else columns.push(k);
  }
  const same = Object.fromEntries(common.map((k) => [k, first[k]]));
  const header = common.length ? { sameForEveryRow: same } : {};
  const cells = rows.map((r) => columns.map((k) => r[k]));
  let matchingRow: Record<string, unknown> | undefined;
  if (key) {
    const row = rows.find((r) => columns.some((k) => r[k] === key));
    if (row) matchingRow = rowFields(same, row, key);
  }
  return { rowCount: rows.length, ...header, columns, rows: cells, ...(matchingRow ? { matchingRow } : {}) };
}

/** Only replace complete arrays, including inside a paginated response. Leave cursors and totals in place. */
function tables(value: unknown, depth: number, key?: string): unknown {
  if (Array.isArray(value)) return table(value, key);
  if (!record(value) || depth === 0) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, tables(v, depth - 1, key)]));
}

/** Whether `canonical` equals `raw` once JSON whitespace outside strings is ignored (zero allocations). */
function sameIgnoringJsonWhitespace(canonical: string, raw: string): boolean {
  let i = 0;
  let j = 0;
  const clen = canonical.length;
  const rlen = raw.length;
  let inStr = false;
  while (j < rlen) {
    const rc = raw.charCodeAt(j);
    if (inStr) {
      if (i >= clen || canonical.charCodeAt(i) !== rc) return false;
      i++;
      j++;
      if (rc === 92 /* \ */) {
        if (j >= rlen || i >= clen || canonical.charCodeAt(i) !== raw.charCodeAt(j)) return false;
        i++;
        j++;
      } else if (rc === 34 /* " */) {
        inStr = false;
      }
    } else {
      if (rc === 32 || rc === 10 || rc === 13 || rc === 9) {
        j++;
        continue;
      }
      if (i >= clen || canonical.charCodeAt(i) !== rc) return false;
      i++;
      j++;
      if (rc === 34 /* " */) inStr = true;
    }
  }
  return i === clen;
}

// A connector can send a number JSON.parse would round, duplicate keys or escaped
// data. Never base either a changed layout or arithmetic on a lossy parse.
function losslessJson(text: string) {
  if (text.length > MAX_SOURCE_CHARS || !/^\s*[[{]/.test(text) || !/\[\s*\{/.test(text)) return null;
  const parsed: unknown = JSON.parse(text);
  const canonical = JSON.stringify(parsed);
  if (canonical !== text && !sameIgnoringJsonWhitespace(canonical, text)) return null;
  return { parsed, canonical };
}

/** Try to fit an entire external result before the usual character cap. */
export function compactResultTable(
  text: string,
  limit: number,
  selection?: RecordSelection,
  remember?: (order: string) => void,
): string {
  if (text.length < 1024) return text;
  try {
    const source = losslessJson(text);
    if (!source) return text;
    const requested = typeof selection === "string" ? selection : selection?.key;
    // A second mention anywhere in the page can be a correction or a
    // competing record. In that case there is no preferred row.
    const key =
      requested &&
      CODE.test(requested) &&
      source.canonical.match(new RegExp(`(?<![\\p{L}\\p{N}_])${requested}(?![\\p{L}\\p{N}_])`, "giu"))?.length === 1
        ? requested
        : undefined;
    // A continuation, metadata, warnings or competing lists need the full page.
    // An ordinary lookup still preserves every row.
    if (
      key &&
      typeof selection === "object" &&
      !/"[^"\\]*(?:errors?|warnings?|erro|aviso|deleted|invalid|superseded)[^"\\]*":/i.test(source.canonical)
    ) {
      const value = selectedPage(source.parsed, selection);
      if (value && value.text.length <= limit && value.text.length <= text.length * 0.8) {
        if (value.pair && selection.connectionId) remember?.(fieldOrder(selection, value.pair));
        return value.text;
      }
    }
    let packed = JSON.stringify(tables(source.parsed, 3, key));
    // A reference must never displace a complete table or make it more expensive than the raw response.
    if (key && (packed.length > limit || packed.length > text.length * 0.8))
      packed = JSON.stringify(tables(source.parsed, 3));
    if (packed.length > limit || packed === source.canonical) return text;
    return text.length > limit || packed.length <= text.length * 0.8 ? packed : text;
  } catch {
    return text;
  }
}

/** A directory option, outside the underlying call's arguments. */
export const PAGE_TOTALS = {
  type: "boolean",
  description: "App reads can omit rows for page sums. Check units and pagination.",
} as const;

// Work in decimal units of the most precise cell. No floating-point addition,
// converting null to zero, parsing locale-specific strings or rounding a large id.
function sumColumn(rows: Record<string, unknown>[], field: string) {
  let total = 0n;
  let scale = 0;
  for (const row of rows) {
    const value = row[field];
    if (typeof value !== "number" && typeof value !== "string") return null;
    const text = String(value);
    if (!/^-?(?:0|[1-9]\d{0,29})(?:\.\d{1,15})?$/.test(text)) return null;
    const digits = text.includes(".") ? text.length - text.indexOf(".") - 1 : 0;
    if (digits > scale) {
      total *= 10n ** BigInt(digits - scale);
      scale = digits;
    }
    total += BigInt(text.replace(".", "")) * 10n ** BigInt(scale - digits);
  }
  if (!scale) return String(total);
  const unsigned = String(total < 0n ? -total : total).padStart(scale + 1, "0");
  return `${total < 0n ? "-" : ""}${unsigned.slice(0, -scale)}.${unsigned.slice(-scale)}`;
}

function totalsOf(items: unknown[]) {
  const uniform = uniformRows(items);
  if (!uniform) return null;
  const { first, rows, fields } = uniform;
  const sums: Record<string, string> = Object.create(null);
  const same: Record<string, unknown> = Object.create(null);
  const omitted: string[] = [];
  for (const field of fields) {
    // A total line mixed into the records could double-count the entire page.
    for (const row of rows) {
      const cell = row[field];
      if (cell !== null && typeof cell === "object") return null;
      if (
        typeof cell === "string" &&
        /(?:^|[\s:_-])(?:grand[ _-]?total|sub[ _-]?total|total|totais|rollup)(?:$|[\s:._-])/i.test(cell.trim())
      )
        return null;
    }
    const name = field.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    if (/^(?:is_?|has_?)(?:grand_?|sub_?)?total$/.test(name) && rows.some((r) => !!r[field])) return null;
    // A row-level error must stay visible. A currency or unit split needs grouping.
    if (/(?:^|[^a-z])(?:errors?|warnings?|erro|aviso)(?:$|[^a-z])/.test(name)) return null;
    // Both "units" and "unidades" can denote a quantity or a unit of measure.
    const unit =
      name === "units" || name === "unidades"
        ? rows.some((r) => typeof r[field] === "string" && !/^-?\d+(?:\.\d+)?$/.test(String(r[field])))
        : /currency|moeda|unidade|iso_?4217|(?:^|[^a-z])(?:unit|units_of_measure|uom|ccy)(?:$|[^a-z])/.test(name);
    if (unit && !rows.every((r) => r[field] === first[field])) return null;
    const identifier = /(?:^|[^a-z])(?:id|zip|sku|code|cpf|cnpj|cep|timestamp|year|month|day)(?:$|[^a-z])/.test(name);
    const sum = unit || identifier ? null : sumColumn(rows, field);
    if (sum !== null) sums[field] = sum;
    else if (rows.every((r) => r[field] === first[field])) same[field] = first[field];
    else omitted.push(field);
  }
  if (!Object.keys(sums).length) return null;
  return {
    rowCount: rows.length,
    pageSums: sums,
    rowsOmitted: true,
    ...(Object.keys(same).length ? { sameForEveryRow: same } : {}),
    ...(omitted.length ? { notSummed: omitted } : {}),
  };
}

/** Only an explicitly requested page total can omit rows. Preserve the surrounding
 * response (including the next cursor), and give back the usual result on ambiguity. */
export function totalResultPage(text: string, limit: number): string | null {
  try {
    const source = losslessJson(text);
    if (!source) return null;
    const summarize = (value: unknown, depth: number): unknown => {
      if (Array.isArray(value)) return totalsOf(value);
      if (!record(value) || !depth) return null;
      const children = Object.keys(value).filter((k) => {
        const v = value[k];
        if (v === null || typeof v !== "object") return false;
        // A separate flat page descriptor can travel intact next to the rows.
        // Another array anywhere in it could be a second table.
        return !(
          /^(?:pageInfo|page_info|paging|pagination)$/.test(k) &&
          record(v) &&
          Object.values(v).every((item) => item === null || typeof item !== "object")
        );
      });
      const key = children[0];
      if (!key || children.length !== 1 || !/^(?:rows|items|results|records|data|entries)$/.test(key)) return null;
      const summary = summarize(value[key], depth - 1);
      return summary ? { ...value, [key]: summary } : null;
    };
    const summary = summarize(source.parsed, 3);
    if (!summary) return null;
    const packed = JSON.stringify(summary);
    return packed.length <= limit && packed.length < source.canonical.length ? packed : null;
  } catch {
    return null;
  }
}
