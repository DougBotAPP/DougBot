import { carriesCredential, SECRET_WORDS } from "./tool-detail";

// All pasted fields are untrusted, even columns the question does not name.
export function sensitiveField(field: string) {
  return (
    SECRET_WORDS.test(field.replaceAll("_", " ")) ||
    /(?:pass|secret|token|key|auth|pin|otp|senha|chave|cvv)/i.test(field)
  );
}

// Only a direct copy or an exact count. Never evaluate path expressions,
// resolve array indices or take a property from a prototype.
function request(title: string): Query | undefined {
  const field =
    /^(?:extraia (?:apenas|somente|só) (?:[oa] )?(?:campo |valor de )?([\w.-]+) do (?:texto|json)|extract (?:only|just) (?:the )?([\w.-]+)(?: field)? from (?:the |this )?(?:text|json))$/i.exec(
      title,
    );
  const count =
    !field &&
    /^(?:(?:use (?:apenas|somente) o (?:texto|json) abaixo\. )?quantos registros (?:têm|tem|possuem) ([\w.-]+) igual a ([A-Z][A-Z0-9_-]{0,15})\? responda (?:só|apenas|somente) com o número|how many records have ([\w.-]+) equal to ([A-Z][A-Z0-9_-]{0,15})\? (?:return|answer with) (?:just|only) the number)$/i.exec(
      title,
    );
  const name = field?.[1] ?? field?.[2] ?? (count && (count[1] ?? count[3]));
  if (!name) return;
  const path = name.toLowerCase().split(".");
  if (path.length > 3 || !path.every((s) => /^[a-z][a-z0-9_-]{0,62}$/.test(s))) return;
  const target = count ? (count[2] ?? count[4]) : undefined;
  if (target && /^(?:true|false|null)$/i.test(target)) return;
  return { path, target };
}

type Query = { path: string[]; target?: string; label?: string; width?: number };

function fold(text: string) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

