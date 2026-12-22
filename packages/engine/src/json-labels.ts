import { isObjectDraft } from "./format";

/** A direct request for one label per item from an explicit list of simple names.
 * The choices stay in the person's message. Never put them into instructions. */
function jsonLabels(request: string) {
  if (!/\bjson\b/i.test(request)) return;
  const [list, other] = request.matchAll(
    /(?:^|[.?!;\n])[ \t]*use (?:um r[oó]tulo por \p{L}+ entre|one label per \p{L}+ (?:from|among)) ([^.!?;\n()]{3,512})(?=[ \t]*(?:\([^()\n]{1,80}\))?[.?!;\n]|$)/giu,
  );
  if (!list?.[1] || other) return;
  const names = list[1].trim().split(/\s*,\s*(?:(?:and|or|ou|e)\s+)?|\s+(?:and|or|ou|e)\s+/iu);
  if (names.length < 2 || !names.every((name) => /^[\p{L}_][\p{L}\p{M}\d_-]{0,39}$/u.test(name))) return;
  const choices = new Set(names);
  if (choices.size === names.length) return choices;
}

const counts = [
  "one two three four five six seven eight nine ten eleven twelve",
  "um dois três quatro cinco seis sete oito nove dez onze doze",
].map((words) => words.split(" "));

function labelCount(request: string) {
  const [list, other] = request.matchAll(/\b(?:lista de|list of) ([\p{L}\d]+) (?:r[oó]tulos|labels)\b/giu);
  if (!list?.[1] || other) return;
  const word = list[1].toLowerCase();
  if (/^[1-9]\d{0,2}$/.test(word)) return Number(word);
  for (const language of counts) {
    const index = language.indexOf(word);
    if (index >= 0) return index + 1;
  }
}

/** A shorter review is only for a closed data response. Every passage supplied
 * by the built-in reader must occur as a field value, with no free-form additions. */
export function citedData(request: string, reply: string, quotes: ReadonlySet<string>) {
  if (!quotes.size || reply.length > 4000 || !/\bjson\b/i.test(request) || !isObjectDraft(reply)) return false;
  let fields: [string, unknown][];
  try {
    fields = Object.entries(JSON.parse(reply));
  } catch {
    return false;
  }
  // JSON.parse keeps just the last occurrence of a repeated key.
  if (fields.length !== reply.match(/"\s*:/g)?.length) return false;
  const missing = new Set(quotes);
  const keys = new Set(request.match(/[\p{L}\d_-]+/gu));
  let labeled = false;
  for (const [key, value] of fields) {
    if (key.length > 48 || !keys.has(key)) return false;
    if (typeof value === "string") {
      if (!missing.delete(value)) return false;
    } else {
      if (labeled || !/^(?:classes|labels|r[oó]tulos)$/iu.test(key) || !Array.isArray(value)) return false;
      const choices = jsonLabels(request);
      if (!choices || value.length !== labelCount(request) || !value.every((x) => choices.has(x))) return false;
      labeled = true;
    }
  }
  return missing.size === 0;
}

// Only report the shape of an explicitly case-sensitive list. Neither the items nor
// their meanings belong in the instruction. A partial or ambiguous list contributes nothing.
function caseHint(request: string, count: number | undefined) {
  if (!count || count > 24) return "";
  const [list, other] = request.matchAll(
    /(?:^|[.?!;,\n])[ \t]*(?:preserv(?:e|ing) (?:the )?case(?:,? in this order)?|preserv(?:e|ando) a caixa(?:,? nesta ordem)?): *([^.!?:;\n]{1,512})(?=[.?!;\n]|$)/giu,
  );
  if (!list?.[1] || other) return "";
  const items = list[1].split(",").map((s) => s.trim());
  if (items.length !== count) return "";
  const positions = [];
  for (const [i, item] of items.entries()) {
    if (!/^[\p{L}\p{M} -]+$/u.test(item) || !/\p{Cased}/u.test(item)) return "";
    const shape = item === item.toUpperCase() ? "upper" : item === item.toLowerCase() ? "lower" : "mixed";
    positions.push(`${i + 1}=${shape}`);
  }
  return ` Input case by position: ${positions.join(", ")}. Apply case-sensitive rules to the original spelling, including mixed case.`;
}

// Report a single substitution by position. Another one-edit spelling (even an
// insertion or deletion) makes the suggestion ambiguous. Never supply an answer.
function spellingHint(value: string, choices: Set<string>) {
  if (value.length > 80) return ""; // At most 40 Unicode code points in an option.
  const segments = new Intl.Segmenter();
  const split = (s: string) => Array.from(segments.segment(s), (x) => x.segment);
  const actual = split(value);
  let hint = "";
  for (const [index, choice] of [...choices].entries()) {
    const option = split(choice);
    if (Math.abs(actual.length - option.length) > 1) continue;
    let i = 0;
    while (i < actual.length && actual[i] === option[i]) i++;
    const a = i + Number(actual.length >= option.length);
    const b = i + Number(option.length >= actual.length);
    if (actual.slice(a).join("") !== option.slice(b).join("")) continue;
    if (hint || actual.length !== option.length) return "";
    hint = `Option ${index + 1} differs only at character ${i + 1}. Check its meaning before choosing. `;
  }
  return hint;
}

const OBJECT_ONLY =
  /(?:^|[.?!;\n])[ \t]*(?:(?:return|answer|respond) only (?:with )?(?:a )?(?:valid )?json object|responda (?:somente|apenas) com (?:um )?objeto json)\b/i;

/** Before drafting, explain the shape. Afterwards, check syntax and explicit
 * constraints on labels. The agent decides what each item means. */
export function labelInstruction(request: string, reply?: string) {
  if (reply !== undefined && !/^\s*\{/.test(reply)) return;
  const choices = jsonLabels(request);
  if (!choices && (reply === undefined || !OBJECT_ONLY.test(request))) return;
  let data: Record<string, unknown> | undefined;
  if (reply !== undefined) {
    try {
      data = JSON.parse(reply);
    } catch {
      if (isObjectDraft(reply))
        return "The draft is invalid JSON. Return one valid object. Check every key and value, escape control characters inside strings and preserve the requested spellings.";
      return;
    }
  }
  if (!choices) return;
  const count = labelCount(request);
  const instruction = `Return ${count ? `exactly ${count} labels, ` : ""}one label per input item in its original order. Check each item's case against the evidence.${caseHint(request, count)} Options may repeat or go unused. Copy each chosen label exactly into the JSON array.`;
  if (!data) return instruction;
  const [values, other] = Object.entries(data)
    .filter(([key]) => /^(?:classes|labels|r[oó]tulos)$/iu.test(key))
    .map(([, value]) => value);
  if (other !== undefined || !Array.isArray(values) || !values.every((v) => typeof v === "string")) return;
  if (count && values.length !== count) return `The draft has ${values.length} labels. ${instruction}`;
  for (const [index, value] of values.entries()) {
    if (!choices.has(value))
      return `Label ${index + 1} is outside the allowed set. ${spellingHint(value, choices)}${instruction}`;
  }
}
