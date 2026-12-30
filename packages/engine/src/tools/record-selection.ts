import { createHash } from "node:crypto";
import { pairFormat, singleValueFormat } from "../format";
import { normalOf } from "../search-normalization";

/** The saved hint contains just a key and the requested labels. It is
 * never sent to an app, used as authority or returned as an answer. */
export type SelectedFields = {
  key: string;
  subject: string;
  columns: [string] | [string, string];
  app?: string;
  connectionId?: string;
};
export type RecordSelection = string | SelectedFields;

// Only the gateway can mark a projected page. A JSON field supplied by an
// external tool cannot set a symbol. Keep a comparison value, not another
// copy of the connector's cells, in the bridge's transcript.
export const FIELD_ORDER = Symbol("fieldOrder");
export function orderFrom(output: object) {
  if (FIELD_ORDER in output && typeof output[FIELD_ORDER] === "string") return output[FIELD_ORDER];
}

export function fieldOrder(selection: SelectedFields, values: string) {
  return createHash("sha256")
    .update(JSON.stringify([selection.connectionId, selection.key, selection.subject, selection.columns, values]))
    .digest("hex");
}

/** Reorder only words already in a bare answer after exactly one call.
 * A correction, another source, missing evidence or extra prose leaves it alone. */
export function inRequestedOrder(
  text: string,
  {
    recordKey,
    fieldOrder: order,
    executedCalls,
  }: { recordKey?: RecordSelection; fieldOrder?: string; executedCalls?: number },
) {
  if (
    !order ||
    executedCalls !== 1 ||
    typeof recordKey !== "object" ||
    !recordKey.connectionId ||
    recordKey.columns.length !== 2 ||
    text.length > 128 ||
    /[\r\n]/.test(text)
  )
    return text;
  const [a, b, ...rest] = text.split(",").map((s) => s.trim());
  if (!a || !b || rest.length) return text;
  for (const pair of [`${a}, ${b}`, `${b}, ${a}`]) if (fieldOrder(recordKey, pair) === order) return pair;
  return text;
}

const aliases = new Map(
  Object.entries({
    cidade: "city",
    destino: "destination",
    origem: "origin",
    unidade: "facility",
    escritorio: "office",
    deposito: "warehouse",
    sala: "room",
    equipamento: "asset",
    portao: "gate",
    remessa: "shipment",
    pedido: "order",
    chamado: "ticket",
    prioridade: "priority",
    codigo: "code",
    pais: "country",
    estado: "state",
    cliente: "customer",
    produto: "product",
    projeto: "project",
    nome: "name",
    categoria: "category",
    quantidade: "quantity",
    modelo: "model",
    cor: "color",
    fornecedor: "supplier",
    marca: "brand",
    setor: "department",
  }),
);

const CAMEL_SPLIT = /([a-z])([A-Z])/g;
const LEADING_ARTICLE = /^(?:o|a|the) /;
const PREP_SPLIT = / (?:d[aeo]|of) /;
const WORD_SPLIT = /[ ._-]+/;

function fastNormal(input: string) {
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) > 0x7f) return normalOf(input);
  }
  return input.toLowerCase();
}

function labelNormalized(normalized: string) {
  const words = normalized.replace(LEADING_ARTICLE, "").split(PREP_SPLIT).reverse().join(" ").split(WORD_SPLIT);
  return words.map((w) => aliases.get(w) ?? w).join(" ");
}

// "cidade do escritório" and "office.city" are the same path. Preserve
// qualifiers so an office and a customer's city cannot be confused.
function label(input: string) {
  return labelNormalized(fastNormal(input.replace(CAMEL_SPLIT, "$1 $2")));
}

export function requestedFields(text: string, key: string): SelectedFields | undefined {
  const [ask, format, ...rest] = text
    .trim()
    .replace(/^@[\w-]+\s+/, "")
    .split("?");
  if (!ask || !format || rest.length) return;
  const single = singleValueFormat(format.trim());
  if (!single && !pairFormat(format.trim())) return;
  const question = normalOf(ask).replace(/ +/g, " ");
  const match =
    /^(?:qual(?: e)?|quais sao|what are|what is) ([a-z ]{1,48}) (?:do|da|for|of) (?:the )?([a-z]+) ([a-z]+-\d+)(?: (?:no|na|in|on) ([a-z][a-z0-9-]{0,23}(?: [a-z0-9][a-z0-9-]{0,23}){0,3}))?$/.exec(
      question,
    );
  if (!match || match[3] !== key.toLowerCase()) return;
  const [a, b, ...other] = (match[1] as string).split(/ (?:e|and) /).map(label);
  if (!a || a === b || other.length) return;
  const subject = label(match[2] as string);
  const app = match[4];
  if (app && /\b(?:and|or|e|ou|then|also|tambem|depois|only|apenas|sem|without|exceto)\b/.test(app)) return;
  if (single) return app && b === undefined ? { key, subject, columns: [a], app } : undefined;
  if (b) return { key, subject, columns: [a, b], ...(app ? { app } : {}) };
}