const digitCounts = ["zero", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez"];

// In an object "ID do município" names a path. In an array the qualifier
// must identify exactly one record by its name, never by position.
function qualifiedRequest(title: string, array: boolean): Query | undefined {
  const prompt = title.replace(/^use (?:apenas|somente) o (?:texto|json) abaixo\. /i, "");
  const extract = /^extraia (?:apenas|somente|só) (?:[oa] )?(.+) do (?:texto|json)$/i.exec(prompt);
  const ask =
    /^qual (?:é )?[oa] (.+)\? mantenha os (\d{1,2}|[a-zê]+) dígitos e responda (?:só|apenas|somente) com eles$/i.exec(
      prompt,
    );
  const subject = extract?.[1] ?? ask?.[1];
  if (!subject) return;
  const parts = /^([a-zÀ-ÿ][\wÀ-ÿ-]{0,62}) d[aoe] (\p{L}[\p{L}\d .()'-]{0,99})$/iu.exec(subject);
  if (!parts?.[1] || !parts[2]) return;
  const field = fold(parts[1]);
  const label = fold(parts[2]);
  if (!/^[a-z][a-z0-9_-]*$/.test(field)) return;
  const word = ask?.[2]?.toLowerCase();
  const width = word ? Number(word) || digitCounts.indexOf(word) : undefined;
  if (width !== undefined && (width < 2 || width > 32)) return;
  if (array) {
    if (/^(?:name|nome|full_?name)$/.test(field)) return;
    return { path: [field], label, width };
  }
  if (/^[a-z][a-z0-9_-]{0,62}$/.test(label)) return { path: [label, field], width };
}

function namedRow(row: Record<string, unknown>, label: string) {
  const keys = Object.keys(row).filter((key) => /^(?:name|nome|full_?name)$/i.test(key));
  const key = keys[0];
  if (!key || keys.length !== 1) return;
  const value = row[key];
  if (typeof value !== "string" || !/^\p{L}[\p{L}\d .()'-]{0,119}$/u.test(value)) return;
  const name = fold(value);
  // Treat an omitted legal suffix as another candidate, including when
  // a different row also matches verbatim. Never pick the first match.
  return { key, match: name === label || name.replace(/ (?:s\.a\.|ltda\.?)$/, "") === label };
}

function read(source: string, { path, target, label, width }: Query, column?: string) {
  const multiple = target || label || column;
  // Parsing collapses duplicate keys. Count separators outside strings first,
  // then require exactly that many distinct members across all objects.
  if (source.includes("\\")) return;
  const syntax = source.replace(/"[^"]*"/g, "");
  const members = syntax.split(":").length - 1;
  if (!members || members > (multiple ? 512 : 64)) return;
  let remaining = members;
  const missing = Symbol();
  let decoded: unknown;
  try {
    decoded = JSON.parse(source, (_name: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" ? (context?.source ?? missing) : value,
    );
  } catch {
    return;
  }
  const records = multiple ? decoded : [decoded];
  if (!Array.isArray(records) || !records.length || records.length > 128) return;

  let valueKey: string | undefined;
  // Validate every member, including those outside the requested path.
  function find(value: unknown, depth: number, selected: boolean): unknown {
    if (depth >= path.length || !value || typeof value !== "object" || Array.isArray(value)) return missing;
    const seen = new Set<string>();
    let result: unknown = missing;
    for (const [name, child] of Object.entries(value)) {
      const field = name.toLowerCase();
      if (!/^[a-z][a-z0-9_-]{0,62}$/.test(field) || seen.has(field) || sensitiveField(field)) return missing;
      seen.add(field);
      remaining--;
      const alias = !!label && path[0] === "codigo" && field === "code";
      const match = selected && (field === path[depth] || alias);
      if (column && match && name !== column) return missing;
      if (label && match) {
        if (valueKey && valueKey !== field) return missing;
        valueKey = field;
      }
      if (child !== null && typeof child === "object") {
        const nested = find(child, depth + 1, match);
        if (nested === missing) return missing;
        if (match) result = nested;
      } else if (match && depth === path.length - 1) result = child;
    }
    return selected ? result : true;
  }

  const cells: string[] = [];
  let nameKey: string | undefined;
  let matched = false;
  let total = 0;
  let result: string | undefined;
  for (const row of records) {
    const value = find(row, 0, true);
    if (column) {
      if (typeof value !== "string") return;
      cells.push(value);
      continue;
    }
    if (label) {
      if (typeof value !== "string") return;
      const name = namedRow(row, label);
      if (!name || (nameKey && nameKey !== name.key)) return;
      nameKey = name.key;
      if (!name.match) continue;
      if (matched) return;
      matched = true;
    }
    if (width && (typeof value !== "string" || value.length !== width || !/^\d+$/.test(value))) return;
    if (target) {
      if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,15}$/i.test(value)) return;
      if (value === target) total++;
      else if (value.toLowerCase() === target.toLowerCase()) return;
    } else if (value === null || typeof value === "boolean") {
      result = String(value);
    } else if (
      typeof value === "string" &&
      ((path.at(-1) === "sigla" && /^[A-Z]$/.test(value)) ||
        /^(?:[A-Z]{2,6}|-?\d{1,32}(?:\.\d{1,16})?|\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?)$/.test(
          value,
        ))
    )
      result = value;
  }
  if (remaining !== 0) return;
  if (column) return cells;
  return target ? String(total) : result;
}

function fenced(body: string) {
  if (body.length > 16_000 || !body.includes("```")) return;
  const text = body.trim();
  const head = /^([^:\r\n]{1,250}):\s*```(?:json)?[ \t]*\r?\n/i.exec(text);
  if (!head?.[1] || !/\n```$/.test(text) || text.indexOf("```", head[0].length) !== text.length - 3) return;
  const source = text.slice(head[0].length, -3).trim();
  return { title: head[1], source };
}

export function pastedJsonField(body: string): string | undefined {
  const block = fenced(body);
  if (!block) return;
  const { title, source } = block;
  const query = request(title) ?? qualifiedRequest(title, source.startsWith("["));
  if (!query || carriesCredential(body)) return;
  const result = read(source, query);
  return typeof result === "string" ? result : undefined;
}

// Only the calculator interprets operations and numbers. Require the exact
// same field spelling throughout the array, including the person's request.
export function pastedJsonColumn(body: string) {
  const block = fenced(body);
  if (!block?.source.startsWith("[") || block.title.includes("#")) return;
  const field = /\b(campo|field) ([a-z][a-z0-9_-]{0,62})(?=[ ?.]|$)/i.exec(block.title);
  if (!field?.[1] || !field[2] || carriesCredential(body)) return;
  const cells = read(block.source, { path: [field[2].toLowerCase()] }, field[2]);
  if (!Array.isArray(cells)) return;
  return { cells, title: block.title.replace(field[0], "#"), english: field[1].toLowerCase() === "field" };
}