/** An explicit app must correspond to one connection. If the run could
 * not establish this, keep the full table and its regular row reference. */
export function bindSelection(
  selection: SelectedFields,
  named: readonly { connectionId?: string | null; connectorLabel?: string | null }[],
): RecordSelection {
  if (!selection.app) return selection;
  const app = named.length === 1 ? named[0] : undefined;
  return app?.connectionId && app.connectorLabel && normalOf(app.connectorLabel) === selection.app
    ? { ...selection, connectionId: app.connectionId }
    : selection.key;
}

export function selectionOf(value: unknown): RecordSelection | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return;
  const { key, subject, columns, app, connectionId } = value as Partial<SelectedFields>;
  if (
    typeof key === "string" &&
    typeof subject === "string" &&
    Array.isArray(columns) &&
    (columns.length === 2 || (columns.length === 1 && typeof app === "string")) &&
    columns.every((c) => typeof c === "string")
  )
    return typeof app === "string" && typeof connectionId === "string"
      ? { key, subject, columns, app, connectionId }
      : app === undefined && connectionId === undefined
        ? { key, subject, columns }
        : key;
}

const SAFE_CELL_VALUE = /^\p{L}[\p{L}\p{M}\p{N} .'-]{0,47}$|^\d{1,16}$/u;

const AMBIGUOUS_MATCH = -1;

function recordMatch(index: Map<string, number>, key: string, pathIdx: number) {
  const existing = index.get(key);
  if (existing === undefined) index.set(key, pathIdx);
  else if (existing !== pathIdx) index.set(key, AMBIGUOUS_MATCH);
}

/** Project only one exact row of a simple page. Missing or ambiguous
 * fields, unsafe values and other page metadata keep the ordinary table. */
export function selectedView(
  selection: SelectedFields,
  fields: Record<string, unknown>,
  paths: string[],
  count: number,
) {
  const id = Object.keys(fields).find((k) => fields[k] === selection.key);
  if (
    !id ||
    id.includes(".") ||
    ![selection.subject, `${selection.subject} id`, `${selection.subject} code`].includes(label(id))
  )
    return;
  const matchingRow: Record<string, unknown> = Object.create(null);
  matchingRow[id] = selection.key;
  const wantedFull = new Set<string>();
  const wantedSuffix = new Set<string>();
  for (const column of selection.columns) {
    wantedFull.add(column);
    if (column.endsWith(" code")) wantedFull.add(column.slice(0, -5));
    if (column.includes(" ")) wantedSuffix.add(column);
  }
  const fullHits = new Map<string, number>();
  const suffixHits = wantedSuffix.size > 0 ? new Map<string, number>() : null;
  for (let idx = 0; idx < paths.length; idx++) {
    const path = paths[idx] as string;
    if (suffixHits && path.includes(".")) {
      const normParts = path.split(".").map((part) => fastNormal(part.replace(CAMEL_SPLIT, "$1 $2")));
      const full = labelNormalized(normParts.join("."));
      if (wantedFull.has(full)) recordMatch(fullHits, full, idx);
      // Accept a complete qualified path under a namespace, never just
      // "city" inside "billing.city" or "gate" inside "previous_gate".
      for (let i = 1; i < normParts.length; i++) {
        const suffix = labelNormalized(normParts.slice(i).join("."));
        if (suffix !== full && wantedSuffix.has(suffix)) recordMatch(suffixHits, suffix, idx);
      }
    } else {
      const full = label(path);
      if (wantedFull.has(full)) recordMatch(fullHits, full, idx);
    }
  }
  const values = [];
  for (const column of selection.columns) {
    const b1 = fullHits.get(column);
    const b2 = column.endsWith(" code") ? fullHits.get(column.slice(0, -5)) : undefined;
    const b3 = suffixHits && column.includes(" ") ? suffixHits.get(column) : undefined;
    if (b1 === AMBIGUOUS_MATCH || b2 === AMBIGUOUS_MATCH || b3 === AMBIGUOUS_MATCH) return;
    let matchedIdx = -1;
    for (const candidate of [b1, b2, b3]) {
      if (candidate === undefined) continue;
      if (matchedIdx === -1) matchedIdx = candidate;
      else if (matchedIdx !== candidate) return;
    }
    const path = matchedIdx >= 0 ? paths[matchedIdx] : undefined;
    if (!path || Object.hasOwn(matchingRow, path)) return;
    const value = fields[path];
    if (
      typeof value !== "number" &&
      (typeof value !== "string" || !SAFE_CELL_VALUE.test(value) || value !== value.trim())
    )
      return;
    matchingRow[path] = value;
    values.push(value);
  }
  return {
    rowCount: count,
    matchingRow,
    otherRowsOmitted: true,
    ...(values.length === 1 ? { requestedValue: values[0] } : { commaSeparatedValues: values.join(", ") }),
  };
}
